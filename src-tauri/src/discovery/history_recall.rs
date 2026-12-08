use crate::discovery::account_probe::resolve_agy_data_dir;
use crate::discovery::claude_adapter::{extract_text_from_claude_content, resolve_claude_home};
use crate::discovery::codex_adapter::resolve_codex_home;
use crate::discovery::gemini_adapter::{extract_first_workspace, resolve_agy_transcript_path};
use crate::discovery::helpers::{
    file_mtime_iso, now_iso, normalize_workspace_path, read_file_head, read_file_tail,
    repo_name_from_path, safe_iso_ms, safe_iso_secs, truncate, truncate_markdown,
    workspace_path_key,
};
use crate::models::{
    AgentProvider, HistoricalContextDigest, HistoricalConversationSummary,
    HistoricalSubagentSummary, HistoryQueryParams, HistoryQueryResult, HistoryQuerySources,
    HistorySourceStatus,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

pub fn sanitize_fts_query(raw: &str) -> String {
    let tokens: Vec<String> = raw
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\"{}\"*", s))
        .collect();
    tokens.join(" AND ")
}

pub fn summarize_claude_jsonl_bounded(
    jsonl_path: &Path,
    session_id: &str,
) -> Option<HistoricalConversationSummary> {
    if !jsonl_path.is_file() {
        return None;
    }

    let head = read_file_head(jsonl_path, 32 * 1024).unwrap_or_default();
    let tail = read_file_tail(jsonl_path, 64 * 1024).unwrap_or_default();

    let mut title: Option<String> = None;
    let mut cwd = String::new();
    let mut model: Option<String> = None;
    let mut preview = String::new();
    let mut updated_at = file_mtime_iso(jsonl_path);
    let mut last_user_at: Option<String> = None;
    let mut last_prompt: Option<String> = None;
    let mut first_user: Option<String> = None;
    let mut last_assistant: Option<String> = None;

    for line in head.lines().chain(tail.lines()) {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(ts) = val.get("timestamp").and_then(|v| v.as_str()) {
            updated_at = ts.to_string();
        }
        if cwd.is_empty() {
            if let Some(c) = val.get("cwd").and_then(|v| v.as_str()) {
                cwd = normalize_workspace_path(c);
            }
        }
        if let Some(t) = val
            .get("customTitle")
            .or_else(|| val.get("aiTitle"))
            .and_then(|v| v.as_str())
        {
            title = Some(t.to_string());
        }
        if let Some(lp) = val.get("lastPrompt").and_then(|v| v.as_str()) {
            if !lp.trim().is_empty() {
                last_prompt = Some(lp.trim().to_string());
            }
        }
        let kind = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(msg) = val.get("message") {
            if let Some(m) = msg.get("model").and_then(|v| v.as_str()) {
                model = Some(m.to_string());
            }
            if kind == "user" {
                if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                    if !txt.is_empty() {
                        if first_user.is_none() {
                            first_user = Some(txt.clone());
                        }
                        if let Some(ts) = val.get("timestamp").and_then(|v| v.as_str()) {
                            last_user_at = Some(ts.to_string());
                        }
                    }
                }
            } else if kind == "assistant" {
                if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                    if !txt.is_empty() {
                        last_assistant = Some(txt);
                    }
                }
            }
        }
    }

    if preview.is_empty() {
        preview = last_prompt
            .clone()
            .or_else(|| last_assistant.clone())
            .or_else(|| first_user.clone())
            .unwrap_or_default();
    }

    let resolved_title = title
        .or_else(|| first_user.as_deref().map(|s| truncate(s, 72)))
        .unwrap_or_else(|| format!("Claude {}", &session_id[..session_id.len().min(8)]));

    let subagents_dir = jsonl_path
        .parent()
        .map(|p| p.join(session_id).join("subagents"));
    let subagent_count = subagents_dir
        .filter(|d| d.is_dir())
        .and_then(|d| fs::read_dir(d).ok())
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("jsonl"))
                .count() as u32
        })
        .unwrap_or(0);

    let repo_name = repo_name_from_path(&cwd);

    Some(HistoricalConversationSummary {
        id: format!("claude:{}", session_id),
        raw_id: session_id.to_string(),
        provider: AgentProvider::Claude,
        title: resolved_title,
        preview: truncate(&preview, 220),
        agent_name: None,
        cwd,
        repo_name,
        project_id: None,
        status: Some("historical".to_string()),
        source: Some("claude-app".to_string()),
        updated_at,
        last_user_input_at: last_user_at,
        step_count: None,
        nesting_depth: 0,
        parent_raw_id: None,
        subagent_count,
        match_snippet: None,
        model,
        killed: None,
        resumable: true,
        quota_mode: "local-read-only".to_string(),
    })
}

