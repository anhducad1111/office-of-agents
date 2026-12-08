use crate::discovery::account_probe::{probe_gemini_account, resolve_agy_data_dir};
use crate::discovery::helpers::{
    default_quota_mode, home_dir, normalize_file_uri, parse_iso_timestamp_ms, read_file_tail,
    repo_name_from_path, safe_iso_ms, truncate,
};
use crate::discovery::trace_inspector::{classify_tool_action, unquote_arg};
use crate::models::{
    ActivityEntry, ActivityKind, AgentHierarchyMeta, AgentProvider, AgentSession, AgentSource,
    AgentStatus, AgentZone, ProviderDiscoveryHealth,
};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const MIN_VALID_EPOCH_MS: i64 = 1_577_836_800_000; // 2020-01-01T00:00:00Z

#[derive(Debug, Default)]
pub struct GeminiDiscoveryOutput {
    pub sessions: Vec<AgentSession>,
    pub health: ProviderDiscoveryHealth,
}

#[derive(Debug)]
struct AgySummaryRow {
    conversation_id: String,
    title: String,
    preview: String,
    step_count: u32,
    last_modified_time: String,
    workspace_uris: String,
    status: String,
    source: String,
    agent_name: String,
    parent_conversation_id: String,
    nesting_depth: u32,
    not_fully_idle: i64,
}

pub fn resolve_agy_transcript_path(raw_id: &str, override_data_dir: Option<&Path>) -> Option<PathBuf> {
    let candidates = [
        override_data_dir.map(PathBuf::from),
        resolve_agy_data_dir(),
        Some(home_dir().join(".gemini").join("antigravity")),
        Some(home_dir().join(".gemini").join("antigravity-cli")),
    ];

    for dir_opt in candidates.into_iter().flatten() {
        let primary = dir_opt
            .join("brain")
            .join(raw_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if primary.is_file() {
            return Some(primary);
        }
        let alt = dir_opt.join(raw_id).join("transcript.jsonl");
        if alt.is_file() {
            return Some(alt);
        }
    }
    None
}

fn map_agy_status(
    status: &str,
    not_fully_idle: i64,
    effective_age_ms: i64,
    transcript_age_ms: Option<i64>,
) -> AgentStatus {
    let upper = status.to_ascii_uppercase();
    if upper.contains("WAITING") {
        return AgentStatus::Waiting;
    }
    // Live transcript write within 90s catches tasks immediately even when SQLite lags behind
    let fresh_transcript_write = transcript_age_ms
        .map(|a| (0..90 * 1000).contains(&a))
        .unwrap_or(false);
    // Keep not_fully_idle active up to 2 hours (long subagent runs / "Waiting for subagent")
    if upper.contains("RUNNING")
        || fresh_transcript_write
        || (not_fully_idle == 1 && (0..120 * 60 * 1000).contains(&effective_age_ms))
    {
        return AgentStatus::Working;
    }
    if upper.contains("ERROR") || upper.contains("FAILED") {
        return AgentStatus::Error;
    }
    AgentStatus::Idle
}

fn transcript_mtime_ms(path: &Path) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dt: chrono::DateTime<Utc> = modified.into();
    Some(dt.timestamp_millis())
}

fn map_agy_source(source_field: &str) -> (AgentSource, String) {
    let lower = source_field.to_ascii_lowercase();
    if lower.contains("cli") || lower.contains("terminal") {
        return (AgentSource::Terminal, "Antigravity CLI".to_string());
    }
    if lower.contains("vscode") {
        return (AgentSource::Vscode, "VS Code Extension".to_string());
    }
    (AgentSource::AntigravityApp, "Antigravity IDE".to_string())
}

