use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, RwLock};
use uuid::Uuid;

pub const MAX_SIGNAL_TEXT_BYTES: usize = 64 * 1024;
const IDLE_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(45);
pub const WS_CLOSE_REPLACED: u16 = 4409;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub id: String,
    pub name: String,
    pub device_type: String,
    pub room: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    Hello {
        name: String,
        #[serde(rename = "deviceType")]
        device_type: String,
        room: Option<String>,
        #[serde(rename = "clientId")]
        client_id: Option<String>,
    },
    Rename {
        name: String,
    },
    JoinRoom {
        room: String,
    },
    Signal {
        to: String,
        payload: serde_json::Value,
    },
    Ping,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage {
    Pong,
    PeerJoined {
        peer: PeerInfo,
    },
    PeerLeft {
        #[serde(rename = "peerId")]
        peer_id: String,
    },
    PeerUpdated {
        peer: PeerInfo,
    },
    Signal {
        from: String,
        payload: serde_json::Value,
    },
    Error {
        message: String,
    },
}

struct PeerHandle {
    info: PeerInfo,
    client_id: Option<String>,
    remote_ip: Option<IpAddr>,
    tx: mpsc::UnboundedSender<String>,
    evict_tx: watch::Sender<bool>,
}

#[derive(Default)]
struct InnerState {
    peers: HashMap<String, PeerHandle>,
    rooms: HashMap<String, HashSet<String>>,
}

#[derive(Clone, Default)]
pub struct SignalingState {
    inner: Arc<RwLock<InnerState>>,
}

fn normalize_room(raw: Option<&str>) -> String {
    match raw {
        Some(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("lobby") {
                "lobby".to_string()
            } else {
                trimmed
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .take(16)
                    .collect::<String>()
                    .to_ascii_uppercase()
            }
        }
        None => "lobby".to_string(),
    }
}

fn sanitize_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(32)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "局域网设备".to_string()
    } else {
        trimmed.to_string()
    }
}

fn sanitize_device_type(raw: &str) -> String {
    match raw {
        "phone" | "tablet" | "laptop" | "desktop" => raw.to_string(),
        _ => "laptop".to_string(),
    }
}

fn sanitize_client_id(raw: Option<String>) -> Option<String> {
    raw.and_then(|s| {
        let cleaned: String = s
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(64)
            .collect();
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    })
}

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6)),
        v4 => v4,
    }
}

impl SignalingState {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn handle_socket(&self, socket: WebSocket, remote_ip: Option<IpAddr>) {
        let remote_ip = remote_ip.map(normalize_ip);
        let peer_id = Uuid::new_v4().to_string();
        let (mut ws_tx, mut ws_rx) = socket.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let (evict_tx, mut writer_evict_rx) = watch::channel(false);
        let mut reader_evict_rx = evict_tx.subscribe();

