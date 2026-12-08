use crate::discovery::account_probe::resolve_agy_data_dir;
use crate::discovery::claude_adapter::resolve_claude_home;
use crate::discovery::codex_adapter::resolve_codex_home;
use notify::RecursiveMode;
use notify_debouncer_mini::new_debouncer;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub struct LiveSessionWatcher {
    active: Arc<AtomicBool>,
    _debouncer: Option<notify_debouncer_mini::Debouncer<notify::RecommendedWatcher>>,
}

impl LiveSessionWatcher {
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    pub fn stop(mut self) {
        self.active.store(false, Ordering::Relaxed);
        self._debouncer.take();
    }
}

pub struct LiveWatcherConfig {
    pub debounce_ms: u64,
    pub agy_data_dir: Option<PathBuf>,
    pub claude_home: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
}

impl Default for LiveWatcherConfig {
    fn default() -> Self {
        Self {
            debounce_ms: 500,
            agy_data_dir: None,
            claude_home: None,
            codex_home: None,
        }
    }
}

pub fn start_live_discovery_watcher<F>(
    on_change: F,
    cfg: LiveWatcherConfig,
) -> LiveSessionWatcher
where
    F: Fn() + Send + Sync + 'static,
{
    let active = Arc::new(AtomicBool::new(false));
    let active_cb = active.clone();
    let cb = Arc::new(on_change);

    let Ok(mut debouncer) = new_debouncer(
        Duration::from_millis(cfg.debounce_ms.max(40)),
        move |res: notify_debouncer_mini::DebounceEventResult| {
            if res.is_ok() && active_cb.load(Ordering::Relaxed) {
                cb();
            }
        },
    ) else {
        return LiveSessionWatcher {
            active,
            _debouncer: None,
        };
    };

    let agy_dir = cfg
        .agy_data_dir
        .or_else(resolve_agy_data_dir)
        .unwrap_or_default();
    let claude_dir = resolve_claude_home(cfg.claude_home.as_deref());
    let codex_dir = resolve_codex_home(cfg.codex_home.as_deref());

    let watch_targets = [
        (agy_dir.clone(), RecursiveMode::NonRecursive),
        (agy_dir.join("brain"), RecursiveMode::Recursive),
        (claude_dir.join("sessions"), RecursiveMode::Recursive),
        (claude_dir.join("projects"), RecursiveMode::Recursive),
        (codex_dir, RecursiveMode::Recursive),
    ];

    let mut watched_any = false;
    for (target, mode) in watch_targets {
        if target.exists() && debouncer.watcher().watch(&target, mode).is_ok() {
            watched_any = true;
        }
    }

    active.store(watched_any, Ordering::Relaxed);

    LiveSessionWatcher {
        active,
        _debouncer: Some(debouncer),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn live_watcher_triggers_debounced_callback_on_transcript_write() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let agy = tmp.path().join("agy");
        let logs = agy.join("brain").join("conv-1").join(".system_generated").join("logs");
        let claude = tmp.path().join("claude");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::create_dir_all(claude.join("sessions")).unwrap();
        std::fs::create_dir_all(claude.join("projects")).unwrap();

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_cb = hits.clone();
        let watcher = start_live_discovery_watcher(
            move || {
                hits_cb.fetch_add(1, Ordering::Relaxed);
            },
            LiveWatcherConfig {
                debounce_ms: 80,
                agy_data_dir: Some(agy),
                claude_home: Some(claude),
                codex_home: Some(tmp.path().join("codex-missing")),
            },
        );

        assert!(watcher.is_active());
        std::fs::write(logs.join("transcript.jsonl"), "{\"type\":\"USER_INPUT\"}\n").unwrap();
        for _ in 0..60 {
            if hits.load(Ordering::Relaxed) >= 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        assert!(hits.load(Ordering::Relaxed) >= 1);
        watcher.stop();
    }
}
