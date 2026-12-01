mod assets;
mod auth;
mod config;
mod http_server;
mod network;
mod relay;
mod signaling;
mod tls;

use anyhow::Result;
use clap::Parser;
use config::Cli;
use http_server::{
    build_main_router, build_onboarding_router, serve_plain_router, serve_tls_router, AppState,
    IceServerConfig,
};
use qrcode::render::unicode;
use qrcode::QrCode;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::watch;

#[tokio::main]
async fn main() -> Result<()> {
    let max_level = std::env::var("RUST_LOG")
        .ok()
        .and_then(|val| match val.trim().to_ascii_lowercase().as_str() {
            "trace" => Some(tracing::Level::TRACE),
            "debug" => Some(tracing::Level::DEBUG),
            "info" => Some(tracing::Level::INFO),
            "warn" | "warning" => Some(tracing::Level::WARN),
            "error" => Some(tracing::Level::ERROR),
            _ => None,
        })
        .unwrap_or(tracing::Level::INFO);
    tracing_subscriber::fmt().with_max_level(max_level).init();

    let cli = Cli::parse();
    let net_info = network::discover_lan_ipv4s();
    let display_ip: IpAddr = net_info
        .primary_ipv4
        .map(IpAddr::V4)
        .unwrap_or(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));

    let tls_enabled = !cli.no_tls;
    let tls_bundle = if tls_enabled {
        if let (Some(cert), Some(key)) = (&cli.tls_cert, &cli.tls_key) {
            Some(tls::load_external_tls(cert, key)?)
        } else {
            let data_dir = cli.resolved_data_dir();
            Some(tls::ensure_local_tls(
                &data_dir,
                &net_info.all_ipv4s,
                &cli.extra_sans,
            )?)
        }
    } else {
        None
    };

    let main_scheme = if tls_enabled { "https" } else { "http" };
    let https_url = network::format_host_url(main_scheme, display_ip, cli.https_port);
    let http_enabled = tls_enabled && cli.http_port > 0;
    let http_url = http_enabled.then(|| network::format_host_url("http", display_ip, cli.http_port));

    let ice_servers = if cli.stun_urls.is_empty() {
        Vec::new()
    } else {
        vec![IceServerConfig {
            urls: cli.stun_urls.clone(),
        }]
    };

    let state = AppState {
        signaling: signaling::SignalingState::new(),
        relay: relay::RelayState::new(),
        auth: auth::AuthState::new(cli.password.clone(), tls_enabled),
        ice_servers,
        https_url: https_url.clone(),
        http_url: http_url.clone(),
        tls_enabled,
        ca_cert_pem: tls_bundle
            .as_ref()
            .and_then(|b| b.ca_cert_pem.clone())
            .map(Arc::new),
        https_port: cli.https_port,
    };

    let main_addr: SocketAddr = format!("{}:{}", cli.bind, cli.https_port).parse()?;
    let main_listener = TcpListener::bind(main_addr).await?;

    let http_listener = if http_enabled {
        let addr: SocketAddr = format!("{}:{}", cli.bind, cli.http_port).parse()?;
        Some(TcpListener::bind(addr).await?)
    } else {
        None
    };

    print_startup_banner(
        &https_url,
        http_url.as_deref(),
        &net_info.all_ipv4s,
        cli.https_port,
        main_scheme,
        cli.password.is_some(),
        tls_enabled,
        !cli.stun_urls.is_empty(),
    );

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let main_router = build_main_router(state.clone());
    let main_task = if let Some(bundle) = tls_bundle {
        tokio::spawn(serve_tls_router(
            main_listener,
            bundle.server_config,
            main_router,
            shutdown_rx.clone(),
        ))
    } else {
        tokio::spawn(serve_plain_router(
            main_listener,
            main_router,
            shutdown_rx.clone(),
        ))
    };

    let onboarding_task = http_listener.map(|listener| {
        let onboarding_router = build_onboarding_router(state.clone());
        tokio::spawn(serve_plain_router(
            listener,
            onboarding_router,
            shutdown_rx.clone(),
        ))
    });

    tokio::signal::ctrl_c().await?;
    println!("\n正在关闭 SendAny 服务...");
    let _ = shutdown_tx.send(true);

    let _ = main_task.await;
    if let Some(task) = onboarding_task {
        let _ = task.await;
    }

    Ok(())
}