pub fn discover_gemini_sessions(override_data_dir: Option<&Path>) -> GeminiDiscoveryOutput {
    let data_dir = override_data_dir
        .map(PathBuf::from)
        .or_else(resolve_agy_data_dir)
        .unwrap_or_else(|| home_dir().join(".gemini").join("antigravity"));

    let account = probe_gemini_account();
    let can_dispatch = account.dispatch_ready;

    let db_candidates = [
        data_dir.join("conversation_summaries.db"),
        home_dir()
            .join(".gemini")
            .join("antigravity")
            .join("conversation_summaries.db"),
    ];
    let Some(db_path) = db_candidates.into_iter().find(|p| p.is_file()) else {
        return GeminiDiscoveryOutput {
            sessions: Vec::new(),
            health: ProviderDiscoveryHealth {
                ok: true,
                count: 0,
                detail: "0 Gemini / Antigravity sessions tracked".to_string(),
            },
        };
    };

    let conn = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(e) => {
            return GeminiDiscoveryOutput {
                sessions: Vec::new(),
                health: ProviderDiscoveryHealth {
                    ok: false,
                    count: 0,
                    detail: format!("Failed to open Antigravity DB: {}", e),
                },
            };
        }
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1500));

    let sql = "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, \
                      status, source, agent_name, parent_conversation_id, nesting_depth, not_fully_idle \
               FROM conversation_summaries \
               WHERE killed = 0 \
                 AND ( \
                   status LIKE '%RUNNING%' \
                   OR status LIKE '%WAITING%' \
                   OR not_fully_idle = 1 \
                   OR last_modified_time >= datetime('now', '-12 hours') \
                 ) \
               ORDER BY \
                 CASE WHEN status LIKE '%RUNNING%' OR status LIKE '%WAITING%' OR not_fully_idle = 1 THEN 0 ELSE 1 END ASC, \
                 last_modified_time DESC \
               LIMIT 100";

    let mut rows_vec: Vec<AgySummaryRow> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(iter) = stmt.query_map([], |row| {
            Ok(AgySummaryRow {
                conversation_id: row.get::<_, String>(0).unwrap_or_default(),
                title: row.get::<_, Option<String>>(1).ok().flatten().unwrap_or_default(),
                preview: row.get::<_, Option<String>>(2).ok().flatten().unwrap_or_default(),
                step_count: row.get::<_, i64>(3).unwrap_or(0).max(0) as u32,
                last_modified_time: row.get::<_, Option<String>>(4).ok().flatten().unwrap_or_default(),
                workspace_uris: row.get::<_, Option<String>>(5).ok().flatten().unwrap_or_default(),
                status: row.get::<_, Option<String>>(6).ok().flatten().unwrap_or_default(),
                source: row.get::<_, Option<String>>(7).ok().flatten().unwrap_or_default(),
                agent_name: row.get::<_, Option<String>>(8).ok().flatten().unwrap_or_default(),
                parent_conversation_id: row.get::<_, Option<String>>(9).ok().flatten().unwrap_or_default(),
                nesting_depth: row.get::<_, i64>(10).unwrap_or(0).max(0) as u32,
                not_fully_idle: row.get::<_, i64>(11).unwrap_or(0),
            })
        }) {
            rows_vec.extend(iter.flatten());
        }
    }

    let mut cwd_by_conv_id: HashMap<String, String> = HashMap::new();
    for row in &rows_vec {
        let parsed = extract_first_workspace(Some(&row.workspace_uris));
        if !parsed.is_empty() {
            cwd_by_conv_id.insert(row.conversation_id.clone(), parsed);
        }
    }

    let now_ms = Utc::now().timestamp_millis();
    let recent_cutoff_ms: i64 = 4 * 60 * 60 * 1000;
    let current_conv_env = std::env::var("ANTIGRAVITY_CONVERSATION_ID").ok();

    let mut sessions = Vec::new();
    let mut seen_ids = HashSet::new();

    for row in rows_vec {
        if row.conversation_id.is_empty() || !seen_ids.insert(row.conversation_id.clone()) {
            continue;
        }
        let Some(db_updated_ms) = parse_iso_timestamp_ms(Some(&row.last_modified_time)) else {
            continue;
        };
        if db_updated_ms < MIN_VALID_EPOCH_MS {
            continue;
        }

        // Antigravity SQLite last_modified_time can lag behind transcript.jsonl by up to ~1h.
        // Combine both timestamps so live transcript writes are always caught immediately.
        let transcript_path = resolve_agy_transcript_path(&row.conversation_id, Some(&data_dir));
        let tx_mtime_ms = transcript_path.as_deref().and_then(transcript_mtime_ms);
        let updated_ms = tx_mtime_ms
            .map(|tm| tm.max(db_updated_ms))
            .unwrap_or(db_updated_ms);
        let tx_age_ms = tx_mtime_ms.map(|tm| (now_ms - tm).max(0));
        let age_ms = (now_ms - updated_ms).max(0);
        let inactive_hours = (age_ms as f64) / 3_600_000.0;
        let status = map_agy_status(&row.status, row.not_fully_idle, age_ms, tx_age_ms);
        let is_recent = age_ms < recent_cutoff_ms;

        if !is_recent && status != AgentStatus::Working && status != AgentStatus::Waiting {
            continue;
        }
        if row.title.trim().is_empty()
            && row.preview.trim().is_empty()
            && status != AgentStatus::Working
        {
            continue;
        }

        let updated_at = safe_iso_ms(updated_ms);
        let parent_raw_id = row.parent_conversation_id.trim().to_string();
        let nesting_depth = if row.nesting_depth > 0 {
            row.nesting_depth
        } else if !parent_raw_id.is_empty() {
            1
        } else {
            0
        };
        let is_subagent = !parent_raw_id.is_empty() || nesting_depth > 0;
        let parent_agent_id = if !parent_raw_id.is_empty() {
            Some(format!("gemini:{}", parent_raw_id))
        } else {
            None
        };

        let mut cwd = extract_first_workspace(Some(&row.workspace_uris));
        if cwd.is_empty() && !parent_raw_id.is_empty() {
            if let Some(parent_cwd) = cwd_by_conv_id.get(&parent_raw_id) {
                cwd = parent_cwd.clone();
            }
        }
        let repo_name = repo_name_from_path(&cwd);
        let (source, source_label) = map_agy_source(&row.source);

        let parsed_tx = transcript_path
            .as_deref()
            .map(parse_agy_transcript_tail)
            .unwrap_or_default();

        let agent_type = row.agent_name.trim().to_string();
        let id_prefix = &row.conversation_id[..row.conversation_id.len().min(6)];
        let id_short4 = &row.conversation_id[..row.conversation_id.len().min(4)];
        let name = if !row.title.trim().is_empty() {
            row.title.trim().to_string()
        } else if is_subagent && !agent_type.is_empty() {
            format!("{} ({})", agent_type, id_short4)
        } else if !row.preview.trim().is_empty() {
            truncate(&row.preview, 36)
        } else if is_subagent {
            format!("subagent-{}", id_prefix)
        } else {
            format!("antigravity-{}", id_prefix)
        };

        let is_current_conv = current_conv_env
            .as_deref()
            .map(|c| c == row.conversation_id)
            .unwrap_or(false);
        let is_live = status == AgentStatus::Working
            || is_current_conv
            || age_ms < 2 * 60 * 60 * 1000;

        // Match Node roomStore.ts: only Working stays at Desk, Waiting -> Attention, Idle -> Rest Lounge
        let zone = if status == AgentStatus::Waiting {
            AgentZone::Attention
        } else if status == AgentStatus::Working {
            AgentZone::Desk
        } else {
            AgentZone::Rest
        };

        let role = if is_current_conv {
            "Lead Architect (This Session)".to_string()
        } else if is_subagent {
            if !agent_type.is_empty() {
                format!("Subagent ({})", agent_type)
            } else {
                "Antigravity Subagent".to_string()
            }
        } else {
            "Antigravity / Gemini Agent".to_string()
        };

        let current_task = parsed_tx
            .last_user
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if !row.title.trim().is_empty() {
                    truncate(&row.title, 180)
                } else if !row.preview.trim().is_empty() {
                    truncate(&row.preview, 180)
                } else {
                    format!("Active in {}", repo_name)
                }
            });

        let last_message = parsed_tx.last_assistant.or_else(|| {
            if !row.preview.trim().is_empty() {
                Some(truncate(&row.preview, 220))
            } else {
                None
            }
        });

        let duration_ms = parsed_tx
            .started_at
            .as_deref()
            .and_then(|s| parse_iso_timestamp_ms(Some(s)))
            .filter(|&start_ms| updated_ms >= start_ms)
            .map(|start_ms| (updated_ms - start_ms) as u64);

        let recent_activity = if !parsed_tx.recent.is_empty() {
            parsed_tx.recent
        } else if !row.preview.trim().is_empty() {
            vec![ActivityEntry {
                id: format!("preview-{}", row.conversation_id),
                timestamp: updated_at.clone(),
                kind: ActivityKind::Assistant,
                label: format!("Step {}", row.step_count),
                text: truncate(&row.preview, 260),
                tool_call_id: None,
                tool_input: None,
                tool_output: None,
                tool_status: None,
                file_ext: None,
            }]
        } else {
            Vec::new()
        };

        let agent_id = format!("gemini:{}", row.conversation_id);
        let resumable = can_dispatch && !is_subagent;

        sessions.push(AgentSession {
            id: agent_id.clone(),
            raw_id: row.conversation_id,
            provider: AgentProvider::Gemini,
            allow_edits: Some(true),
            auto_mode: Some(true),
            name: truncate(&name, 44),
            original_name: None,
            role,
            status,
            waiting_for: None,
            source,
            source_label,
            cwd,
            repo_name,
            model: parsed_tx
                .model
                .or_else(|| Some("Gemini / Antigravity".to_string())),
            pid: None,
            updated_at,
            started_at: parsed_tx.started_at,
            current_task,
            last_message,
            streaming_text: None,
            can_receive_messages: resumable,
            messaging_note: Some(if is_subagent {
                format!(
                    "Subagent of {} (read-only)",
                    &parent_raw_id[..parent_raw_id.len().min(8)]
                )
            } else if can_dispatch {
                "Dispatchable via `agy --conversation <id> -p`".to_string()
            } else {
                "Read-only monitoring (agy CLI not found)".to_string()
            }),
            inbound_policy: Some(if resumable {
                "cli".to_string()
            } else {
                "readOnly".to_string()
            }),
            is_live_process: is_live,
            is_managed: false,
            is_meeting_only: None,
            in_meeting: false,
            zone,
            handoff_target_id: None,
            handoff_label: None,
            inactive_hours,
            recent_activity,
            hierarchy: Some(AgentHierarchyMeta {
                tier: if is_subagent { 3 } else { 2 },
                senior_slot: None,
                assigned_senior_id: None,
                parent_agent_id: parent_agent_id.clone(),
                parent_raw_id: if parent_raw_id.is_empty() {
                    None
                } else {
                    Some(parent_raw_id.clone())
                },
                root_agent_id: Some(parent_agent_id.clone().unwrap_or_else(|| agent_id.clone())),
                root_senior_id: None,
                nesting_depth,
                subagent_type: if agent_type.is_empty() {
                    None
                } else {
                    Some(agent_type.clone())
                },
                subagent_ids: None,
                subagent_count: None,
                resumable,
                resume_kind: if resumable {
                    "agy-conversation".to_string()
                } else {
                    "none".to_string()
                },
            }),
            is_pinned_senior: None,
            is_historical: Some(false),
            is_subagent: Some(is_subagent),
            parent_agent_id,
            parent_raw_id: if parent_raw_id.is_empty() {
                None
            } else {
                Some(parent_raw_id)
            },
            nesting_depth: Some(nesting_depth),
            subagent_type: if agent_type.is_empty() {
                None
            } else {
                Some(agent_type)
            },
            squad_color: None,
            git_branch: None,
            step_count: Some(row.step_count),
            recalled_from_session_id: None,
            quota_mode: Some(default_quota_mode(false)),
            current_action: parsed_tx.current_action,
            tool_call_count: if parsed_tx.tool_call_count > 0 {
                Some(parsed_tx.tool_call_count)
            } else {
                None
            },
            total_tokens: if parsed_tx.total_tokens > 0 {
                Some(parsed_tx.total_tokens)
            } else {
                None
            },
            duration_ms,
        });
    }

    // Promote any parent conversation whose child subagent is actively working/waiting
    let active_parent_ids: HashSet<String> = sessions
        .iter()
        .filter(|s| s.status == AgentStatus::Working || s.status == AgentStatus::Waiting)
        .filter_map(|s| s.parent_agent_id.clone())
        .collect();
    for s in &mut sessions {
        if active_parent_ids.contains(&s.id) && s.status == AgentStatus::Idle {
            s.status = AgentStatus::Working;
            s.zone = AgentZone::Desk;
            s.is_live_process = true;
            if s.current_action.is_none() {
                s.current_action = Some("Waiting for subagent".to_string());
            }
        }
    }

    GeminiDiscoveryOutput {
        health: ProviderDiscoveryHealth {
            ok: true,
            count: sessions.len(),
            detail: format!("{} Gemini / Antigravity session(s) tracked", sessions.len()),
        },
        sessions,
    }
}

