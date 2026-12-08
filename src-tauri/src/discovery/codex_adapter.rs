use crate::discovery::account_probe::probe_codex_account;
use crate::discovery::helpers::{
    default_quota_mode, home_dir, inactive_hours_since, now_iso, normalize_workspace_path,
    read_file_tail, repo_name_from_path, safe_iso_secs, truncate,
};
use crate::models::{
    AgentProvider, AgentSession, AgentSource, AgentStatus, AgentZone, ProviderDiscoveryHealth,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub fn resolve_codex_home(override_home: Option<&Path>) -> PathBuf {
    if let Some(p) = override_home {
        return p.to_path_buf();
    }
    if let Ok(env_dir) = std::env::var("CODEX_HOME") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir().join(".codex")
}

#[derive(Debug, Default)]
pub struct CodexDiscoveryOutput {
    pub sessions: Vec<AgentSession>,
    pub health: ProviderDiscoveryHealth,
}

pub fn discover_codex_sessions(override_home: Option<&Path>) -> CodexDiscoveryOutput {
    let codex_home = resolve_codex_home(override_home);
    let db_path = codex_home.join("state_5.sqlite");

    if !db_path.is_file() {
        return CodexDiscoveryOutput {
            sessions: Vec::new(),
            health: ProviderDiscoveryHealth {
                ok: true,
                count: 0,
                detail: "Codex state_5.sqlite not found".to_string(),
            },
        };
    }

    let account = probe_codex_account();
    let can_dispatch = account.dispatch_ready;

    let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return CodexDiscoveryOutput {
            sessions: Vec::new(),
            health: ProviderDiscoveryHealth {
                ok: false,
                count: 0,
                detail: "Failed to open Codex SQLite database".to_string(),
            },
        };
    };

    let sql = "SELECT id, title, cwd, rollout_path, updated_at, source, model_provider, git_branch \
               FROM threads ORDER BY updated_at DESC LIMIT 40";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return CodexDiscoveryOutput {
            sessions: Vec::new(),
            health: ProviderDiscoveryHealth {
                ok: false,
                count: 0,
                detail: "Codex threads table query failed".to_string(),
            },
        };
    };

    let mut sessions = Vec::new();
    let rows = stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let title: Option<String> = row.get(1).ok();
        let cwd: Option<String> = row.get(2).ok();
        let rollout_path: Option<String> = row.get(3).ok();
        let updated_epoch: i64 = row.get(4).unwrap_or(0);
        let source: Option<String> = row.get(5).ok();
        let model: Option<String> = row.get(6).ok();
        let git_branch: Option<String> = row.get(7).ok();
        Ok((id, title, cwd, rollout_path, updated_epoch, source, model, git_branch))
    });

    if let Ok(iter) = rows {
        for r in iter.flatten() {
            let (id, title, cwd_opt, rollout_opt, updated_epoch, source_raw, model, git_branch) = r;
            let updated_at = if updated_epoch > 10_000_000_000 {
                crate::discovery::helpers::safe_iso_ms(updated_epoch)
            } else if updated_epoch > 0 {
                safe_iso_secs(updated_epoch)
            } else {
                now_iso()
            };
            let inactive_hours = inactive_hours_since(&updated_at);
            if inactive_hours > 4.0 {
                continue;
            }
            let cwd = cwd_opt
                .as_deref()
                .map(normalize_workspace_path)
                .unwrap_or_default();
            let repo_name = repo_name_from_path(&cwd);

            let mut preview = None;
            if let Some(ref rp) = rollout_opt {
                if let Some(tail) = read_file_tail(Path::new(rp), 32 * 1024) {
                    for line in tail.lines().rev() {
                        if let Ok(v) = serde_json::from_str::<Value>(line) {
                            if let Some(msg) = v
                                .get("payload")
                                .and_then(|p| p.get("message"))
                                .and_then(|m| m.as_str())
                            {
                                if !msg.trim().is_empty() {
                                    preview = Some(truncate(msg, 200));
                                    break;
                                }
                            }
                        }
                    }
                }
            }

            let status = if inactive_hours < 0.05 {
                AgentStatus::Working
            } else if inactive_hours < 0.5 {
                AgentStatus::Idle
            } else {
                AgentStatus::Offline
            };

            let display_title = title
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("Codex {}", &id[..id.len().min(6)]));
            if status != AgentStatus::Working
                && display_title.starts_with("[From Claude Code session")
            {
                continue;
            }

            sessions.push(AgentSession {
                id: format!("codex:{}", id),
                raw_id: id,
                provider: AgentProvider::Codex,
                allow_edits: Some(true),
                auto_mode: None,
                name: truncate(&display_title, 40),
                original_name: None,
                role: "Codex Engineer".to_string(),
                status,
                waiting_for: None,
                source: if source_raw.as_deref() == Some("vscode") {
                    AgentSource::Vscode
                } else {
                    AgentSource::CodexApp
                },
                source_label: "Codex CLI".to_string(),
                cwd,
                repo_name,
                model,
                pid: None,
                updated_at,
                started_at: None,
                current_task: preview.clone().unwrap_or_else(|| display_title.clone()),
                last_message: preview,
                streaming_text: None,
                can_receive_messages: can_dispatch,
                messaging_note: if can_dispatch {
                    Some("Resumable via codex exec resume".to_string())
                } else {
                    None
                },
                inbound_policy: Some(if can_dispatch {
                    "queue".to_string()
                } else {
                    "readOnly".to_string()
                }),
                is_live_process: status == AgentStatus::Working,
                is_managed: false,
                is_meeting_only: None,
                in_meeting: false,
                zone: if status == AgentStatus::Working {
                    AgentZone::Desk
                } else {
                    AgentZone::Rest
                },
                handoff_target_id: None,
                handoff_label: None,
                inactive_hours,
                recent_activity: Vec::new(),
                hierarchy: None,
                is_pinned_senior: None,
                is_historical: Some(false),
                is_subagent: None,
                parent_agent_id: None,
                parent_raw_id: None,
                nesting_depth: Some(0),
                subagent_type: None,
                squad_color: None,
                git_branch,
                step_count: None,
                recalled_from_session_id: None,
                quota_mode: Some(default_quota_mode(can_dispatch)),
                current_action: None,
                tool_call_count: None,
                total_tokens: None,
                duration_ms: None,
            });
        }
    }

    CodexDiscoveryOutput {
        health: ProviderDiscoveryHealth {
            ok: true,
            count: sessions.len(),
            detail: format!("Discovered {} Codex session(s)", sessions.len()),
        },
        sessions,
    }
}