pub fn query_gemini_history(
    params_in: &HistoryQueryParams,
    override_data_dir: Option<&Path>,
) -> (Vec<HistoricalConversationSummary>, HistorySourceStatus) {
    let data_dir = override_data_dir
        .map(PathBuf::from)
        .or_else(resolve_agy_data_dir)
        .unwrap_or_default();
    let db_path = data_dir.join("conversation_summaries.db");
    if !db_path.is_file() {
        return (
            Vec::new(),
            HistorySourceStatus {
                available: false,
                total: 0,
                detail: Some("conversation_summaries.db not found".to_string()),
            },
        );
    }

    let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return (
            Vec::new(),
            HistorySourceStatus {
                available: false,
                total: 0,
                detail: Some("Failed to open Antigravity SQLite DB".to_string()),
            },
        );
    };

    let q_raw = params_in.q.as_deref().unwrap_or("").trim();
    let fts_q = sanitize_fts_query(q_raw);
    let mut items = Vec::new();

    if !fts_q.is_empty() {
        let fts_sql = "SELECT cs.conversation_id, cs.title, cs.last_modified_at, cs.workspace_uris, cs.step_count \
                       FROM conversation_summaries cs \
                       JOIN conversation_summaries_fts fts ON cs.conversation_id = fts.conversation_id \
                       WHERE conversation_summaries_fts MATCH ?1 \
                       ORDER BY cs.last_modified_at DESC LIMIT 100";
        if let Ok(mut stmt) = conn.prepare(fts_sql) {
            if let Ok(rows) = stmt.query_map(params![fts_q], map_gemini_summary_row) {
                items.extend(rows.flatten());
            }
        }
    }

    if items.is_empty() {
        let like_pattern = format!("%{}%", q_raw.to_lowercase());
        let fallback_sql = if q_raw.is_empty() {
            "SELECT conversation_id, title, last_modified_at, workspace_uris, step_count \
             FROM conversation_summaries ORDER BY last_modified_at DESC LIMIT 100"
        } else {
            "SELECT conversation_id, title, last_modified_at, workspace_uris, step_count \
             FROM conversation_summaries \
             WHERE lower(coalesce(title, '')) LIKE ?1 OR lower(coalesce(workspace_uris, '')) LIKE ?1 \
             ORDER BY last_modified_at DESC LIMIT 100"
        };
        if let Ok(mut stmt) = conn.prepare(fallback_sql) {
            let mapped = if q_raw.is_empty() {
                stmt.query_map([], map_gemini_summary_row)
            } else {
                stmt.query_map(params![like_pattern], map_gemini_summary_row)
            };
            if let Ok(rows) = mapped {
                items.extend(rows.flatten());
            }
        }
    }

    let total = items.len();
    (
        items,
        HistorySourceStatus {
            available: true,
            total,
            detail: None,
        },
    )
}

fn map_gemini_summary_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<HistoricalConversationSummary> {
    let raw_id: String = row.get(0)?;
    let title_opt: Option<String> = row.get(1).ok();
    let last_mod: i64 = row.get(2).unwrap_or(0);
    let uris_opt: Option<String> = row.get(3).ok();
    let step_count: Option<u32> = row.get(4).ok();

    let cwd = extract_first_workspace(uris_opt.as_deref());
    let repo_name = repo_name_from_path(&cwd);
    let updated_at = if last_mod > 0 {
        safe_iso_ms(last_mod)
    } else {
        now_iso()
    };
    let title = title_opt
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("AGY {}", &raw_id[..raw_id.len().min(8)]));

    Ok(HistoricalConversationSummary {
        id: format!("gemini:{}", raw_id),
        raw_id,
        provider: AgentProvider::Gemini,
        title: title.clone(),
        preview: title,
        agent_name: None,
        cwd,
        repo_name,
        project_id: None,
        status: Some("historical".to_string()),
        source: Some("antigravity-app".to_string()),
        updated_at,
        last_user_input_at: None,
        step_count,
        nesting_depth: 0,
        parent_raw_id: None,
        subagent_count: 0,
        match_snippet: None,
        model: None,
        killed: None,
        resumable: true,
        quota_mode: "local-read-only".to_string(),
    })
}

