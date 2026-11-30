use axum::http::{header, HeaderMap};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

pub const AUTH_COOKIE_NAME: &str = "sendany_auth";

#[derive(Clone)]
pub struct AuthState {
    password: Option<String>,
    signing_key: [u8; 32],
    secure_cookie: bool,
}

impl AuthState {
    pub fn new(password: Option<String>, secure_cookie: bool) -> Self {
        let mut key = [0u8; 32];
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        key[..16].copy_from_slice(a.as_bytes());
        key[16..].copy_from_slice(b.as_bytes());
        Self {
            password: password.filter(|p| !p.is_empty()),
            signing_key: key,
            secure_cookie,
        }
    }

    pub fn requires_auth(&self) -> bool {
        self.password.is_some()
    }

    pub fn verify_password(&self, candidate: &str) -> bool {
        match &self.password {
            None => true,
            Some(expected) => expected.as_bytes().ct_eq(candidate.as_bytes()).into(),
        }
    }

    pub fn issue_cookie_header(&self) -> String {
        let token = self.make_token();
        let secure_flag = if self.secure_cookie { "; Secure" } else { "" };
        format!("{AUTH_COOKIE_NAME}={token}; HttpOnly; SameSite=Strict; Path=/{secure_flag}")
    }

    pub fn is_authorized(&self, headers: &HeaderMap) -> bool {
        if !self.requires_auth() {
            return true;
        }
        let Some(cookie_header) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
            return false;
        };
        for pair in cookie_header.split(';') {
            let mut parts = pair.trim().splitn(2, '=');
            if let (Some(name), Some(value)) = (parts.next(), parts.next()) {
                if name == AUTH_COOKIE_NAME && self.verify_token(value) {
                    return true;
                }
            }
        }
        false
    }

    fn make_token(&self) -> String {
        let nonce = Uuid::new_v4().simple().to_string();
        let sig = self.sign_nonce(&nonce);
        format!("{nonce}.{sig}")
    }

    fn verify_token(&self, token: &str) -> bool {
        let Some((nonce, sig_hex)) = token.split_once('.') else {
            return false;
        };
        let Ok(provided) = hex::decode(sig_hex) else {
            return false;
        };
        let mut mac = HmacSha256::new_from_slice(&self.signing_key).expect("HMAC accepts any key");
        mac.update(nonce.as_bytes());
        mac.verify_slice(&provided).is_ok()
    }

    fn sign_nonce(&self, nonce: &str) -> String {
        let mut mac = HmacSha256::new_from_slice(&self.signing_key).expect("HMAC accepts any key");
        mac.update(nonce.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }
}
