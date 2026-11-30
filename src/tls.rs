use anyhow::{Context, Result};
use rcgen::{
    BasicConstraints, Certificate, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose,
    IsCa, KeyPair, KeyUsagePurpose, SanType,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;
use std::sync::Arc;
use time::{Duration, OffsetDateTime};

pub struct TlsBundle {
    pub server_config: Arc<rustls::ServerConfig>,
    pub ca_cert_pem: Option<Vec<u8>>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct SanState {
    sans: BTreeSet<String>,
    issued_unix: i64,
}

pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub fn load_external_tls(cert_path: &Path, key_path: &Path) -> Result<TlsBundle> {
    install_crypto_provider();
    let cert_pem = fs::read(cert_path)
        .with_context(|| format!("读取外部 TLS 证书失败: {}", cert_path.display()))?;
    let key_pem = fs::read(key_path)
        .with_context(|| format!("读取外部 TLS 私钥失败: {}", key_path.display()))?;
    let server_config = build_rustls_config(&cert_pem, &key_pem)?;
    Ok(TlsBundle {
        server_config,
        ca_cert_pem: None,
    })
}

pub fn ensure_local_tls(
    data_dir: &Path,
    lan_ipv4s: &[Ipv4Addr],
    extra_sans: &[String],
) -> Result<TlsBundle> {
    install_crypto_provider();
    let certs_dir = data_dir.join("certs");
    fs::create_dir_all(&certs_dir)
        .with_context(|| format!("创建证书目录失败: {}", certs_dir.display()))?;

    let ca_cert_path = certs_dir.join("ca-cert.pem");
    let ca_key_path = certs_dir.join("ca-key.pem");
    let server_cert_path = certs_dir.join("server-cert.pem");
    let server_key_path = certs_dir.join("server-key.pem");
    let san_state_path = certs_dir.join("san-state.json");

    let (ca_cert, ca_key, ca_pem) = load_or_create_ca(&ca_cert_path, &ca_key_path)?;

    let mut desired_sans = BTreeSet::new();
    desired_sans.insert("localhost".to_string());
    desired_sans.insert("127.0.0.1".to_string());
    desired_sans.insert("::1".to_string());
    for ip in lan_ipv4s {
        desired_sans.insert(ip.to_string());
    }
    for extra in extra_sans {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            desired_sans.insert(trimmed.to_string());
        }
    }

    let now_unix = OffsetDateTime::now_utc().unix_timestamp();
    let needs_reissue = if server_cert_path.exists()
        && server_key_path.exists()
        && san_state_path.exists()
    {
        match fs::read_to_string(&san_state_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SanState>(&raw).ok())
        {
            Some(prev) => {
                let age_days = (now_unix - prev.issued_unix) / 86_400;
                prev.sans != desired_sans || age_days >= 300
            }
            None => true,
        }
    } else {
        true
    };

    if needs_reissue {
        let (leaf_cert_pem, leaf_key_pem) =
            issue_leaf_cert(&ca_cert, &ca_key, &desired_sans)?;
        fs::write(&server_cert_path, &leaf_cert_pem)?;
        fs::write(&server_key_path, &leaf_key_pem)?;
        let state = SanState {
            sans: desired_sans,
            issued_unix: now_unix,
        };
        fs::write(&san_state_path, serde_json::to_vec_pretty(&state)?)?;
    }

    let leaf_cert_pem = fs::read(&server_cert_path)?;
    let leaf_key_pem = fs::read(&server_key_path)?;

    let mut full_chain_pem = leaf_cert_pem;
    if !full_chain_pem.ends_with(b"\n") {
        full_chain_pem.push(b'\n');
    }
    full_chain_pem.extend_from_slice(&ca_pem);

    let server_config = build_rustls_config(&full_chain_pem, &leaf_key_pem)?;
    Ok(TlsBundle {
        server_config,
        ca_cert_pem: Some(ca_pem),
    })
}

fn load_or_create_ca(
    ca_cert_path: &Path,
    ca_key_path: &Path,
) -> Result<(Certificate, KeyPair, Vec<u8>)> {
    if ca_cert_path.exists() && ca_key_path.exists() {
        if let (Ok(cert_pem), Ok(key_pem)) = (
            fs::read_to_string(ca_cert_path),
            fs::read_to_string(ca_key_path),
        ) {
            if let (Ok(ca_key), Ok(params)) = (
                KeyPair::from_pem(&key_pem),
                CertificateParams::from_ca_cert_pem(&cert_pem),
            ) {
                if let Ok(ca_cert) = params.self_signed(&ca_key) {
                    return Ok((ca_cert, ca_key, cert_pem.into_bytes()));
                }
            }
        }
    }

    let ca_key = KeyPair::generate()?;
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "SendAny Local LAN Root CA");
    dn.push(DnType::OrganizationName, "SendAny Local");
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let now = OffsetDateTime::now_utc();
    params.not_before = now - Duration::days(1);
    params.not_after = now + Duration::days(3650);

    let ca_cert = params.self_signed(&ca_key)?;
    let ca_pem = ca_cert.pem();
    fs::write(ca_cert_path, &ca_pem)?;
    fs::write(ca_key_path, ca_key.serialize_pem())?;
    Ok((ca_cert, ca_key, ca_pem.into_bytes()))
}

fn issue_leaf_cert(
    ca_cert: &Certificate,
    ca_key: &KeyPair,
    sans: &BTreeSet<String>,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let leaf_key = KeyPair::generate()?;
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "SendAny LAN Server");
    dn.push(DnType::OrganizationName, "SendAny Local");
    params.distinguished_name = dn;
    params.is_ca = IsCa::NoCa;
    params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];

    // <= 398 days required by Safari / Apple platforms
    let now = OffsetDateTime::now_utc();
    params.not_before = now - Duration::days(1);
    params.not_after = now + Duration::days(365);

    for san in sans {
        if let Ok(ip) = san.parse::<IpAddr>() {
            params.subject_alt_names.push(SanType::IpAddress(ip));
        } else if let Ok(dns) = san.clone().try_into() {
            params.subject_alt_names.push(SanType::DnsName(dns));
        }
    }

    let leaf_cert = params.signed_by(&leaf_key, ca_cert, ca_key)?;
    Ok((
        leaf_cert.pem().into_bytes(),
        leaf_key.serialize_pem().into_bytes(),
    ))
}

fn build_rustls_config(cert_pem: &[u8], key_pem: &[u8]) -> Result<Arc<rustls::ServerConfig>> {
    let mut cert_reader = std::io::BufReader::new(cert_pem);
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_reader)
        .collect::<std::result::Result<Vec<_>, _>>()
        .context("解析 TLS 证书链失败")?;

    let mut key_reader = std::io::BufReader::new(key_pem);
    let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut key_reader)
        .context("解析 TLS 私钥失败")?
        .context("未在 PEM 中找到有效私钥")?;

    let mut cfg = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .context("构建 rustls ServerConfig 失败")?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}