pub fn query_claude_history(
    params_in: &HistoryQueryParams,
    override_claude_home: Option<&Path>,
) -> (Vec<HistoricalConversationSummary>, HistorySourceStatus) {
    let projects_dir = resolve_claude_home(override_claude_home).join("projects");
    if !projects_dir.is_dir() {
        return (
            Vec::new(),
            HistorySourceStatus {
                available: false,
                total: 0,
                detail: Some("Claude projects directory not found".to_string()),
            },
        );
    }

    let q_lower = params_in.q.as_deref().unwrap_or("").trim().to_lowercase();
    let mut items = Vec::new();
    if let Ok(proj_dirs) = fs::read_dir(&projects_dir) {
        for pdir in proj_dirs.flatten() {
            if !pdir.path().is_dir() {
                continue;
            }
            if let Ok(files) = fs::read_dir(pdir.path()) {
                for f in files.flatten() {
                    let fp = f.path();
                    if fp.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                        continue;
                    }
                    let Some(sid) = fp.file_stem().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if let Some(summary) = summarize_claude_jsonl_bounded(&fp, sid) {
                        if !q_lower.is_empty() {
                            let hay = format!(
                                "{} {} {} {}",
                                summary.title, summary.preview, summary.cwd, summary.raw_id
                            )
                            .to_lowercase();
                            if !hay.contains(&q_lower) {
                                continue;
                            }
                        }
                        items.push(summary);
                    }
                }
            }
        }
    }

    let total = items.len();
    (
        items,
        HistorySourceStatus {
            available: true,
            total,
            detail: None,
        },
    )
}

pub fn query_codex_history(
    params_in: &HistoryQueryParams,
    override_codex_home: Option<&Path>,
) -> (Vec<HistoricalConversationSummary>, HistorySourceStatus) {
    let db_path = resolve_codex_home(override_codex_home).join("state_5.sqlite");
    if !db_path.is_file() {
        return (
            Vec::new(),
            HistorySourceStatus {
                available: false,
                total: 0,
                detail: Some("Codex state_5.sqlite not found".to_string()),
            },
        );
    }

    let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return (
            Vec::new(),
            HistorySourceStatus {
                available: false,
                total: 0,
                detail: Some("Failed to open Codex SQLite database".to_string()),
            },
        );
    };

    let q_lower = params_in.q.as_deref().unwrap_or("").trim().to_lowercase();
    let sql = "SELECT id, title, cwd, updated_at, model_provider \
               FROM threads ORDER BY updated_at DESC LIMIT 100";
    let mut items = Vec::new();
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([], |row| {
            let id: String = row.get(0)?;
            let title: Option<String> = row.get(1).ok();
            let cwd: Option<String> = row.get(2).ok();
            let updated_epoch: i64 = row.get(3).unwrap_or(0);
            let model: Option<String> = row.get(4).ok();
            Ok((id, title, cwd, updated_epoch, model))
        }) {
            for (id, title_opt, cwd_opt, updated_epoch, model) in rows.flatten() {
                let cwd = cwd_opt
                    .as_deref()
                    .map(normalize_workspace_path)
                    .unwrap_or_default();
                let repo_name = repo_name_from_path(&cwd);
                let title = title_opt
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("Codex {}", &id[..id.len().min(8)]));
                if !q_lower.is_empty()
                    && !title.to_lowercase().contains(&q_lower)
                    && !cwd.to_lowercase().contains(&q_lower)
                {
                    continue;
                }
                let updated_at = if updated_epoch > 10_000_000_000 {
                    safe_iso_ms(updated_epoch)
                } else if updated_epoch > 0 {
                    safe_iso_secs(updated_epoch)
                } else {
                    now_iso()
                };
                items.push(HistoricalConversationSummary {
                    id: format!("codex:{}", id),
                    raw_id: id,
                    provider: AgentProvider::Codex,
                    title: title.clone(),
                    preview: title,
                    agent_name: None,
                    cwd,
                    repo_name,
                    project_id: None,
                    status: Some("historical".to_string()),
                    source: Some("codex-app".to_string()),
                    updated_at,
                    last_user_input_at: None,
                    step_count: None,
                    nesting_depth: 0,
                    parent_raw_id: None,
                    subagent_count: 0,
                    match_snippet: None,
                    model,
                    killed: None,
                    resumable: true,
                    quota_mode: "local-read-only".to_string(),
                });
            }
        }
    }

    let total = items.len();
    (
        items,
        HistorySourceStatus {
            available: true,
            total,
            detail: None,
        },
    )
}

