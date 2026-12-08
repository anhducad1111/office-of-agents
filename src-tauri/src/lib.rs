pub mod api;
pub mod auth;
pub mod discovery;
pub mod models;
pub mod orchestrator;
pub mod state;
pub mod uploads;

use rand::RngCore;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, RunEvent};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapConfig {
    pub url: String,
    pub token: String,
    pub is_desktop: bool,
    pub os_user: String,
    pub data_dir: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPickResult {
    pub ok: bool,
    pub path: Option<String>,
    pub canceled: bool,
    pub detail: Option<String>,
}

struct AppStateHolder {
    bootstrap: BootstrapConfig,
    store: Arc<state::room_store::RoomStore>,
    rt_handle: tokio::runtime::Handle,
}

#[tauri::command]
fn get_bootstrap_config(state: tauri::State<'_, Arc<AppStateHolder>>) -> BootstrapConfig {
    state.bootstrap.clone()
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> FolderPickResult {
    let picked = tokio::task::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
        .await
        .ok()
        .flatten();
    match picked {
        Some(fp) => {
            let resolved = fp.into_path().ok().map(|p| p.to_string_lossy().to_string());
            match resolved {
                Some(path) => FolderPickResult {
                    ok: true,
                    path: Some(path),
                    canceled: false,
                    detail: None,
                },
                None => FolderPickResult {
                    ok: false,
                    path: None,
                    canceled: true,
                    detail: Some("Selected path is not a local filesystem folder".into()),
                },
            }
        }
        None => FolderPickResult {
            ok: false,
            path: None,
            canceled: true,
            detail: None,
        },
    }
}

fn resolve_os_user() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Director".to_string())
}

fn generate_random_token() -> String {
    let mut bytes = [0u8; 24];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn start_embedded_server(
    data_dir: PathBuf,
    token: String,
    os_user: String,
) -> (u16, Arc<state::room_store::RoomStore>, tokio::runtime::Handle) {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
        .expect("Failed to bind embedded loopback HTTP listener");
    std_listener
        .set_nonblocking(true)
        .expect("Failed to configure nonblocking listener");
    let port = std_listener
        .local_addr()
        .expect("Failed to inspect bound address")
        .port();

    let uploads_dir = uploads::get_uploads_dir(Some(&data_dir));
    let (tx, rx) = std::sync::mpsc::sync_channel::<(
        Arc<state::room_store::RoomStore>,
        tokio::runtime::Handle,
    )>(1);

    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().expect("Failed to start Tokio runtime");
        let rt_handle = rt.handle().clone();
        rt.block_on(async move {
            let app_state = api::routes::AppState::create(
                data_dir,
                uploads_dir,
                Some(token),
                Vec::new(),
                None,
                os_user,
            )
            .await;

            let store = app_state.store.clone();
            let init_store = store.clone();
            tokio::spawn(async move {
                let _ = init_store.refresh_discovery().await;
            });

            let watcher_store = store.clone();
            let watcher_handle = rt_handle.clone();
            let watcher = discovery::live_watcher::start_live_discovery_watcher(
                move || {
                    let s = watcher_store.clone();
                    watcher_handle.spawn(async move {
                        let _ = s.refresh_discovery().await;
                    });
                },
                discovery::live_watcher::LiveWatcherConfig::default(),
            );
            store.set_live_watch_active(watcher.is_active()).await;

            let poll_store = store.clone();
            tokio::spawn(async move {
                let _keep_watcher_alive = watcher;
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(4));
                loop {
                    tokio::select! {
                        _ = poll_store.cancel_token.cancelled() => break,
                        _ = tick.tick() => {
                            let _ = poll_store.refresh_discovery().await;
                        }
                    }
                }
            });

            let _ = tx.send((store, rt_handle));

            let listener =
                tokio::net::TcpListener::from_std(std_listener).expect("Failed to wrap listener");
            let app = api::build_router(app_state);
            let _ = axum::serve(listener, app).await;
        });
    });

    let (store, rt_handle) = rx
        .recv()
        .expect("Failed to initialize embedded RoomStore runtime");
    (port, store, rt_handle)
}

fn resolve_writable_data_dir(app: &tauri::App) -> PathBuf {
    if let Ok(override_dir) = std::env::var("OFFICE_OF_AGENTS_DATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = resolve_writable_data_dir(app);
            let _ = std::fs::create_dir_all(&data_dir);
            let token = generate_random_token();
            let os_user = resolve_os_user();
            let (port, store, rt_handle) =
                start_embedded_server(data_dir.clone(), token.clone(), os_user.clone());
            let bootstrap = BootstrapConfig {
                url: format!("http://127.0.0.1:{}", port),
                token,
                is_desktop: true,
                os_user,
                data_dir: data_dir.to_string_lossy().to_string(),
            };
            app.manage(Arc::new(AppStateHolder {
                bootstrap,
                store,
                rt_handle,
            }));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_bootstrap_config, pick_folder]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("Failed to build Office of Agents desktop shell");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(holder) = app_handle.try_state::<Arc<AppStateHolder>>() {
                holder.rt_handle.block_on(holder.store.dispose());
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_distinct_nonempty_tokens() {
        let a = generate_random_token();
        let b = generate_random_token();
        assert_eq!(a.len(), 48);
        assert_ne!(a, b);
    }

    #[test]
    fn embedded_server_binds_ephemeral_port() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let (port, store, rt) = start_embedded_server(
            tmp.path().to_path_buf(),
            "test-token".to_string(),
            "Tester".to_string(),
        );
        assert!(port > 0);
        rt.block_on(store.dispose());
    }
}
