pub mod account_probe;
pub mod claude_adapter;
pub mod codex_adapter;
pub mod gemini_adapter;
pub mod helpers;
pub mod history_recall;
pub mod live_watcher;
pub mod model_catalog;
pub mod trace_inspector;

use crate::discovery::claude_adapter::discover_claude_sessions;
use crate::discovery::codex_adapter::discover_codex_sessions;
use crate::discovery::gemini_adapter::discover_gemini_sessions;
use crate::discovery::helpers::now_iso;
use crate::models::{AgentSession, DiscoveryHealth};

pub struct DiscoveryAggregate {
    pub sessions: Vec<AgentSession>,
    pub health: DiscoveryHealth,
}

pub fn discover_all_sessions() -> DiscoveryAggregate {
    let claude = discover_claude_sessions(None);
    let codex = discover_codex_sessions(None);
    let gemini = discover_gemini_sessions(None);

    let mut sessions = Vec::new();
    sessions.extend(claude.sessions);
    sessions.extend(codex.sessions);
    sessions.extend(gemini.sessions);

    sessions.sort_by(|a, b| {
        b.is_live_process
            .cmp(&a.is_live_process)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });

    DiscoveryAggregate {
        sessions,
        health: DiscoveryHealth {
            claude: claude.health,
            codex: codex.health,
            gemini: gemini.health,
            last_scan_at: now_iso(),
        },
    }
}