pub fn search_historical_conversations(params_in: &HistoryQueryParams) -> HistoryQueryResult {
    let provider_filter = params_in
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
        .and_then(AgentProvider::from_str_lossy);

    let (mut gemini_items, gemini_status) =
        if provider_filter.is_none() || provider_filter == Some(AgentProvider::Gemini) {
            query_gemini_history(params_in, None)
        } else {
            (
                Vec::new(),
                HistorySourceStatus {
                    available: true,
                    total: 0,
                    detail: None,
                },
            )
        };

    let (mut claude_items, claude_status) =
        if provider_filter.is_none() || provider_filter == Some(AgentProvider::Claude) {
            query_claude_history(params_in, None)
        } else {
            (
                Vec::new(),
                HistorySourceStatus {
                    available: true,
                    total: 0,
                    detail: None,
                },
            )
        };

    let (mut codex_items, codex_status) =
        if provider_filter.is_none() || provider_filter == Some(AgentProvider::Codex) {
            query_codex_history(params_in, None)
        } else {
            (
                Vec::new(),
                HistorySourceStatus {
                    available: true,
                    total: 0,
                    detail: None,
                },
            )
        };

    let mut combined = Vec::new();
    combined.append(&mut gemini_items);
    combined.append(&mut claude_items);
    combined.append(&mut codex_items);

    if let Some(cwd_filter) = params_in.cwd.as_deref().filter(|s| !s.trim().is_empty()) {
        let key = workspace_path_key(cwd_filter);
        combined.retain(|item| workspace_path_key(&item.cwd) == key);
    }

    combined.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    let total = combined.len();
    let offset = params_in.offset.unwrap_or(0) as usize;
    let limit = params_in.limit.unwrap_or(40).clamp(1, 200) as usize;
    let paged: Vec<HistoricalConversationSummary> =
        combined.into_iter().skip(offset).take(limit).collect();
    let has_more = offset + paged.len() < total;

    HistoryQueryResult {
        items: paged,
        total,
        has_more,
        sources: HistoryQuerySources {
            gemini: gemini_status,
            claude: claude_status,
            codex: codex_status,
        },
    }
}

pub fn summarize_historical_conversation(
    provider: AgentProvider,
    raw_id: &str,
) -> Option<HistoricalContextDigest> {
    match provider {
        AgentProvider::Gemini => summarize_gemini_digest(raw_id, None),
        AgentProvider::Claude => summarize_claude_digest(raw_id, None),
        AgentProvider::Codex => summarize_codex_digest(raw_id, None),
    }
}

