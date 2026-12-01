use crate::assets::serve_embedded_asset;
use crate::auth::AuthState;
use crate::relay::RelayState;
use crate::signaling::SignalingState;
use axum::{
    body::Body,
    extract::{
        ws::rejection::WebSocketUpgradeRejection, ConnectInfo, DefaultBodyLimit, Path, State,
        WebSocketUpgrade,
    },
    http::{header, Extensions, HeaderMap, StatusCode, Uri},
    response::{Html, IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tower::Service;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServerConfig {
    pub urls: Vec<String>,
}

#[derive(Clone)]
pub struct AppState {
    pub signaling: SignalingState,
    pub relay: RelayState,
    pub auth: AuthState,
    pub ice_servers: Vec<IceServerConfig>,
    pub https_url: String,
    pub http_url: Option<String>,
    pub tls_enabled: bool,
    pub ca_cert_pem: Option<Arc<Vec<u8>>>,
    pub https_port: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClientConfigResponse {
    version: &'static str,
    requires_auth: bool,
    authenticated: bool,
    ice_servers: Vec<IceServerConfig>,
    https_url: String,
    http_url: Option<String>,
    tls_enabled: bool,
    has_local_ca: bool,
}

#[derive(Deserialize)]
struct AuthRequest {
    password: String,
}

pub fn build_main_router(state: AppState) -> Router {
    Router::new()
        .route("/api/config", get(get_config))
        .route("/api/auth", post(post_auth))
        .route(
            "/api/relay/{token}",
            put(relay_upload)
                .get(relay_download)
                .delete(relay_cancel)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/api/relay/{token}/progress", get(relay_progress))
        .route("/ca.crt", get(download_ca_cert))
        .route("/ws", get(ws_handler))
        .fallback(serve_embedded_asset)
        .with_state(state)
}

pub fn build_onboarding_router(state: AppState) -> Router {
    Router::new()
        .route("/ca.crt", get(download_ca_cert))
        .fallback(onboarding_page)
        .with_state(state)
}

async fn get_config(State(state): State<AppState>, headers: HeaderMap) -> Json<ClientConfigResponse> {
    Json(ClientConfigResponse {
        version: env!("CARGO_PKG_VERSION"),
        requires_auth: state.auth.requires_auth(),
        authenticated: state.auth.is_authorized(&headers),
        ice_servers: state.ice_servers,
        https_url: state.https_url,
        http_url: state.http_url,
        tls_enabled: state.tls_enabled,
        has_local_ca: state.ca_cert_pem.is_some(),
    })
}

async fn post_auth(
    State(state): State<AppState>,
    Json(payload): Json<AuthRequest>,
) -> Response {
    if state.auth.verify_password(&payload.password) {
        let cookie = state.auth.issue_cookie_header();
        Response::builder()
            .status(StatusCode::OK)
            .header(header::SET_COOKIE, cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(r#"{"ok":true}"#.into())
            .unwrap()
    } else {
        Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .header(header::CONTENT_TYPE, "application/json")
            .body(r#"{"ok":false}"#.into())
            .unwrap()
    }
}

async fn relay_upload(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if !state.auth.is_authorized(&headers) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body("Unauthorized".into())
            .unwrap();
    }
    let content_length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());
    state.relay.handle_upload(token, content_length, body).await
}

async fn relay_download(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !state.auth.is_authorized(&headers) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body("Unauthorized".into())
            .unwrap();
    }
    let query = RelayState::parse_download_query(uri.query());
    state.relay.handle_download(token, query).await
}

async fn relay_progress(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !state.auth.is_authorized(&headers) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body("Unauthorized".into())
            .unwrap();
    }
    state.relay.handle_progress(token).await
}

async fn relay_cancel(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !state.auth.is_authorized(&headers) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body("Unauthorized".into())
            .unwrap();
    }
    state.relay.handle_cancel(token).await
}

async fn download_ca_cert(State(state): State<AppState>) -> Response {
    let Some(pem) = &state.ca_cert_pem else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body("No local CA certificate configured".into())
            .unwrap();
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-x509-ca-cert")
        .header(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"sendany-ca.crt\"",
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(pem.as_ref().clone().into())
        .unwrap()
}

async fn ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    if !state.auth.is_authorized(&headers) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body("Unauthorized".into())
            .unwrap();
    }

    let ws = match ws {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };

    let remote_ip = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    let signaling = state.signaling.clone();
    ws.on_upgrade(move |socket| async move {
        signaling.handle_socket(socket, remote_ip).await;
    })
    .into_response()
}

fn extract_query_lang(raw_query: Option<&str>) -> Option<&str> {
    let q = raw_query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "lang" && !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

fn prefers_english_onboarding(query_lang: Option<&str>, headers: &HeaderMap) -> bool {
    if let Some(raw) = query_lang {
        let lower = raw.trim().to_ascii_lowercase();
        if lower.starts_with("en") {
            return true;
        }
        if lower.starts_with("zh") {
            return false;
        }
    }
    if let Some(accept) = headers
        .get(header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok())
    {
        let lower = accept.to_ascii_lowercase();
        let first = lower.split(',').next().unwrap_or("");
        if first.trim().starts_with("en") {
            return true;
        }
    }
    false
}

async fn onboarding_page(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
) -> Html<String> {
    let host_header = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("localhost");

    let host_only = extract_host_without_port(host_header);
    let is_en = prefers_english_onboarding(extract_query_lang(uri.query()), &headers);
    let target_https = if is_en {
        format!("https://{host_only}:{}/?lang=en", state.https_port)
    } else {
        format!("https://{host_only}:{}", state.https_port)
    };

    let ca_block = if state.ca_cert_pem.is_some() {
        if is_en {
            r#"
        <a class="btn btn-soft" href="/ca.crt" download="sendany-ca.crt">Download Local Root CA (sendany-ca.crt)</a>
        <details class="guide-box">
          <summary>How to trust the Root CA on first visit (optional, recommended)</summary>
          <ul>
            <li><strong>iOS / iPadOS</strong>: Download in Safari, open Settings → Profile Downloaded, then enable full trust under Settings → General → About → Certificate Trust Settings.</li>
            <li><strong>Android</strong>: Search "Install a certificate → CA certificate" in System Settings and pick the downloaded file.</li>
            <li><strong>macOS</strong>: Double-click the certificate to import into System Keychain and set trust to "Always Trust".</li>
            <li><strong>Windows</strong>: Double-click the certificate and install into "Trusted Root Certification Authorities".</li>
          </ul>
        </details>
        "#
        } else {
            r#"
        <a class="btn btn-soft" href="/ca.crt" download="sendany-ca.crt">下载本地根证书 (sendany-ca.crt)</a>
        <details class="guide-box">
          <summary>手机与电脑首次信任根证书指引（可选但推荐）</summary>
          <ul>
            <li><strong>iOS / iPadOS</strong>：Safari 下载证书后前往“设置 → 已下载描述文件”安装，再到“设置 → 通用 → 关于本机 → 证书信任设置”开启完全信任。</li>
            <li><strong>Android</strong>：系统设置搜索“加密与凭据 / 安装证书 → CA 证书”，选择下载的证书文件即可。</li>
            <li><strong>macOS</strong>：双击证书导入“系统”钥匙串，展开信任设置改为“始终信任”。</li>
            <li><strong>Windows</strong>：双击证书安装到“受信任的根证书颁发机构”。</li>
          </ul>
        </details>
        "#
        }
    } else {
        ""
    };

    let (
        html_lang,
        page_title,
        heading,
        desc,
        cta_label,
        lang_link_href,
        lang_link_text,
    ) = if is_en {
        (
            "en",
            "SendAny · LAN HTTPS Onboarding",
            "Welcome to SendAny LAN Direct Transfer",
            "Streaming large files, WebRTC P2P transfers, and PWA installation require a secure HTTPS context.",
            "Enter SendAny HTTPS",
            "/?lang=zh",
            "中文",
        )
    } else {
        (
            "zh-CN",
            "SendAny · 局域网 HTTPS 接入引导",
            "欢迎使用 SendAny 局域网直传",
            "大文件流式落盘、WebRTC 点对点直传和安装桌面应用需要在 HTTPS 安全上下文下运行。",
            "进入 SendAny HTTPS 主页面",
            "/?lang=en",
            "English",
        )
    };

    let html = format!(
        r#"<!doctype html>
<html lang="{html_lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{page_title}</title>
  <style>
    :root {{ color-scheme: light; }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 1.25rem;
      font-family: 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif;
      background: #F4F8FF;
      color: #14213D;
    }}
    main {{
      width: min(30rem, 100%);
      background: #FFFFFF;
      border: 1px solid #D6E3FA;
      border-radius: 24px;
      padding: 1.6rem;
      box-shadow: 0 12px 32px rgb(20 33 61 / 0.08);
      display: flex;
      flex-direction: column;
      gap: 1rem;
    }}
    .top-row {{
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
    }}
    h1 {{ margin: 0; font-size: 1.35rem; letter-spacing: -0.02em; }}
    .lang-link {{
      flex-shrink: 0;
      padding: 0.25rem 0.65rem;
      border-radius: 999px;
      border: 1px solid #D6E3FA;
      background: #F4F8FF;
      color: #14213D;
      font-size: 0.8rem;
      font-weight: 700;
      text-decoration: none;
    }}
    p {{ margin: 0; color: #4A5D7A; font-size: 0.95rem; line-height: 1.55; }}
    .url-box {{
      padding: 0.75rem 0.95rem;
      border-radius: 12px;
      background: #ECF3FF;
      border: 1px solid #D6E3FA;
      font-weight: 700;
      word-break: break-all;
    }}
    .btn {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 2.75rem;
      padding: 0.65rem 1.2rem;
      border-radius: 999px;
      font-weight: 700;
      text-decoration: none;
      font-size: 0.94rem;
    }}
    .btn-primary {{ background: #D84322; color: #FFFFFF; }}
    .btn-soft {{ background: #ECF3FF; color: #14213D; border: 1px solid #D6E3FA; }}
    .guide-box {{
      border: 1px solid #D6E3FA;
      border-radius: 14px;
      padding: 0.8rem 0.95rem;
      font-size: 0.875rem;
      color: #4A5D7A;
    }}
    .guide-box summary {{ cursor: pointer; font-weight: 700; color: #14213D; }}
    .guide-box ul {{ margin: 0.65rem 0 0; padding-left: 1.1rem; display: flex; flex-direction: column; gap: 0.45rem; }}
  </style>
</head>
<body>
  <main>
    <div class="top-row">
      <h1>{heading}</h1>
      <a class="lang-link" href="{lang_link_href}">{lang_link_text}</a>
    </div>
    <p>{desc}</p>
    <div class="url-box">{target_https}</div>
    <a class="btn btn-primary" href="{target_https}">{cta_label}</a>
    {ca_block}
  </main>
</body>
</html>"#
    );

    Html(html)
}

fn extract_host_without_port(host_header: &str) -> &str {
    if host_header.starts_with('[') {
        if let Some(end) = host_header.find(']') {
            return &host_header[..=end];
        }
        return host_header;
    }
    host_header.split(':').next().unwrap_or(host_header)
}

pub async fn serve_tls_router(
    listener: TcpListener,
    tls_config: Arc<rustls::ServerConfig>,
    router: Router,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> anyhow::Result<()> {
    let acceptor = TlsAcceptor::from(tls_config);

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let (tcp_stream, remote_addr) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        tracing::warn!("TCP accept error: {err}");
                        continue;
                    }
                };
                let _ = tcp_stream.set_nodelay(true);
                let acceptor = acceptor.clone();
                let app = router.clone();

                tokio::spawn(async move {
                    let Ok(tls_stream) = acceptor.accept(tcp_stream).await else {
                        return;
                    };
                    let io = TokioIo::new(tls_stream);
                    let service = hyper::service::service_fn(move |mut req: hyper::Request<Incoming>| {
                        let mut app = app.clone();
                        req.extensions_mut().insert(ConnectInfo(remote_addr));
                        async move { app.call(req).await }
                    });
                    if let Err(err) = http1::Builder::new()
                        .serve_connection(io, service)
                        .with_upgrades()
                        .await
                    {
                        tracing::debug!("HTTPS connection closed: {err}");
                    }
                });
            }
        }
    }

    Ok(())
}

pub async fn serve_plain_router(
    listener: TcpListener,
    router: Router,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> anyhow::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = shutdown.wait_for(|v| *v).await;
    })
    .await?;
    Ok(())
}
