use axum::{
    body::{Body, Bytes},
    http::{header, HeaderValue, StatusCode},
    response::Response,
};
use futures_util::stream;
use serde::Serialize;
use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch, Mutex};

const RELAY_CHANNEL_CAPACITY: usize = 128;
const RENDEZVOUS_TIMEOUT: Duration = Duration::from_secs(60);
const COMPLETED_RETENTION: Duration = Duration::from_secs(15);
const STALE_SLOT_EXPIRY: Duration = Duration::from_secs(90);

#[derive(Clone, Copy, Debug)]
struct RelayMeta {
    size: Option<u64>,
}

pub struct DownloadQuery {
    pub download: bool,
    pub name: Option<String>,
    pub size: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressResponse {
    found: bool,
    delivered_bytes: u64,
    total_bytes: Option<u64>,
    done: bool,
    failed: bool,
}

struct RelaySlot {
    tx: Mutex<Option<mpsc::Sender<Result<Bytes, io::Error>>>>,
    rx: Mutex<Option<mpsc::Receiver<Result<Bytes, io::Error>>>>,
    meta_tx: watch::Sender<Option<RelayMeta>>,
    meta_rx: watch::Receiver<Option<RelayMeta>>,
    delivered_bytes: AtomicU64,
    expected_bytes: AtomicU64,
    receiver_attached: AtomicBool,
    upload_complete: AtomicBool,
    download_complete: AtomicBool,
    failed: AtomicBool,
    cancelled: AtomicBool,
    created_at: Instant,
}

impl RelaySlot {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel(RELAY_CHANNEL_CAPACITY);
        let (meta_tx, meta_rx) = watch::channel(None);
        Self {
            tx: Mutex::new(Some(tx)),
            rx: Mutex::new(Some(rx)),
            meta_tx,
            meta_rx,
            delivered_bytes: AtomicU64::new(0),
            expected_bytes: AtomicU64::new(u64::MAX),
            receiver_attached: AtomicBool::new(false),
            upload_complete: AtomicBool::new(false),
            download_complete: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            created_at: Instant::now(),
        }
    }

    fn is_done(&self) -> bool {
        if self.failed.load(Ordering::Acquire) || self.cancelled.load(Ordering::Acquire) {
            return false;
        }
        if self.download_complete.load(Ordering::Acquire) {
            return true;
        }
        if self.upload_complete.load(Ordering::Acquire) && self.receiver_attached.load(Ordering::Acquire) {
            let expected = self.expected_bytes.load(Ordering::Acquire);
            if expected != u64::MAX && self.delivered_bytes.load(Ordering::Acquire) >= expected {
                return true;
            }
        }
        false
    }
}

struct StreamFinishGuard {
    slot: Arc<RelaySlot>,
    relay_state: RelayState,
    token: String,
    eof_reached: bool,
}

impl Drop for StreamFinishGuard {
    fn drop(&mut self) {
        let expected = self.slot.expected_bytes.load(Ordering::Acquire);
        let delivered = self.slot.delivered_bytes.load(Ordering::Acquire);
        let all_bytes_delivered = self.eof_reached || (expected != u64::MAX && delivered >= expected);

        if all_bytes_delivered && !self.slot.failed.load(Ordering::Acquire) {
            if self.slot.upload_complete.load(Ordering::Acquire) {
                self.slot.download_complete.store(true, Ordering::Release);
            }
        } else if !self.eof_reached {
            // Receiver closed socket mid-transfer before reading all bytes
            self.slot.failed.store(true, Ordering::Release);
        }
        self.relay_state
            .schedule_cleanup(self.token.clone(), COMPLETED_RETENTION);
    }
}

#[derive(Clone, Default)]
pub struct RelayState {
    slots: Arc<Mutex<HashMap<String, Arc<RelaySlot>>>>,
}

