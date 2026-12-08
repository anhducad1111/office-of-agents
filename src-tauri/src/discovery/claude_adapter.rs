use crate::discovery::account_probe::probe_claude_account;
use crate::discovery::helpers::{
    build_command, default_quota_mode, file_mtime_iso, home_dir, inactive_hours_since, now_iso,
    normalize_workspace_path, read_file_tail, repo_name_from_path, resolve_executable_on_path,
    safe_iso_ms, truncate,
};
use crate::discovery::trace_inspector::classify_tool_action;
use crate::models::{
    ActivityEntry, ActivityKind, AgentHierarchyMeta, AgentProvider, AgentSession, AgentSource,
    AgentStatus, AgentZone, ProviderDiscoveryHealth,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub fn resolve_claude_home(override_home: Option<&Path>) -> PathBuf {
    if let Some(p) = override_home {
        return p.to_path_buf();
    }
    if let Ok(env_dir) = std::env::var("CLAUDE_CONFIG_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home_dir().join(".claude")
}

#[derive(Debug, Default)]
pub struct ClaudeDiscoveryOutput {
    pub sessions: Vec<AgentSession>,
    pub health: ProviderDiscoveryHealth,
}

pub fn discover_claude_sessions(override_home: Option<&Path>) -> ClaudeDiscoveryOutput {
    let claude_home = resolve_claude_home(override_home);
    let sessions_dir = claude_home.join("sessions");
    let projects_dir = claude_home.join("projects");

    if !claude_home.exists() {
        return ClaudeDiscoveryOutput {
            sessions: Vec::new(),
            health: ProviderDiscoveryHealth {
                ok: true,
                count: 0,
                detail: "Claude home directory not found".to_string(),
            },
        };
    }

    let account = probe_claude_account();
    let can_dispatch = account.dispatch_ready;

    struct LiveClaudeMeta {
        pid: Option<u32>,
        cwd: String,
        started_at: String,
        name: Option<String>,
        status: AgentStatus,
        waiting_for: Option<String>,
    }

    let mut live_by_sid: HashMap<String, LiveClaudeMeta> = HashMap::new();

    // Primary parity path: query `claude agents --json` so only genuinely live processes
    // and their exact status (`working` / `waiting` / `idle` / `error`) are tracked.
    let mut used_cli_agents = false;
    if override_home.is_none() {
        if let Some(bin) = resolve_executable_on_path("claude") {
            let mut cmd = build_command(&bin, &["agents".to_string(), "--json".to_string()]);
            cmd.env("CLAUDE_CONFIG_DIR", &claude_home);
            if let Ok(out) = cmd.output() {
                if out.status.success() {
                    let stdout_str = String::from_utf8_lossy(&out.stdout);
                    if let Ok(Value::Array(rows)) = serde_json::from_str::<Value>(stdout_str.trim())
                    {
                        used_cli_agents = true;
                        for row in rows {
                            let Some(sid) = row
                                .get("sessionId")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                            else {
                                continue;
                            };
                            let pid = row.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
                            let meta_val: Option<Value> = pid.and_then(|p| {
                                let mp = sessions_dir.join(format!("{}.json", p));
                                fs::read_to_string(mp)
                                    .ok()
                                    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                                    .filter(|m| {
                                        m.get("sessionId").and_then(|v| v.as_str())
                                            == Some(sid.as_str())
                                    })
                            });
                            let entrypoint = meta_val
                                .as_ref()
                                .and_then(|m| m.get("entrypoint").and_then(|v| v.as_str()))
                                .unwrap_or("")
                                .to_ascii_lowercase();
                            if entrypoint.contains("sdk") {
                                continue;
                            }
                            let cwd = row
                                .get("cwd")
                                .and_then(|v| v.as_str())
                                .or_else(|| {
                                    meta_val
                                        .as_ref()
                                        .and_then(|m| m.get("cwd").and_then(|v| v.as_str()))
                                })
                                .map(normalize_workspace_path)
                                .unwrap_or_default();
                            let started_at = row
                                .get("startedAt")
                                .and_then(|v| v.as_i64())
                                .map(safe_iso_ms)
                                .unwrap_or_else(now_iso);
                            let name = row
                                .get("name")
                                .and_then(|v| v.as_str())
                                .or_else(|| {
                                    meta_val
                                        .as_ref()
                                        .and_then(|m| m.get("name").and_then(|v| v.as_str()))
                                })
                                .map(str::to_string);
                            let raw_status = row
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_ascii_lowercase();
                            let status = match raw_status.as_str() {
                                "busy" | "running" | "working" => AgentStatus::Working,
                                "waiting" | "input_needed" => AgentStatus::Waiting,
                                "error" | "failed" => AgentStatus::Error,
                                _ => AgentStatus::Idle,
                            };
                            let waiting_for = row
                                .get("waitingFor")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                                .map(str::to_string);

                            live_by_sid.insert(
                                sid,
                                LiveClaudeMeta {
                                    pid,
                                    cwd,
                                    started_at,
                                    name,
                                    status,
                                    waiting_for,
                                },
                            );
                        }
                    }
                }
            }
        }
    }

    // Fallback when running isolated tests (override_home) or if claude binary is unavailable
    if !used_cli_agents {
        if let Ok(entries) = fs::read_dir(&sessions_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()) != Some("json") {
                    continue;
                }
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        let Some(sid) = val
                            .get("sessionId")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                        else {
                            continue;
                        };
                        let pid = val.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
                        let cwd = val
                            .get("cwd")
                            .and_then(|v| v.as_str())
                            .map(normalize_workspace_path)
                            .unwrap_or_default();
                        let started_at = val
                            .get("startedAt")
                            .and_then(|v| v.as_i64())
                            .map(safe_iso_ms)
                            .unwrap_or_else(|| file_mtime_iso(&p));
                        let name = val
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        live_by_sid.insert(
                            sid,
                            LiveClaudeMeta {
                                pid,
                                cwd,
                                started_at,
                                name,
                                status: AgentStatus::Idle,
                                waiting_for: None,
                            },
                        );
                    }
                }
            }
        }
    }

    let mut jsonl_by_sid: HashMap<String, PathBuf> = HashMap::new();
    if let Ok(proj_entries) = fs::read_dir(&projects_dir) {
        for proj in proj_entries.flatten() {
            let proj_path = proj.path();
            if !proj_path.is_dir() {
                continue;
            }
            if let Ok(files) = fs::read_dir(&proj_path) {
                for f in files.flatten() {
                    let fp = f.path();
                    if fp.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                        continue;
                    }
                    if let Some(stem) = fp.file_stem().and_then(|s| s.to_str()) {
                        jsonl_by_sid.insert(stem.to_string(), fp);
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    let mut seen = HashSet::new();

    // Live Claude sessions only (matching Node claudeAdapter.ts — historical JSONLs live in history_recall)
    let mut candidates: Vec<(String, bool, Option<PathBuf>)> = Vec::new();
    for sid in live_by_sid.keys() {
        seen.insert(sid.clone());
        candidates.push((sid.clone(), true, jsonl_by_sid.get(sid).cloned()));
    }
    if !used_cli_agents && override_home.is_some() {
        for (sid, jp) in &jsonl_by_sid {
            if !seen.insert(sid.clone()) {
                continue;
            }
            let mtime = file_mtime_iso(jp);
            if inactive_hours_since(&mtime) <= 4.0 {
                candidates.push((sid.clone(), false, Some(jp.clone())));
            }
        }
    }

    for (sid, is_live, jp_opt) in candidates {
        let mut parsed_cwd = String::new();
        let mut model: Option<String> = None;
        let mut title: Option<String> = None;
        let mut last_user: Option<String> = None;
        let mut last_assistant: Option<String> = None;
        let mut updated_at = jp_opt
            .as_deref()
            .map(file_mtime_iso)
            .unwrap_or_else(now_iso);
        let mut recent = Vec::new();
        let mut saw_tool_pending = false;
        let mut current_action: Option<String> = None;
        let mut tool_call_count: u32 = 0;
        let mut total_tokens: u64 = 0;

        if let Some(ref jp) = jp_opt {
            if let Some(tail) = read_file_tail(jp, 160 * 1024) {
                for line in tail.lines() {
                    let Ok(val) = serde_json::from_str::<Value>(line) else {
                        continue;
                    };
                    if let Some(ts) = val.get("timestamp").and_then(|v| v.as_str()) {
                        updated_at = ts.to_string();
                    }
                    if parsed_cwd.is_empty() {
                        if let Some(c) = val.get("cwd").and_then(|v| v.as_str()) {
                            parsed_cwd = normalize_workspace_path(c);
                        }
                    }
                    if let Some(t) = val
                        .get("customTitle")
                        .or_else(|| val.get("aiTitle"))
                        .and_then(|v| v.as_str())
                    {
                        title = Some(t.to_string());
                    }
                    let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if let Some(msg) = val.get("message") {
                        if let Some(m) = msg.get("model").and_then(|v| v.as_str()) {
                            model = Some(m.to_string());
                        }
                        if let Some(usage) = msg.get("usage") {
                            for k in ["input_tokens", "output_tokens", "cache_read_input_tokens"] {
                                if let Some(n) = usage.get(k).and_then(|v| v.as_u64()) {
                                    total_tokens = total_tokens.saturating_add(n);
                                }
                            }
                        }
                        if msg_type == "user" {
                            if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                                if !txt.is_empty() {
                                    last_user = Some(truncate(&txt, 200));
                                    recent.push(ActivityEntry {
                                        id: format!("u-{}", recent.len()),
                                        timestamp: updated_at.clone(),
                                        kind: ActivityKind::User,
                                        label: "Prompt".into(),
                                        text: truncate(&txt, 240),
                                        tool_call_id: None,
                                        tool_input: None,
                                        tool_output: None,
                                        tool_status: None,
                                        file_ext: None,
                                    });
                                }
                            }
                            saw_tool_pending = false;
                        } else if msg_type == "assistant" {
                            if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                                saw_tool_pending = arr
                                    .iter()
                                    .any(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_use"));
                                for b in arr {
                                    if b.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                                        tool_call_count += 1;
                                        let tname = b.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                                        let tinput = b.get("input").unwrap_or(&Value::Null);
                                        let cls = classify_tool_action(tname, tinput);
                                        let line_txt = format!("{} {}", cls.verb, cls.target).trim().to_string();
                                        if !line_txt.is_empty() {
                                            current_action = Some(truncate(&line_txt, 120));
                                        }
                                    }
                                }
                            }
                            if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                                if !txt.is_empty() {
                                    last_assistant = Some(truncate(&txt, 220));
                                    recent.push(ActivityEntry {
                                        id: format!("a-{}", recent.len()),
                                        timestamp: updated_at.clone(),
                                        kind: ActivityKind::Assistant,
                                        label: "Claude".into(),
                                        text: truncate(&txt, 240),
                                        tool_call_id: None,
                                        tool_input: None,
                                        tool_output: None,
                                        tool_status: None,
                                        file_ext: None,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        let live_meta = live_by_sid.get(&sid);
        let cwd = live_meta
            .map(|m| m.cwd.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or(parsed_cwd);
        let cwd_lower = cwd.to_lowercase();
        if cwd_lower.contains("/.claude-mem/")
            || cwd_lower.contains("\\.claude-mem\\")
            || cwd_lower.contains("observer-sessions")
        {
            continue;
        }
        let pid = live_meta.and_then(|m| m.pid);
        let started_at = live_meta
            .map(|m| m.started_at.clone())
            .or_else(|| Some(updated_at.clone()));
        let live_name = live_meta.and_then(|m| m.name.clone());
        let repo_name = repo_name_from_path(&cwd);

        let inactive_hours = inactive_hours_since(&updated_at);
        let status = if let Some(lm) = live_meta {
            if used_cli_agents {
                lm.status
            } else if saw_tool_pending {
                AgentStatus::Working
            } else {
                AgentStatus::Idle
            }
        } else if inactive_hours < 0.25 {
            AgentStatus::Idle
        } else {
            AgentStatus::Offline
        };
        let waiting_for = live_meta.and_then(|m| m.waiting_for.clone());

        let display_name = live_name
            .or(title)
            .unwrap_or_else(|| format!("Claude {}", &sid[..sid.len().min(6)]));
        let current_task = last_user
            .clone()
            .or_else(|| last_assistant.clone())
            .unwrap_or_else(|| "Claude Code session".to_string());

        let tail_activity = if recent.len() > 8 {
            recent[recent.len() - 8..].to_vec()
        } else {
            recent
        };

        out.push(AgentSession {
            id: format!("claude:{}", sid),
            raw_id: sid.clone(),
            provider: AgentProvider::Claude,
            allow_edits: Some(true),
            auto_mode: None,
            name: display_name,
            original_name: None,
            role: "Claude Code Agent".to_string(),
            status,
            waiting_for,
            source: if pid.is_some() {
                AgentSource::Terminal
            } else {
                AgentSource::ClaudeApp
            },
            source_label: if is_live {
                "Claude CLI (live)".to_string()
            } else {
                "Claude session".to_string()
            },
            cwd: cwd.clone(),
            repo_name: repo_name.clone(),
            model: model.clone(),
            pid,
            updated_at,
            started_at,
            current_task,
            last_message: last_assistant,
            streaming_text: None,
            can_receive_messages: can_dispatch,
            messaging_note: if can_dispatch {
                Some("Resumable via claude --resume".to_string())
            } else {
                None
            },
            inbound_policy: Some(if can_dispatch {
                "crossSessionInbound".to_string()
            } else {
                "readOnly".to_string()
            }),
            is_live_process: is_live,
            is_managed: false,
            is_meeting_only: None,
            in_meeting: false,
            zone: if status == AgentStatus::Waiting {
                AgentZone::Attention
            } else if status == AgentStatus::Working {
                AgentZone::Desk
            } else {
                AgentZone::Rest
            },
            handoff_target_id: None,
            handoff_label: None,
            inactive_hours,
            recent_activity: tail_activity,
            hierarchy: Some(AgentHierarchyMeta {
                tier: 2,
                senior_slot: None,
                assigned_senior_id: None,
                parent_agent_id: None,
                parent_raw_id: None,
                root_agent_id: Some(format!("claude:{}", sid)),
                root_senior_id: None,
                nesting_depth: 0,
                subagent_type: None,
                subagent_ids: None,
                subagent_count: None,
                resumable: true,
                resume_kind: "claude-resume".to_string(),
            }),
            is_pinned_senior: None,
            is_historical: Some(false),
            is_subagent: None,
            parent_agent_id: None,
            parent_raw_id: None,
            nesting_depth: Some(0),
            subagent_type: None,
            squad_color: None,
            git_branch: None,
            step_count: None,
            recalled_from_session_id: None,
            quota_mode: Some(default_quota_mode(can_dispatch)),
            current_action,
            tool_call_count: if tool_call_count > 0 {
                Some(tool_call_count)
            } else {
                None
            },
            total_tokens: if total_tokens > 0 {
                Some(total_tokens)
            } else {
                None
            },
            duration_ms: None,
        });

        // Discover subagents under <project>/<sid>/subagents/
        if let Some(ref jp) = jp_opt {
            if let Some(parent_dir) = jp.parent() {
                let sub_dir = parent_dir.join(&sid).join("subagents");
                if sub_dir.is_dir() {
                    collect_claude_subagents(
                        &sub_dir,
                        &sid,
                        &cwd,
                        &repo_name,
                        can_dispatch,
                        &mut out,
                    );
                }
            }
        }
    }

    ClaudeDiscoveryOutput {
        health: ProviderDiscoveryHealth {
            ok: true,
            count: out.len(),
            detail: format!("Discovered {} Claude session(s)", out.len()),
        },
        sessions: out,
    }
}

fn collect_claude_subagents(
    sub_dir: &Path,
    parent_sid: &str,
    parent_cwd: &str,
    parent_repo: &str,
    can_dispatch: bool,
    out: &mut Vec<AgentSession>,
) {
    let Ok(entries) = fs::read_dir(sub_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        let Some(fname) = p.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(sub_id) = fname.strip_prefix("agent-") else {
            continue;
        };
        let updated_at = file_mtime_iso(&p);
        if inactive_hours_since(&updated_at) > 4.0 {
            continue;
        }

        let meta_path = sub_dir.join(format!("agent-{}.meta.json", sub_id));
        let meta: Option<Value> = fs::read_to_string(&meta_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok());
        let description = meta
            .as_ref()
            .and_then(|m| m.get("description").and_then(|v| v.as_str()))
            .unwrap_or("Claude subagent")
            .to_string();
        let subagent_type = meta
            .as_ref()
            .and_then(|m| m.get("agentType").and_then(|v| v.as_str()))
            .map(str::to_string);
        let finished = meta
            .as_ref()
            .and_then(|m| m.get("finished").and_then(|v| v.as_bool()))
            .unwrap_or(false);

        let inactive_hours = inactive_hours_since(&updated_at);
        let status = if !finished && inactive_hours < 0.08 {
            AgentStatus::Working
        } else {
            AgentStatus::Idle
        };

        out.push(AgentSession {
            id: format!("claude-sub:{}", sub_id),
            raw_id: format!("{}:{}", parent_sid, sub_id),
            provider: AgentProvider::Claude,
            allow_edits: Some(true),
            auto_mode: None,
            name: truncate(&description, 32),
            original_name: None,
            role: subagent_type
                .clone()
                .unwrap_or_else(|| "Subagent".to_string()),
            status,
            waiting_for: None,
            source: AgentSource::ClaudeApp,
            source_label: "Claude Subagent".to_string(),
            cwd: parent_cwd.to_string(),
            repo_name: parent_repo.to_string(),
            model: meta
                .as_ref()
                .and_then(|m| m.get("pickedEffortModel").and_then(|v| v.as_str()))
                .map(str::to_string),
            pid: None,
            updated_at: updated_at.clone(),
            started_at: None,
            current_task: description,
            last_message: None,
            streaming_text: None,
            can_receive_messages: false,
            messaging_note: Some("Read-only Claude subagent trace".to_string()),
            inbound_policy: Some("readOnly".to_string()),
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
            hierarchy: Some(AgentHierarchyMeta {
                tier: 3,
                senior_slot: None,
                assigned_senior_id: None,
                parent_agent_id: Some(format!("claude:{}", parent_sid)),
                parent_raw_id: Some(parent_sid.to_string()),
                root_agent_id: Some(format!("claude:{}", parent_sid)),
                root_senior_id: None,
                nesting_depth: 1,
                subagent_type: subagent_type.clone(),
                subagent_ids: None,
                subagent_count: None,
                resumable: false,
                resume_kind: "none".to_string(),
            }),
            is_pinned_senior: None,
            is_historical: Some(false),
            is_subagent: Some(true),
            parent_agent_id: Some(format!("claude:{}", parent_sid)),
            parent_raw_id: Some(parent_sid.to_string()),
            nesting_depth: Some(1),
            subagent_type,
            squad_color: None,
            git_branch: None,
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

pub fn extract_text_from_claude_content(content: Option<&Value>) -> Option<String> {
    let val = content?;
    if let Some(s) = val.as_str() {
        return Some(s.trim().to_string());
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                    let tr = t.trim();
                    if !tr.is_empty() {
                        parts.push(tr.to_string());
                    }
                }
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    None
}