fn summarize_gemini_digest(
    raw_id: &str,
    override_data_dir: Option<&Path>,
) -> Option<HistoricalContextDigest> {
    let tp = resolve_agy_transcript_path(raw_id, override_data_dir)?;
    let content = fs::read_to_string(&tp).ok()?;
    let mut user_prompts = Vec::new();
    let mut assistant_outputs = Vec::new();
    let mut tools = HashSet::new();
    let mut updated_at = file_mtime_iso(&tp);

    for line in content.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(ts) = v.get("created_at").and_then(|x| x.as_str()) {
            updated_at = ts.to_string();
        }
        let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        let txt = v.get("content").and_then(|x| x.as_str()).unwrap_or("").trim();
        if kind == "USER_INPUT" && !txt.is_empty() {
            let clean = txt
                .replace("<USER_REQUEST>", "")
                .replace("</USER_REQUEST>", "")
                .trim()
                .to_string();
            user_prompts.push(truncate(&clean, 300));
        } else if kind == "PLANNER_RESPONSE" {
            if !txt.is_empty() {
                assistant_outputs.push(truncate(txt, 400));
            }
            if let Some(arr) = v.get("tool_calls").and_then(|x| x.as_array()) {
                for tc in arr {
                    if let Some(n) = tc.get("name").and_then(|x| x.as_str()) {
                        tools.insert(n.to_string());
                    }
                }
            }
        }
    }

    let title = user_prompts
        .first()
        .cloned()
        .unwrap_or_else(|| format!("AGY {}", &raw_id[..raw_id.len().min(8)]));
    let touched_files_or_tools: Vec<String> = tools.into_iter().take(20).collect();
    let digest_markdown = format!(
        "## Historical Context ({})\n- Prompts captured: {}\n- Replies captured: {}\n- Recent assistant summary: {}",
        title,
        user_prompts.len(),
        assistant_outputs.len(),
        truncate_markdown(assistant_outputs.last().map(String::as_str).unwrap_or("(none)"), 600)
    );

    Some(HistoricalContextDigest {
        id: format!("gemini:{}", raw_id),
        raw_id: raw_id.to_string(),
        provider: AgentProvider::Gemini,
        title,
        cwd: String::new(),
        updated_at,
        user_prompts: user_prompts.into_iter().take(6).collect(),
        assistant_outputs: assistant_outputs.into_iter().rev().take(4).collect(),
        touched_files_or_tools,
        subagents: Vec::new(),
        digest_markdown,
        quota_mode: "local-read-only".to_string(),
    })
}

fn summarize_claude_digest(
    raw_id: &str,
    override_claude_home: Option<&Path>,
) -> Option<HistoricalContextDigest> {
    let projects_dir = resolve_claude_home(override_claude_home).join("projects");
    let mut found_path: Option<PathBuf> = None;
    if let Ok(dirs_iter) = fs::read_dir(&projects_dir) {
        for pdir in dirs_iter.flatten() {
            let candidate = pdir.path().join(format!("{}.jsonl", raw_id));
            if candidate.is_file() {
                found_path = Some(candidate);
                break;
            }
        }
    }
    let jp = found_path?;
    let summary = summarize_claude_jsonl_bounded(&jp, raw_id)?;
    let tail = read_file_tail(&jp, 64 * 1024).unwrap_or_default();
    let mut user_prompts = Vec::new();
    let mut assistant_outputs = Vec::new();
    let mut tools = HashSet::new();

    for line in tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        let Some(msg) = v.get("message") else { continue };
        if kind == "user" {
            if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                if !txt.is_empty() {
                    user_prompts.push(truncate(&txt, 300));
                }
            }
        } else if kind == "assistant" {
            if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                if !txt.is_empty() {
                    assistant_outputs.push(truncate(&txt, 400));
                }
            }
            if let Some(arr) = msg.get("content").and_then(|x| x.as_array()) {
                for b in arr {
                    if b.get("type").and_then(|x| x.as_str()) == Some("tool_use") {
                        if let Some(n) = b.get("name").and_then(|x| x.as_str()) {
                            tools.insert(n.to_string());
                        }
                    }
                }
            }
        }
    }

    let mut subagents = Vec::new();
    if let Some(parent_dir) = jp.parent() {
        let sub_dir = parent_dir.join(raw_id).join("subagents");
        if let Ok(rd) = fs::read_dir(&sub_dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().and_then(|x| x.to_str()) == Some("jsonl") {
                    if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                        let sub_id = stem.strip_prefix("agent-").unwrap_or(stem);
                        subagents.push(HistoricalSubagentSummary {
                            id: format!("claude-sub:{}", sub_id),
                            raw_id: format!("{}:{}", raw_id, sub_id),
                            agent_type: None,
                            summary: sub_id.to_string(),
                            updated_at: file_mtime_iso(&p),
                        });
                    }
                }
            }
        }
    }

    let digest_markdown = format!(
        "## Claude Historical Context ({})\n- Workspace: `{}`\n- Preview: {}",
        summary.title, summary.cwd, summary.preview
    );

    Some(HistoricalContextDigest {
        id: summary.id,
        raw_id: raw_id.to_string(),
        provider: AgentProvider::Claude,
        title: summary.title,
        cwd: summary.cwd,
        updated_at: summary.updated_at,
        user_prompts: user_prompts.into_iter().take(6).collect(),
        assistant_outputs: assistant_outputs.into_iter().rev().take(4).collect(),
        touched_files_or_tools: tools.into_iter().take(20).collect(),
        subagents,
        digest_markdown,
        quota_mode: "local-read-only".to_string(),
    })
}