impl RelayState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn validate_token(token: &str) -> bool {
        (16..=128).contains(&token.len())
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    }

    pub fn parse_download_query(raw_query: Option<&str>) -> DownloadQuery {
        let mut download = false;
        let mut name = None;
        let mut size = None;

        if let Some(q) = raw_query {
            for pair in q.split('&') {
                if pair.is_empty() {
                    continue;
                }
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                match k {
                    "download" => download = v == "1" || v.eq_ignore_ascii_case("true"),
                    "name" => {
                        let decoded = percent_decode(v);
                        if !decoded.is_empty() {
                            name = Some(decoded);
                        }
                    }
                    "size" => {
                        if let Ok(parsed) = v.parse::<u64>() {
                            size = Some(parsed);
                        }
                    }
                    _ => {}
                }
            }
        }

        DownloadQuery {
            download,
            name,
            size,
        }
    }

    async fn get_or_create_slot(&self, token: &str) -> Arc<RelaySlot> {
        let mut slots = self.slots.lock().await;
        slots.retain(|_, slot| {
            let done_or_failed = slot.is_done() || slot.failed.load(Ordering::Acquire);
            if done_or_failed && slot.created_at.elapsed() > STALE_SLOT_EXPIRY {
                return false;
            }
            if !slot.upload_complete.load(Ordering::Acquire)
                && slot.delivered_bytes.load(Ordering::Acquire) == 0
                && slot.created_at.elapsed() > STALE_SLOT_EXPIRY
            {
                return false;
            }
            true
        });

        slots
            .entry(token.to_string())
            .or_insert_with(|| Arc::new(RelaySlot::new()))
            .clone()
    }

    fn schedule_cleanup(&self, token: String, after: Duration) {
        let slots = self.slots.clone();
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            let mut guard = slots.lock().await;
            if let Some(slot) = guard.get(&token) {
                let is_finished = slot.is_done()
                    || slot.failed.load(Ordering::Acquire)
                    || (slot.created_at.elapsed() > STALE_SLOT_EXPIRY
                        && !slot.upload_complete.load(Ordering::Acquire)
                        && slot.delivered_bytes.load(Ordering::Acquire) == 0);
                if is_finished {
                    guard.remove(&token);
                }
            }
        });
    }

    pub async fn handle_upload(
        &self,
        token: String,
        content_length: Option<u64>,
        body: Body,
    ) -> Response {
        if !Self::validate_token(&token) {
            return plain_error(StatusCode::BAD_REQUEST, "Invalid relay token");
        }

        let slot = self.get_or_create_slot(&token).await;
        if slot.cancelled.load(Ordering::Acquire) {
            return plain_error(StatusCode::GONE, "Relay cancelled");
        }

        let Some(tx) = slot.tx.lock().await.take() else {
            return plain_error(StatusCode::CONFLICT, "Relay upload slot already claimed");
        };

        if let Some(len) = content_length {
            slot.expected_bytes.store(len, Ordering::Release);
        }
        let _ = slot.meta_tx.send(Some(RelayMeta { size: content_length }));

        use futures_util::StreamExt;
        let mut data_stream = body.into_data_stream();
        let mut uploaded: u64 = 0;

        while let Some(chunk_res) = data_stream.next().await {
            if slot.cancelled.load(Ordering::Acquire) {
                slot.failed.store(true, Ordering::Release);
                drop(tx);
                self.schedule_cleanup(token, COMPLETED_RETENTION);
                return plain_error(StatusCode::GONE, "Relay cancelled");
            }

            let bytes = match chunk_res {
                Ok(b) => b,
                Err(err) => {
                    slot.failed.store(true, Ordering::Release);
                    let _ = tx
                        .send(Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            err.to_string(),
                        )))
                        .await;
                    drop(tx);
                    self.schedule_cleanup(token, COMPLETED_RETENTION);
                    return plain_error(StatusCode::BAD_REQUEST, "Upload stream error");
                }
            };

            if bytes.is_empty() {
                continue;
            }
            uploaded += bytes.len() as u64;

            match tokio::time::timeout(RENDEZVOUS_TIMEOUT, tx.send(Ok(bytes))).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => {
                    slot.failed.store(true, Ordering::Release);
                    self.schedule_cleanup(token, COMPLETED_RETENTION);
                    return plain_error(StatusCode::GONE, "Receiver disconnected");
                }
                Err(_) => {
                    slot.failed.store(true, Ordering::Release);
                    drop(tx);
                    self.schedule_cleanup(token, COMPLETED_RETENTION);
                    return plain_error(StatusCode::GATEWAY_TIMEOUT, "Receiver rendezvous timed out");
                }
            }
        }

        if let Some(expected) = content_length {
            if uploaded != expected {
                slot.failed.store(true, Ordering::Release);
                let _ = tx
                    .send(Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Truncated upload",
                    )))
                    .await;
                drop(tx);
                self.schedule_cleanup(token, COMPLETED_RETENTION);
                return plain_error(StatusCode::BAD_REQUEST, "Truncated upload");
            }
        }

        slot.upload_complete.store(true, Ordering::Release);
        drop(tx);
        self.schedule_cleanup(token, STALE_SLOT_EXPIRY);

        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .body(format!(r#"{{"ok":true,"bytes":{uploaded}}}"#).into())
            .unwrap()
    }

    pub async fn handle_download(&self, token: String, query: DownloadQuery) -> Response {
        if !Self::validate_token(&token) {
            return plain_error(StatusCode::BAD_REQUEST, "Invalid relay token");
        }

        let slot = self.get_or_create_slot(&token).await;
        if slot.cancelled.load(Ordering::Acquire) {
            return plain_error(StatusCode::GONE, "Relay cancelled");
        }

        let Some(rx) = slot.rx.lock().await.take() else {
            return plain_error(StatusCode::CONFLICT, "Relay download slot already claimed");
        };
        slot.receiver_attached.store(true, Ordering::Release);

        if let Some(sz) = query.size {
            let _ = slot.expected_bytes.compare_exchange(
                u64::MAX,
                sz,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }

        let mut meta_rx = slot.meta_rx.clone();
        let meta = match tokio::time::timeout(RENDEZVOUS_TIMEOUT, async {
            loop {
                if let Some(m) = *meta_rx.borrow() {
                    return Some(m);
                }
                if slot.cancelled.load(Ordering::Acquire) || slot.failed.load(Ordering::Acquire) {
                    return None;
                }
                if meta_rx.changed().await.is_err() {
                    return *meta_rx.borrow();
                }
            }
        })
        .await
        {
            Ok(Some(m)) => m,
            Ok(None) => {
                slot.failed.store(true, Ordering::Release);
                drop(rx);
                self.schedule_cleanup(token, COMPLETED_RETENTION);
                return plain_error(StatusCode::GONE, "Relay cancelled before stream start");
            }
            Err(_) => {
                slot.failed.store(true, Ordering::Release);
                drop(rx);
                self.schedule_cleanup(token, COMPLETED_RETENTION);
                return plain_error(StatusCode::GATEWAY_TIMEOUT, "Sender rendezvous timed out");
            }
        };

        let total_len = meta.size.or(query.size);
        let guard = StreamFinishGuard {
            slot: slot.clone(),
            relay_state: self.clone(),
            token: token.clone(),
            eof_reached: false,
        };

        let body_stream = stream::unfold(Some((rx, guard)), |state| async move {
            let (mut rx, mut guard) = state?;
            match rx.recv().await {
                Some(Ok(bytes)) => {
                    guard
                        .slot
                        .delivered_bytes
                        .fetch_add(bytes.len() as u64, Ordering::AcqRel);
                    Some((Ok(bytes), Some((rx, guard))))
                }
                Some(Err(err)) => {
                    guard.slot.failed.store(true, Ordering::Release);
                    Some((Err(err), None))
                }
                None => {
                    guard.eof_reached = true;
                    if guard.slot.upload_complete.load(Ordering::Acquire)
                        && !guard.slot.failed.load(Ordering::Acquire)
                    {
                        guard.slot.download_complete.store(true, Ordering::Release);
                    } else {
                        guard.slot.failed.store(true, Ordering::Release);
                    }
                    None
                }
            }
        });

        let mut builder = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");

        if let Some(len) = total_len {
            builder = builder.header(header::CONTENT_LENGTH, len.to_string());
        }

        if query.download {
            let raw_name = query.name.as_deref().unwrap_or("sendany-file.bin");
            if let Ok(disposition) = HeaderValue::from_str(&format_content_disposition(raw_name)) {
                builder = builder.header(header::CONTENT_DISPOSITION, disposition);
            }
        }

        builder.body(Body::from_stream(body_stream)).unwrap()
    }

    pub async fn handle_progress(&self, token: String) -> Response {
        if !Self::validate_token(&token) {
            return plain_error(StatusCode::BAD_REQUEST, "Invalid relay token");
        }

        let slot = {
            let slots = self.slots.lock().await;
            slots.get(&token).cloned()
        };

        let Some(slot) = slot else {
            let body = serde_json::to_string(&ProgressResponse {
                found: false,
                delivered_bytes: 0,
                total_bytes: None,
                done: false,
                failed: false,
            })
            .unwrap();
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CACHE_CONTROL, "no-store")
                .body(body.into())
                .unwrap();
        };

        let raw_expected = slot.expected_bytes.load(Ordering::Acquire);
        let total_bytes = if raw_expected == u64::MAX {
            None
        } else {
            Some(raw_expected)
        };
        let payload = ProgressResponse {
            found: true,
            delivered_bytes: slot.delivered_bytes.load(Ordering::Acquire),
            total_bytes,
            done: slot.is_done(),
            failed: slot.failed.load(Ordering::Acquire) || slot.cancelled.load(Ordering::Acquire),
        };

        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .body(serde_json::to_string(&payload).unwrap().into())
            .unwrap()
    }

    pub async fn handle_cancel(&self, token: String) -> Response {
        if !Self::validate_token(&token) {
            return plain_error(StatusCode::BAD_REQUEST, "Invalid relay token");
        }

        let slot = {
            let slots = self.slots.lock().await;
            slots.get(&token).cloned()
        };

        if let Some(slot) = slot {
            slot.cancelled.store(true, Ordering::Release);
            slot.failed.store(true, Ordering::Release);
            let _ = slot.meta_tx.send(None);
            let _ = slot.tx.lock().await.take();
            let _ = slot.rx.lock().await.take();
            self.schedule_cleanup(token, COMPLETED_RETENTION);
        }

        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CACHE_CONTROL, "no-store")
            .body(r#"{"ok":true}"#.into())
            .unwrap()
    }
}

