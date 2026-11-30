use clap::Parser;
use std::path::PathBuf;

#[derive(Debug, Clone, Parser)]
#[command(
    name = "sendany",
    version,
    about = "SendAny - 局域网 WebRTC 点对点大文件与文本直传服务"
)]
pub struct Cli {
    /// 监听地址
    #[arg(long, default_value = "0.0.0.0", env = "SENDANY_BIND")]
    pub bind: String,

    /// 主 HTTPS 服务端口（关闭 TLS 时作为主 HTTP 端口）
    #[arg(long, default_value_t = 8443, env = "SENDANY_HTTPS_PORT")]
    pub https_port: u16,

    /// 辅助 HTTP 引导与证书下载端口（设为 0 可禁用）
    #[arg(long, default_value_t = 8080, env = "SENDANY_HTTP_PORT")]
    pub http_port: u16,

    /// 关闭内置 HTTPS（仅适用于外部反向代理已提供 HTTPS 终结的场景）
    #[arg(long, default_value_t = false, env = "SENDANY_NO_TLS")]
    pub no_tls: bool,

    /// 外部 TLS 证书路径 (PEM)
    #[arg(long, env = "SENDANY_TLS_CERT")]
    pub tls_cert: Option<PathBuf>,

    /// 外部 TLS 私钥路径 (PEM)
    #[arg(long, env = "SENDANY_TLS_KEY")]
    pub tls_key: Option<PathBuf>,

    /// 持久化证书与运行数据目录（默认 ~/.config/sendany）
    #[arg(long, env = "SENDANY_DATA_DIR")]
    pub data_dir: Option<PathBuf>,

    /// 可选局域网访问口令（同时保护网页配置与 WebSocket 信令）
    #[arg(long, env = "SENDANY_PASSWORD")]
    pub password: Option<String>,

    /// 可选自定义 STUN 服务器（默认留空，纯离线局域网直连）
    #[arg(long = "stun", env = "SENDANY_STUN")]
    pub stun_urls: Vec<String>,

    /// 附加自签名证书 SAN（域名或 IP，可重复传入）
    #[arg(long = "san", env = "SENDANY_SAN")]
    pub extra_sans: Vec<String>,
}

impl Cli {
    pub fn resolved_data_dir(&self) -> PathBuf {
        if let Some(dir) = &self.data_dir {
            return dir.clone();
        }
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("sendany")
    }
}