        let writer_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = writer_evict_rx.changed() => {
                        if *writer_evict_rx.borrow() {
                            let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                code: WS_CLOSE_REPLACED,
                                reason: "Replaced by newer session".into(),
                            }))).await;
                            break;
                        }
                    }
                    maybe_msg = rx.recv() => {
                        match maybe_msg {
                            Some(msg) => {
                                if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
        });

        let mut registered = false;

        loop {
            let next_frame = tokio::select! {
                _ = reader_evict_rx.changed() => {
                    if *reader_evict_rx.borrow() {
                        break;
                    }
                    continue;
                }
                timed = tokio::time::timeout(IDLE_HEARTBEAT_TIMEOUT, ws_rx.next()) => {
                    match timed {
                        Ok(Some(Ok(frame))) => frame,
                        Ok(Some(Err(_))) | Ok(None) => break,
                        Err(_) => {
                            // Idle timeout: peer missed heartbeats (e.g. phone slept or half-open socket)
                            break;
                        }
                    }
                }
            };

            match next_frame {
                Message::Text(text) => {
                    if text.len() > MAX_SIGNAL_TEXT_BYTES {
                        let _ = tx.send(
                            serde_json::to_string(&ServerMessage::Error {
                                message: "信令消息体积超出限制，文件数据必须走 WebRTC P2P 通道".into(),
                            })
                            .unwrap_or_default(),
                        );
                        continue;
                    }

                    let Ok(parsed) = serde_json::from_str::<ClientMessage>(&text) else {
                        continue;
                    };

                    match parsed {
                        ClientMessage::Ping => {
                            let _ = tx.send(
                                serde_json::to_string(&ServerMessage::Pong).unwrap_or_default(),
                            );
                        }
                        ClientMessage::Hello {
                            name,
                            device_type,
                            room,
                            client_id,
                        } => {
                            let clean_client_id = sanitize_client_id(client_id);
                            let info = PeerInfo {
                                id: peer_id.clone(),
                                name: sanitize_name(&name),
                                device_type: sanitize_device_type(&device_type),
                                room: normalize_room(room.as_deref()),
                                client_id: clean_client_id.clone(),
                            };
                            registered = true;
                            self.register_or_move_peer(
                                info,
                                clean_client_id,
                                remote_ip,
                                tx.clone(),
                                evict_tx.clone(),
                            )
                            .await;
                        }
                        ClientMessage::Rename { name } if registered => {
                            self.rename_peer(&peer_id, sanitize_name(&name)).await;
                        }
                        ClientMessage::JoinRoom { room } if registered => {
                            let next_room = normalize_room(Some(&room));
                            self.move_peer_room(&peer_id, next_room).await;
                        }
                        ClientMessage::Signal { to, payload } if registered => {
                            self.relay_signal(&peer_id, &to, payload).await;
                        }
                        _ => {}
                    }
                }
                Message::Binary(_) => {
                    let _ = tx.send(
                        serde_json::to_string(&ServerMessage::Error {
                            message: "禁止通过服务端转发二进制数据".into(),
                        })
                        .unwrap_or_default(),
                    );
                }
                Message::Close(_) => break,
                _ => {}
            }
        }

        if registered {
            self.remove_peer(&peer_id).await;
        }
        drop(tx);
        let _ = writer_task.await;
    }

    async fn register_or_move_peer(
        &self,
        info: PeerInfo,
        client_id: Option<String>,
        remote_ip: Option<IpAddr>,
        tx: mpsc::UnboundedSender<String>,
        evict_tx: watch::Sender<bool>,
    ) {
        let (peers_in_room, broadcast_targets, room, evicted_notifications, evicted_senders) = {
            let mut state = self.inner.write().await;

            // Evict any stale connection belonging to the same client_id OR the same non-loopback LAN IP
            let mut evicted_notifications: Vec<(Vec<mpsc::UnboundedSender<String>>, String)> =
                Vec::new();
            let mut evicted_senders: Vec<watch::Sender<bool>> = Vec::new();

            let stale_ids: Vec<String> = state
                .peers
                .iter()
                .filter(|(pid, handle)| {
                    if pid.as_str() == info.id.as_str() {
                        return false;
                    }
                    let same_client =
                        client_id.is_some() && handle.client_id.as_ref() == client_id.as_ref();
                    let same_lan_ip = matches!(
                        (remote_ip, handle.remote_ip),
                        (Some(a), Some(b)) if a == b && !a.is_loopback()
                    );
                    same_client || same_lan_ip
                })
                .map(|(pid, _)| pid.clone())
                .collect();

            for stale_id in stale_ids {
                if let Some(stale) = state.peers.remove(&stale_id) {
                    if let Some(members) = state.rooms.get_mut(&stale.info.room) {
                        members.remove(&stale_id);
                        if members.is_empty() {
                            state.rooms.remove(&stale.info.room);
                        }
                    }
                    let targets: Vec<mpsc::UnboundedSender<String>> = state
                        .rooms
                        .get(&stale.info.room)
                        .into_iter()
                        .flat_map(|members| members.iter())
                        .filter_map(|id| state.peers.get(id).map(|p| p.tx.clone()))
                        .collect();
                    evicted_notifications.push((targets, stale_id));
                    evicted_senders.push(stale.evict_tx);
                }
            }

            if let Some(prev) = state.peers.remove(&info.id) {
                if let Some(members) = state.rooms.get_mut(&prev.info.room) {
                    members.remove(&info.id);
                }
            }

            let room_name = info.room.clone();
            let member_ids: Vec<String> = state
                .rooms
                .get(&room_name)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default();

            let mut peers_in_room = Vec::new();
            let mut targets = Vec::new();
            for mid in member_ids {
                if let Some(peer) = state.peers.get(&mid) {
                    peers_in_room.push(peer.info.clone());
                    targets.push(peer.tx.clone());
                }
            }

            state
                .rooms
                .entry(room_name.clone())
                .or_default()
                .insert(info.id.clone());
            state.peers.insert(
                info.id.clone(),
                PeerHandle {
                    info: info.clone(),
                    client_id,
                    remote_ip,
                    tx: tx.clone(),
                    evict_tx,
                },
            );

            (
                peers_in_room,
                targets,
                room_name,
                evicted_notifications,
                evicted_senders,
            )
        };

        for ev in evicted_senders {
            let _ = ev.send(true);
        }
        for (targets, stale_id) in evicted_notifications {
            let left_msg =
                serde_json::to_string(&ServerMessage::PeerLeft { peer_id: stale_id }).unwrap();
            for target in targets {
                let _ = target.send(left_msg.clone());
            }
        }

        let welcome_json = serde_json::json!({
            "type": "welcome",
            "self": info,
            "room": room,
            "peers": peers_in_room,
        })
        .to_string();
        let _ = tx.send(welcome_json);

        let joined_json = serde_json::to_string(&ServerMessage::PeerJoined { peer: info }).unwrap();
        for target in broadcast_targets {
            let _ = target.send(joined_json.clone());
        }
    }

    async fn rename_peer(&self, peer_id: &str, new_name: String) {
        let (updated, targets) = {
            let mut state = self.inner.write().await;
            let Some(handle) = state.peers.get_mut(peer_id) else {
                return;
            };
            handle.info.name = new_name;
            let updated = handle.info.clone();
            let room_name = updated.room.clone();
            let targets: Vec<mpsc::UnboundedSender<String>> = state
                .rooms
                .get(&room_name)
                .into_iter()
                .flat_map(|members| members.iter())
                .filter_map(|id| state.peers.get(id).map(|p| p.tx.clone()))
                .collect();
            (updated, targets)
        };

        let msg = serde_json::to_string(&ServerMessage::PeerUpdated { peer: updated }).unwrap();
        for target in targets {
            let _ = target.send(msg.clone());
        }
    }

    async fn move_peer_room(&self, peer_id: &str, next_room: String) {
        let (info, client_id, remote_ip, tx, evict_tx, old_targets) = {
            let mut state = self.inner.write().await;
            let Some(prev) = state.peers.get(peer_id) else {
                return;
            };
            let old_room = prev.info.room.clone();
            if old_room == next_room {
                return;
            }
            let mut updated_info = prev.info.clone();
            updated_info.room = next_room.clone();
            let client_id = prev.client_id.clone();
            let remote_ip = prev.remote_ip;
            let tx = prev.tx.clone();
            let evict_tx = prev.evict_tx.clone();

            if let Some(members) = state.rooms.get_mut(&old_room) {
                members.remove(peer_id);
                if members.is_empty() {
                    state.rooms.remove(&old_room);
                }
            }
            let old_targets: Vec<mpsc::UnboundedSender<String>> = state
                .rooms
                .get(&old_room)
                .into_iter()
                .flat_map(|members| members.iter())
                .filter_map(|id| state.peers.get(id).map(|p| p.tx.clone()))
                .collect();

            (updated_info, client_id, remote_ip, tx, evict_tx, old_targets)
        };

        let left_msg = serde_json::to_string(&ServerMessage::PeerLeft {
            peer_id: peer_id.to_string(),
        })
        .unwrap();
        for target in old_targets {
            let _ = target.send(left_msg.clone());
        }

        self.register_or_move_peer(info, client_id, remote_ip, tx, evict_tx)
            .await;
    }

    async fn relay_signal(&self, from_id: &str, to_id: &str, payload: serde_json::Value) {
        let target_tx = {
            let state = self.inner.read().await;
            let (Some(from_peer), Some(to_peer)) =
                (state.peers.get(from_id), state.peers.get(to_id))
            else {
                return;
            };
            if from_peer.info.room != to_peer.info.room {
                return;
            }
            to_peer.tx.clone()
        };

        let msg = serde_json::to_string(&ServerMessage::Signal {
            from: from_id.to_string(),
            payload,
        })
        .unwrap();
        let _ = target_tx.send(msg);
    }

    async fn remove_peer(&self, peer_id: &str) {
        let targets = {
            let mut state = self.inner.write().await;
            let Some(removed) = state.peers.remove(peer_id) else {
                return;
            };
            if let Some(members) = state.rooms.get_mut(&removed.info.room) {
                members.remove(peer_id);
                if members.is_empty() {
                    state.rooms.remove(&removed.info.room);
                }
            }
            state
                .rooms
                .get(&removed.info.room)
                .into_iter()
                .flat_map(|members| members.iter())
                .filter_map(|id| state.peers.get(id).map(|p| p.tx.clone()))
                .collect::<Vec<_>>()
        };

        let left_msg = serde_json::to_string(&ServerMessage::PeerLeft {
            peer_id: peer_id.to_string(),
        })
        .unwrap();
        for target in targets {
            let _ = target.send(left_msg.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[tokio::test]
    async fn non_loopback_same_ip_evicts_previous_connection() {
        let state = SignalingState::new();
        let lan_ip = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 50, 79)));
        let other_ip = Some(IpAddr::V4(Ipv4Addr::new(192, 168, 50, 100)));

        let (tx_other, mut rx_other) = mpsc::unbounded_channel();
        let (ev_other, _) = watch::channel(false);
        state
            .register_or_move_peer(
                PeerInfo {
                    id: "other-1".into(),
                    name: "Other".into(),
                    device_type: "desktop".into(),
                    room: "lobby".into(),
                    client_id: Some("cid-other".into()),
                },
                Some("cid-other".into()),
                other_ip,
                tx_other,
                ev_other,
            )
            .await;

        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (ev1, ev1_rx) = watch::channel(false);
        state
            .register_or_move_peer(
                PeerInfo {
                    id: "lan-old".into(),
                    name: "OldBrowser".into(),
                    device_type: "laptop".into(),
                    room: "lobby".into(),
                    client_id: Some("cid-browser-1".into()),
                },
                Some("cid-browser-1".into()),
                lan_ip,
                tx1,
                ev1,
            )
            .await;

        // Different clientId from the same non-loopback LAN IP must evict lan-old
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let (ev2, _) = watch::channel(false);
        state
            .register_or_move_peer(
                PeerInfo {
                    id: "lan-new".into(),
                    name: "NewBrowser".into(),
                    device_type: "laptop".into(),
                    room: "lobby".into(),
                    client_id: Some("cid-browser-2".into()),
                },
                Some("cid-browser-2".into()),
                lan_ip,
                tx2,
                ev2,
            )
            .await;

        assert!(*ev1_rx.borrow(), "Old connection from same LAN IP must be evicted");
        let welcome2 = rx2.recv().await.unwrap();
        assert!(!welcome2.contains("lan-old"), "New connection must not see old connection from same LAN IP");

        let mut saw_left = false;
        while let Ok(msg) = rx_other.try_recv() {
            if msg.contains(r#""type":"peer_left""#) && msg.contains("lan-old") {
                saw_left = true;
            }
        }
        assert!(saw_left, "Other LAN peers must receive peer_left for evicted same-IP connection");
    }

    #[tokio::test]
    async fn loopback_ip_allows_distinct_client_ids() {
        let state = SignalingState::new();
        let lo = Some(IpAddr::V4(Ipv4Addr::LOCALHOST));

        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (ev1, ev1_rx) = watch::channel(false);
        state
            .register_or_move_peer(
                PeerInfo {
                    id: "lo-1".into(),
                    name: "Local1".into(),
                    device_type: "laptop".into(),
                    room: "lobby".into(),
                    client_id: Some("cid-1".into()),
                },
                Some("cid-1".into()),
                lo,
                tx1,
                ev1,
            )
            .await;

        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let (ev2, _) = watch::channel(false);
        state
            .register_or_move_peer(
                PeerInfo {
                    id: "lo-2".into(),
                    name: "Local2".into(),
                    device_type: "laptop".into(),
                    room: "lobby".into(),
                    client_id: Some("cid-2".into()),
                },
                Some("cid-2".into()),
                lo,
                tx2,
                ev2,
            )
            .await;

        assert!(!*ev1_rx.borrow(), "Loopback connections with different clientIds should coexist");
        let welcome2 = rx2.recv().await.unwrap();
        assert!(welcome2.contains("lo-1"));
    }
}