pub fn extract_first_workspace(raw_uris: Option<&str>) -> String {
    let Some(raw) = raw_uris.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
        let mut first_valid: Option<String> = None;
        for item in arr {
            if let Some(u) = item.as_str() {
                if let Some(norm) = normalize_file_uri(u) {
                    if Path::new(&norm).exists() {
                        return norm;
                    }
                    if first_valid.is_none() {
                        first_valid = Some(norm);
                    }
                }
            }
        }
        if let Some(v) = first_valid {
            return v;
        }
    }
    raw.split(',')
        .filter_map(normalize_file_uri)
        .next()
        .unwrap_or_default()
}

#[derive(Default)]
struct ParsedAgyTranscript {
    last_user: Option<String>,
    last_assistant: Option<String>,
    current_action: Option<String>,
    model: Option<String>,
    started_at: Option<String>,
    tool_call_count: u32,
    total_tokens: u64,
    recent: Vec<ActivityEntry>,
}

fn parse_agy_transcript_tail(path: &Path) -> ParsedAgyTranscript {
    let Some(tail) = read_file_tail(path, 160 * 1024) else {
        return ParsedAgyTranscript::default();
    };
    let mut out = ParsedAgyTranscript::default();

    for line in tail.lines() {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(m) = val.get("model").and_then(|v| v.as_str()) {
            let trimmed = m.trim();
            if !trimmed.is_empty() {
                out.model = Some(trimmed.to_string());
            }
        }
        if let Some(n) = val.get("input_tokens").and_then(|v| v.as_u64()) {
            out.total_tokens = out.total_tokens.saturating_add(n);
        }
        if let Some(n) = val.get("output_tokens").and_then(|v| v.as_u64()) {
            out.total_tokens = out.total_tokens.saturating_add(n);
        }
        if let Some(n) = val.get("cache_read_tokens").and_then(|v| v.as_u64()) {
            out.total_tokens = out.total_tokens.saturating_add(n);
        }

        let ts_raw = val
            .get("created_at")
            .or_else(|| val.get("timestamp"))
            .or_else(|| val.get("createdAt"))
            .and_then(|v| v.as_str());
        let ts = ts_raw
            .map(str::to_string)
            .unwrap_or_else(crate::discovery::helpers::now_iso);
        if out.started_at.is_none() && ts_raw.is_some() {
            out.started_at = Some(ts.clone());
        }

        let ev_type = val
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_uppercase();

        if ev_type == "PLANNER_RESPONSE" {
            if let Some(tool_calls) = val.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in tool_calls {
                    let name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                    let lower = name.to_ascii_lowercase();
                    let args = tc.get("args").unwrap_or(&Value::Null);
                    if lower == "update_focus" {
                        if let Some(focus) = args.get("focus").and_then(|v| v.as_str()) {
                            let cleaned = unquote_arg(focus);
                            if !cleaned.is_empty() {
                                out.current_action = Some(truncate(&cleaned, 120));
                            }
                        }
                        continue;
                    }
                    if lower == "update_steps" {
                        continue;
                    }
                    out.tool_call_count += 1;
                    let cls = classify_tool_action(name, args);
                    let action_line = format!("{} {}", cls.verb, cls.target).trim().to_string();
                    if !action_line.is_empty() {
                        out.current_action = Some(truncate(&action_line, 120));
                    }
                }
            }
        }

        let text = val
            .get("text")
            .or_else(|| val.get("content"))
            .or_else(|| val.get("summary"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if text.trim().is_empty() {
            continue;
        }
        if ev_type == "USER_INPUT" {
            if text.trim_start().starts_with("The following is a <SYSTEM_MESSAGE>")
                || text.trim_start().starts_with("<SYSTEM_MESSAGE>")
            {
                continue;
            }
            out.last_user = Some(truncate(text, 180));
            out.recent.push(ActivityEntry {
                id: format!("gu-{}", out.recent.len()),
                timestamp: ts,
                kind: ActivityKind::User,
                label: "Prompt".into(),
                text: truncate(text, 240),
                tool_call_id: None,
                tool_input: None,
                tool_output: None,
                tool_status: None,
                file_ext: None,
            });
        } else if ev_type == "PLANNER_RESPONSE" {
            out.last_assistant = Some(truncate(text, 220));
            out.recent.push(ActivityEntry {
                id: format!("ga-{}", out.recent.len()),
                timestamp: ts,
                kind: ActivityKind::Assistant,
                label: "Antigravity".into(),
                text: truncate(text, 240),
                tool_call_id: None,
                tool_input: None,
                tool_output: None,
                tool_status: None,
                file_ext: None,
            });
        }
    }

    if out.recent.len() > 14 {
        out.recent = out.recent[out.recent.len() - 14..].to_vec();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use tempfile::tempdir;

    #[test]
    fn discovers_only_active_non_killed_sqlite_rows_with_subagent_hierarchy() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                step_count INTEGER NOT NULL DEFAULT 0,
                last_modified_time DATETIME NOT NULL,
                workspace_uris TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT '',
                agent_name TEXT NOT NULL DEFAULT '',
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0,
                not_fully_idle NUMERIC NOT NULL DEFAULT 0,
                killed NUMERIC NOT NULL DEFAULT 0
            );",
        )
        .unwrap();

        let now = Utc::now();
        let recent_ts = now.format("%Y-%m-%d %H:%M:%S%.6f+00:00").to_string();
        let old_ts = (now - Duration::hours(10))
            .format("%Y-%m-%d %H:%M:%S%.6f+00:00")
            .to_string();

        // 1. Live active parent conversation -> MUST appear as Tier 2 Working on desk
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            rusqlite::params![
                "parent-1",
                "Active Project",
                "Working on feature",
                12,
                recent_ts,
                r#"["file:///c:/repos/app"]"#,
                "CASCADE_RUN_STATUS_RUNNING",
                "ide",
                "",
                "",
                0,
                1,
                0
            ],
        )
        .unwrap();

        // 2. Empty-title idle subagent -> MUST be skipped (matches Node geminiAdapter.ts)
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            rusqlite::params![
                "sub-empty",
                "",
                "",
                3,
                recent_ts,
                "",
                "CASCADE_RUN_STATUS_IDLE",
                "ide",
                "coder",
                "parent-1",
                1,
                0,
                0
            ],
        )
        .unwrap();

        // 3. Killed conversation -> MUST be skipped
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            rusqlite::params![
                "killed-1",
                "Old Killed",
                "done",
                5,
                recent_ts,
                "",
                "CASCADE_RUN_STATUS_IDLE",
                "ide",
                "",
                "",
                0,
                0,
                1
            ],
        )
        .unwrap();

        // 4. Stale >4h idle conversation -> MUST be skipped
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            rusqlite::params![
                "stale-1",
                "Old Conversation",
                "yesterday",
                8,
                old_ts,
                "",
                "CASCADE_RUN_STATUS_IDLE",
                "ide",
                "",
                "",
                0,
                0,
                0
            ],
        )
        .unwrap();

        // 5. Running subagent with agent_name -> MUST appear as Tier 3 linked to parent-1
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            rusqlite::params![
                "sub-live",
                "",
                "Coding task",
                4,
                recent_ts,
                "",
                "CASCADE_RUN_STATUS_RUNNING",
                "ide",
                "coder",
                "parent-1",
                1,
                1,
                0
            ],
        )
        .unwrap();

        let out = discover_gemini_sessions(Some(dir.path()));
        assert!(out.health.ok);
        assert_eq!(out.sessions.len(), 2, "Expected only parent-1 and sub-live");

        let parent = out.sessions.iter().find(|s| s.raw_id == "parent-1").unwrap();
        assert_eq!(parent.name, "Active Project");
        assert_eq!(parent.status, AgentStatus::Working);
        assert_eq!(parent.zone, AgentZone::Desk);
        assert_eq!(parent.hierarchy.as_ref().unwrap().tier, 2);

        let sub = out.sessions.iter().find(|s| s.raw_id == "sub-live").unwrap();
        assert_eq!(sub.is_subagent, Some(true));
        assert_eq!(sub.parent_agent_id.as_deref(), Some("gemini:parent-1"));
        assert_eq!(sub.hierarchy.as_ref().unwrap().tier, 3);
        assert_eq!(sub.repo_name, "app");
    }
}