fn plain_error(status: StatusCode, msg: &str) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(msg.to_string().into())
        .unwrap()
}

pub fn format_content_disposition(raw_name: &str) -> String {
    let clean: String = raw_name
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .collect();
    let trimmed = if clean.trim().is_empty() {
        "sendany-file.bin"
    } else {
        clean.trim()
    };

    let ascii_fallback: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let ascii_fallback = if ascii_fallback.trim().is_empty() {
        "sendany-file.bin".to_string()
    } else {
        ascii_fallback
    };

    let encoded_utf8 = rfc5987_encode(trimmed);
    format!(
        "attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded_utf8}"
    )
}

fn rfc5987_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_download_query_and_decodes_utf8_name() {
        let q = RelayState::parse_download_query(Some("download=1&name=%E6%B5%8B%E8%AF%95%20file.zip&size=4096"));
        assert!(q.download);
        assert_eq!(q.name.as_deref(), Some("测试 file.zip"));
        assert_eq!(q.size, Some(4096));
    }

    #[test]
    fn formats_rfc5987_content_disposition() {
        let header_val = format_content_disposition("视频 录像 (2026).mp4");
        assert!(header_val.contains("attachment; filename=\""));
        assert!(header_val.contains("filename*=UTF-8''%E8%A7%86%E9%A2%91%20%E5%BD%95%E5%83%8F%20%282026%29.mp4"));
    }

    #[test]
    fn rejects_invalid_tokens() {
        assert!(!RelayState::validate_token("short"));
        assert!(!RelayState::validate_token("bad/token/with/slashes/here"));
        assert!(RelayState::validate_token("valid-token_0123456789abcdef"));
    }
}
