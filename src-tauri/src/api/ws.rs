use crate::models::{RoomSnapshot, ServerWsEvent};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};
use tokio::time::{interval, Duration, MissedTickBehavior};

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<WsHubState>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_socket(socket, state))
}

#[derive(Clone)]
pub struct WsHubState {
    pub tx: broadcast::Sender<ServerWsEvent>,
    pub latest_snapshot: Arc<RwLock<Option<RoomSnapshot>>>,
}

impl WsHubState {
    pub fn new(tx: broadcast::Sender<ServerWsEvent>, latest_snapshot: Arc<RwLock<Option<RoomSnapshot>>>) -> Self {
        Self { tx, latest_snapshot }
    }

    pub async fn publish(&self, event: ServerWsEvent) {
        if let ServerWsEvent::Snapshot(ref snap) = event {
            *self.latest_snapshot.write().await = Some((**snap).clone());
        }
        let _ = self.tx.send(event);
    }
}

async fn handle_ws_socket(socket: WebSocket, state: WsHubState) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = state.tx.subscribe();

    // Send initial snapshot immediately upon connection if one is available.
    if let Some(snap) = state.latest_snapshot.read().await.clone() {
        let initial = ServerWsEvent::Snapshot(Box::new(snap));
        if let Ok(json) = serde_json::to_string(&initial) {
            if sender.send(Message::Text(json.into())).await.is_err() {
                return;
            }
        }
    }

    // Coalesce rapid `snapshot` broadcasts per client at ~120ms intervals, mirroring Node server.
    let mut pending_snapshot: Option<Box<RoomSnapshot>> = None;
    let mut flush_tick = interval(Duration::from_millis(120));
    flush_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Ping(payload))) => {
                        if sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            event = rx.recv() => {
                match event {
                    Ok(ServerWsEvent::Snapshot(snap)) => {
                        pending_snapshot = Some(snap);
                    }
                    Ok(other) => {
                        // Flush any pending snapshot first so event ordering stays coherent.
                        if let Some(snap) = pending_snapshot.take() {
                            let snap_ev = ServerWsEvent::Snapshot(snap);
                            if let Ok(json) = serde_json::to_string(&snap_ev) {
                                if sender.send(Message::Text(json.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                        if let Ok(json) = serde_json::to_string(&other) {
                            if sender.send(Message::Text(json.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Replace stale queue with latest cached snapshot on next tick.
                        if let Some(snap) = state.latest_snapshot.read().await.clone() {
                            pending_snapshot = Some(Box::new(snap));
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = flush_tick.tick() => {
                if let Some(snap) = pending_snapshot.take() {
                    let snap_ev = ServerWsEvent::Snapshot(snap);
                    if let Ok(json) = serde_json::to_string(&snap_ev) {
                        if sender.send(Message::Text(json.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }
}