fn summarize_codex_digest(
    raw_id: &str,
    override_codex_home: Option<&Path>,
) -> Option<HistoricalContextDigest> {
    let items = query_codex_history(&HistoryQueryParams::default(), override_codex_home).0;
    let found = items.into_iter().find(|i| i.raw_id == raw_id)?;
    Some(HistoricalContextDigest {
        id: found.id,
        raw_id: raw_id.to_string(),
        provider: AgentProvider::Codex,
        title: found.title.clone(),
        cwd: found.cwd.clone(),
        updated_at: found.updated_at,
        user_prompts: Vec::new(),
        assistant_outputs: vec![found.preview.clone()],
        touched_files_or_tools: Vec::new(),
        subagents: Vec::new(),
        digest_markdown: format!("## Codex Session ({})\n- Workspace: `{}`", found.title, found.cwd),
        quota_mode: "local-read-only".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn sanitize_fts_query_strips_syntax_operators() {
        assert_eq!(
            sanitize_fts_query(r#"foo:bar "baz" --test (hello)"#),
            r#""foo"* AND "bar"* AND "baz"* AND "test"* AND "hello"*"#
        );
        assert_eq!(sanitize_fts_query("   ***   "), "");
    }

    #[test]
    fn summarize_claude_jsonl_bounded_reads_large_transcript_head_and_tail() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sid = "test-session-large-001";
        let path = tmp.path().join(format!("{}.jsonl", sid));
        {
            let mut f = fs::File::create(&path).expect("create jsonl");
            writeln!(
                f,
                "{}",
                serde_json::json!({
                    "type": "ai-title",
                    "aiTitle": "Large Refactor Verification",
                    "sessionId": sid
                })
            )
            .unwrap();
            writeln!(
                f,
                "{}",
                serde_json::json!({
                    "type": "user",
                    "cwd": "C:\\repos\\personal\\office-of-agents",
                    "timestamp": "2026-12-07T04:00:00.000Z",
                    "message": { "role": "user", "content": "Initial planning directive" }
                })
            )
            .unwrap();
            let filler = serde_json::json!({
                "type": "progress",
                "payload": "x".repeat(1024)
            })
            .to_string();
            for _ in 0..1200 {
                writeln!(f, "{}", filler).unwrap();
            }
            writeln!(
                f,
                "{}",
                serde_json::json!({
                    "type": "assistant",
                    "timestamp": "2026-12-07T04:30:00.000Z",
                    "message": {
                        "role": "assistant",
                        "model": "claude-sonnet-5-5",
                        "content": [{ "type": "text", "text": "Completed bounded verification" }]
                    }
                })
            )
            .unwrap();
            writeln!(
                f,
                "{}",
                serde_json::json!({
                    "type": "last-prompt",
                    "lastPrompt": "Verify bounded tail extraction",
                    "timestamp": "2026-12-07T04:31:00.000Z"
                })
            )
            .unwrap();
        }
        assert!(fs::metadata(&path).unwrap().len() > 1_000_000);

        let summary = summarize_claude_jsonl_bounded(&path, sid).expect("bounded summary");
        assert_eq!(summary.title, "Large Refactor Verification");
        assert_eq!(summary.repo_name, "office-of-agents");
        assert_eq!(summary.model.as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(summary.preview, "Verify bounded tail extraction");
        assert_eq!(summary.quota_mode, "local-read-only");
    }
}