fn print_startup_banner(
    https_url: &str,
    http_url: Option<&str>,
    all_ipv4s: &[std::net::Ipv4Addr],
    main_port: u16,
    main_scheme: &str,
    has_password: bool,
    tls_enabled: bool,
    has_stun: bool,
) {
    println!("\n========================================================");
    println!("  SendAny 局域网 P2P 大文件与文本直传服务已启动");
    println!("========================================================");
    println!("  主入口地址 : {https_url}");
    if let Some(http) = http_url {
        println!("  引导 / 证书: {http}  (含 CA 证书下载: {http}/ca.crt)");
    }
    if all_ipv4s.len() > 1 {
        let list: Vec<String> = all_ipv4s
            .iter()
            .map(|ip| format!("{main_scheme}://{ip}:{main_port}"))
            .collect();
        println!("  全部局域网 : {}", list.join("  |  "));
    }
    println!(
        "  传输安全   : {} · {}",
        if tls_enabled {
            "HTTPS + WebRTC DTLS 端到端加密"
        } else {
            "HTTP (反代模式) + WebRTC DTLS"
        },
        if has_password {
            "已启用访问口令"
        } else {
            "免口令直连"
        }
    );
    println!(
        "  网络模式   : {}",
        if has_stun {
            "局域网高速中转（中转服务器内存零落盘流式管道）+ WebRTC P2P（含自定义 STUN）"
        } else {
            "局域网高速中转（中转服务器内存零落盘流式管道）+ 纯 WebRTC P2P 可切换"
        }
    );

    let qr_target = http_url.unwrap_or(https_url);
    if let Ok(code) = QrCode::new(qr_target.as_bytes()) {
        let rendered = code
            .render::<unicode::Dense1x2>()
            .dark_color(unicode::Dense1x2::Light)
            .light_color(unicode::Dense1x2::Dark)
            .quiet_zone(true)
            .build();
        println!("\n  手机扫码立即接入 ({qr_target}):\n");
        for line in rendered.lines() {
            println!("  {line}");
        }
    }
    println!("========================================================\n");
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use std::net::Ipv4Addr;
    use tower::ServiceExt;

    #[test]
    fn tls_persists_root_ca_and_reissues_leaf_on_ip_change() {
        let temp = std::env::temp_dir().join(format!("sendany-tls-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();

        let first = tls::ensure_local_tls(
            &temp,
            &[Ipv4Addr::new(192, 168, 1, 10)],
            &["sendany.local".into()],
        )
        .unwrap();
        let ca1 = first.ca_cert_pem.clone().unwrap();

        let second = tls::ensure_local_tls(
            &temp,
            &[Ipv4Addr::new(192, 168, 1, 22)],
            &["sendany.local".into()],
        )
        .unwrap();
        let ca2 = second.ca_cert_pem.clone().unwrap();

        assert_eq!(ca1, ca2, "Root CA must remain stable across LAN IP changes");

        let leaf_pem = std::fs::read_to_string(temp.join("certs/server-cert.pem")).unwrap();
        assert!(leaf_pem.contains("BEGIN CERTIFICATE"));

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn auth_cookie_signing_and_verification() {
        let auth = auth::AuthState::new(Some("secret123".into()), true);
        assert!(auth.requires_auth());
        assert!(auth.verify_password("secret123"));
        assert!(!auth.verify_password("wrong"));

        let cookie_header = auth.issue_cookie_header();
        let cookie_pair = cookie_header.split(';').next().unwrap();

        let mut headers = axum::http::HeaderMap::new();
        assert!(!auth.is_authorized(&headers));

        headers.insert(header::COOKIE, cookie_pair.parse().unwrap());
        assert!(auth.is_authorized(&headers));
    }

    #[tokio::test]
    async fn http_api_auth_and_ca_routes_work() {
        let temp = std::env::temp_dir().join(format!("sendany-http-test-{}", uuid::Uuid::new_v4()));
        let bundle = tls::ensure_local_tls(&temp, &[Ipv4Addr::new(127, 0, 0, 1)], &[]).unwrap();
        let state = AppState {
            signaling: signaling::SignalingState::new(),
            relay: relay::RelayState::new(),
            auth: auth::AuthState::new(Some("lanpass".into()), true),
            ice_servers: vec![],
            https_url: "https://127.0.0.1:8443".into(),
            http_url: Some("http://127.0.0.1:8080".into()),
            tls_enabled: true,
            ca_cert_pem: bundle.ca_cert_pem.map(Arc::new),
            https_port: 8443,
        };

        let app = build_main_router(state.clone());

        // Unauthenticated /api/config shows requiresAuth: true, authenticated: false, and crate version
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/api/config").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let cfg_bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024).await.unwrap();
        let cfg_json: serde_json::Value = serde_json::from_slice(&cfg_bytes).unwrap();
        assert_eq!(cfg_json["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(cfg_json["requiresAuth"], true);
        assert_eq!(cfg_json["authenticated"], false);

        // /ws rejects unauthenticated request with 401
        let ws_unauth = app
            .clone()
            .oneshot(Request::builder().uri("/ws").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(ws_unauth.status(), StatusCode::UNAUTHORIZED);

        // /api/relay/* rejects unauthenticated request with 401
        let relay_unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/relay/token_0123456789abcdef")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(relay_unauth.status(), StatusCode::UNAUTHORIZED);

        // /ca.crt serves PEM certificate
        let ca_resp = app
            .clone()
            .oneshot(Request::builder().uri("/ca.crt").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(ca_resp.status(), StatusCode::OK);

        // Onboarding router serves HTML
        let onboarding = build_onboarding_router(state);
        let onb_resp = onboarding
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header(header::HOST, "192.168.1.5:8080")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(onb_resp.status(), StatusCode::OK);

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn signaling_isolates_rooms_and_caps_frame_size() {
        let state = AppState {
            signaling: signaling::SignalingState::new(),
            relay: relay::RelayState::new(),
            auth: auth::AuthState::new(None, false),
            ice_servers: vec![],
            https_url: "http://127.0.0.1:0".into(),
            http_url: None,
            tls_enabled: false,
            ca_cert_pem: None,
            https_port: 0,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = build_main_router(state);
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let url = format!("ws://127.0.0.1:{port}/ws");
        let (mut ws_a, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let (mut ws_b, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let (mut ws_c, _) = tokio_tungstenite::connect_async(&url).await.unwrap();

        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message as WsMsg;

        ws_a.send(WsMsg::Text(r#"{"type":"hello","name":"A","deviceType":"laptop","room":"lobby"}"#.into())).await.unwrap();
        ws_b.send(WsMsg::Text(r#"{"type":"hello","name":"B","deviceType":"phone","room":"lobby"}"#.into())).await.unwrap();
        ws_c.send(WsMsg::Text(r#"{"type":"hello","name":"C","deviceType":"tablet","room":"998877"}"#.into())).await.unwrap();

        let welcome_a = ws_a.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(welcome_a.contains(r#""room":"lobby""#));

        // C is in room 998877, so C's welcome must not include A or B
        let welcome_c = ws_c.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(welcome_c.contains(r#""peers":[]"#));

        // Rename A and verify both A and B receive peer_updated
        ws_a.send(WsMsg::Text(r#"{"type":"rename","name":"RenamedA"}"#.into())).await.unwrap();
        let mut a_saw_rename = false;
        for _ in 0..4 {
            if let Some(Ok(WsMsg::Text(txt))) = ws_a.next().await {
                if txt.contains(r#""type":"peer_updated""#) && txt.contains("RenamedA") {
                    a_saw_rename = true;
                    break;
                }
            }
        }
        assert!(a_saw_rename, "Renaming peer must also receive peer_updated confirmation");

        let mut b_saw_rename = false;
        for _ in 0..4 {
            if let Some(Ok(WsMsg::Text(txt))) = ws_b.next().await {
                if txt.contains(r#""type":"peer_updated""#) && txt.contains("RenamedA") {
                    b_saw_rename = true;
                    break;
                }
            }
        }
        assert!(b_saw_rename, "Room peers must receive peer_updated broadcast");

        // Oversized signal (> 64KB) gets rejected with error message
        let huge = format!(r#"{{"type":"signal","to":"x","payload":"{}"}}"#, "a".repeat(70_000));
        ws_a.send(WsMsg::Text(huge.into())).await.unwrap();
        let mut saw_error = false;
        for _ in 0..3 {
            if let Some(Ok(WsMsg::Text(txt))) = ws_a.next().await {
                if txt.contains(r#""type":"error""#) {
                    saw_error = true;
                    break;
                }
            }
        }
        assert!(saw_error, "Oversized signal should return error frame");

        // Reconnecting with the same clientId evicts the stale peer cleanly
        let (mut ws_a1, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        ws_a1.send(WsMsg::Text(r#"{"type":"hello","name":"Tab1","deviceType":"laptop","room":"lobby","clientId":"cid-1"}"#.into())).await.unwrap();
        let welcome_a1 = ws_a1.next().await.unwrap().unwrap().into_text().unwrap();
        let old_id = serde_json::from_str::<serde_json::Value>(&welcome_a1).unwrap()["self"]["id"].as_str().unwrap().to_string();

        let (mut ws_a2, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        ws_a2.send(WsMsg::Text(r#"{"type":"hello","name":"Tab2","deviceType":"laptop","room":"lobby","clientId":"cid-1"}"#.into())).await.unwrap();
        let welcome_a2 = ws_a2.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(!welcome_a2.contains(&old_id), "New connection must not see evicted stale self");

        let mut b_saw_evict = false;
        for _ in 0..6 {
            if let Some(Ok(WsMsg::Text(txt))) = ws_b.next().await {
                if txt.contains(r#""type":"peer_left""#) && txt.contains(&old_id) {
                    b_saw_evict = true;
                    break;
                }
            }
        }
        assert!(b_saw_evict, "Room peer must receive peer_left for evicted duplicate clientId");
    }

    #[tokio::test]
    async fn relay_streams_put_get_and_detects_truncation() {
        let state = AppState {
            signaling: signaling::SignalingState::new(),
            relay: relay::RelayState::new(),
            auth: auth::AuthState::new(None, false),
            ice_servers: vec![],
            https_url: "http://127.0.0.1:0".into(),
            http_url: None,
            tls_enabled: false,
            ca_cert_pem: None,
            https_port: 0,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = build_main_router(state);
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::new();

        // 1. 4 MiB streaming PUT + GET (GET starts first to test rendezvous wait + Attachment headers)
        let payload: Vec<u8> = (0..(4 * 1024 * 1024))
            .map(|i| ((i * 31 + 7) % 251) as u8)
            .collect();
        let token1 = "relay_test_token_0001_4mib";
        let get_url = format!("{base}/api/relay/{token1}?download=1&name=%E6%B5%8B%E8%AF%95.bin&size={}", payload.len());
        let put_url = format!("{base}/api/relay/{token1}");

        let get_fut = client.get(&get_url).send();
        let payload_clone = payload.clone();
        let put_fut = async {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            client.put(&put_url).body(payload_clone).send().await
        };

        let (get_res, put_res) = tokio::join!(get_fut, put_fut);
        let get_resp = get_res.unwrap();
        assert_eq!(get_resp.status(), reqwest::StatusCode::OK);
        let disp = get_resp
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(disp.contains("attachment;"));
        assert!(disp.contains("filename*=UTF-8''%E6%B5%8B%E8%AF%95.bin"));

        let received = get_resp.bytes().await.unwrap();
        assert_eq!(received.len(), payload.len());
        assert_eq!(received.as_ref(), payload.as_slice());

        let put_resp = put_res.unwrap();
        assert_eq!(put_resp.status(), reqwest::StatusCode::OK);

        let prog: serde_json::Value = client
            .get(format!("{base}/api/relay/{token1}/progress"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(prog["found"], true);
        assert_eq!(prog["deliveredBytes"], payload.len() as u64);
        assert_eq!(prog["done"], true);
        assert_eq!(prog["failed"], false);

        // 2. 0-byte file succeeds cleanly
        let token_zero = "relay_test_token_0002_zero";
        let (zero_put, zero_get) = tokio::join!(
            client.put(format!("{base}/api/relay/{token_zero}")).body(Vec::<u8>::new()).send(),
            client.get(format!("{base}/api/relay/{token_zero}")).send(),
        );
        assert_eq!(zero_put.unwrap().status(), reqwest::StatusCode::OK);
        let zero_get_resp = zero_get.unwrap();
        assert_eq!(zero_get_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(zero_get_resp.bytes().await.unwrap().len(), 0);

        // 3. Truncated upload (Content-Length mismatch via raw relay handler) marks failed and aborts GET stream
        let relay = relay::RelayState::new();
        let bad_token = "relay_test_token_0003_trunc";
        let relay_put = relay.clone();
        let relay_get = relay.clone();
        let (bad_put_res, bad_get_res) = tokio::join!(
            relay_put.handle_upload(bad_token.into(), Some(1024), Body::from(vec![1u8; 64])),
            relay_get.handle_download(bad_token.into(), relay::DownloadQuery { download: false, name: None, size: Some(1024) }),
        );
        assert_eq!(bad_put_res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(bad_get_res.status(), StatusCode::OK);
        let streamed = axum::body::to_bytes(bad_get_res.into_body(), usize::MAX).await;
        assert!(streamed.is_err(), "Truncated upload must abort the GET body stream");
    }

    #[tokio::test]
    async fn onboarding_page_supports_zh_and_en() {
        let state = AppState {
            signaling: signaling::SignalingState::new(),
            relay: relay::RelayState::new(),
            auth: auth::AuthState::new(None, false),
            ice_servers: vec![],
            https_url: "https://127.0.0.1:8443".into(),
            http_url: Some("http://127.0.0.1:8080".into()),
            tls_enabled: true,
            ca_cert_pem: None,
            https_port: 8443,
        };
        let app = http_server::build_onboarding_router(state);

        let zh_resp = app
            .clone()
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(zh_resp.status(), StatusCode::OK);
        let zh_body = axum::body::to_bytes(zh_resp.into_body(), usize::MAX).await.unwrap();
        let zh_html = String::from_utf8(zh_body.to_vec()).unwrap();
        assert!(zh_html.contains(r#"lang="zh-CN""#));
        assert!(zh_html.contains("欢迎使用 SendAny 局域网直传"));

        let en_resp = app
            .clone()
            .oneshot(Request::builder().uri("/?lang=en").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(en_resp.status(), StatusCode::OK);
        let en_body = axum::body::to_bytes(en_resp.into_body(), usize::MAX).await.unwrap();
        let en_html = String::from_utf8(en_body.to_vec()).unwrap();
        assert!(en_html.contains(r#"lang="en""#));
        assert!(en_html.contains("Enter SendAny HTTPS"));

        let accept_en_resp = app
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header(header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let accept_en_html = String::from_utf8(
            axum::body::to_bytes(accept_en_resp.into_body(), usize::MAX)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(accept_en_html.contains(r#"lang="en""#));
    }
}
