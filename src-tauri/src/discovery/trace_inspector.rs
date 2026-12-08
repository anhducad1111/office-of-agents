use crate::discovery::claude_adapter::{extract_text_from_claude_content, resolve_claude_home};
use crate::discovery::codex_adapter::resolve_codex_home;
use crate::discovery::gemini_adapter::resolve_agy_transcript_path;
use crate::discovery::helpers::{now_iso, parse_iso_timestamp_ms, truncate};
use crate::models::{
    ActivityEntry, ActivityKind, AgentProvider, AgentSession, AgentStatus, AgentTraceDetails,
    ToolCallTraceItem, ToolRunStatus, TracePlanStep,
};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolActionClassification {
    pub category: String,
    pub verb: String,
    pub target: String,
    pub file_ext: Option<String>,
    pub full_input: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormattedSystemMessage {
    pub skip: bool,
    pub label: String,
    pub summary: String,
}

pub struct TraceLoadOptions<'a> {
    pub provider: AgentProvider,
    pub raw_id: &'a str,
    pub agent_id: Option<&'a str>,
    pub agy_data_dir: Option<&'a Path>,
    pub claude_home: Option<&'a Path>,
    pub codex_home: Option<&'a Path>,
    pub fallback_session: Option<&'a AgentSession>,
}

fn coordinator_wrapper_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?s)^\[SENIOR COORDINATOR CONTEXT:[^\]]*\].*?\nDirector[^\n]*'s message:\s*\r?\n?")
            .unwrap()
    })
}

fn user_request_tag_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>").unwrap())
}

fn task_finish_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?is)Task id "?(?:[^"/]+/)?([^"\s]+)"? finished with result:\s*.*?Command exited with code (\d+)"#)
            .unwrap()
    })
}

fn diff_counts_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\(\+(\d+)/-(\d+)\s+lines?\)").unwrap())
}

pub fn unquote_arg(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
        && s.len() >= 2
    {
        s = s[1..s.len() - 1].to_string();
    }
    s.replace("\\\\", "\\").replace("\\\"", "\"")
}

pub fn clean_coordinator_wrapper(text: &str) -> String {
    let stripped = coordinator_wrapper_re().replace(text.trim(), "");
    stripped.trim().to_string()
}

pub fn format_system_message_entry(raw: &str) -> FormattedSystemMessage {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains("[plan review due]")
        || trimmed.contains("Plan mode is on:")
        || trimmed.contains("Plan mode is off:")
    {
        return FormattedSystemMessage {
            skip: true,
            label: "System".to_string(),
            summary: String::new(),
        };
    }

    if let Some(caps) = task_finish_re().captures(trimmed) {
        let task_name = caps.get(1).map(|m| m.as_str()).unwrap_or("task");
        let code = caps.get(2).map(|m| m.as_str()).unwrap_or("0");
        return FormattedSystemMessage {
            skip: false,
            label: "Task".to_string(),
            summary: format!("{} finished (exit {})", task_name, code),
        };
    }

    let cleaned = trimmed
        .replace("<SYSTEM_MESSAGE>", "")
        .replace("</SYSTEM_MESSAGE>", "")
        .trim()
        .to_string();

    FormattedSystemMessage {
        skip: cleaned.is_empty(),
        label: "System".to_string(),
        summary: truncate(&cleaned, 180),
    }
}

fn basename_from_arg_path(raw: &str) -> String {
    let unquoted = unquote_arg(raw);
    Path::new(&unquoted)
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .unwrap_or(unquoted)
}

fn uppercase_ext(raw_path: &str) -> Option<String> {
    let unquoted = unquote_arg(raw_path);
    Path::new(&unquoted)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_uppercase())
        .filter(|s| !s.is_empty())
}

fn get_arg_str(args: &Value, keys: &[&str]) -> Option<String> {
    let obj = args.as_object()?;
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(s) = v.as_str() {
                let u = unquote_arg(s);
                if !u.is_empty() {
                    return Some(u);
                }
            } else if let Some(n) = v.as_i64() {
                return Some(n.to_string());
            } else if let Some(n) = v.as_u64() {
                return Some(n.to_string());
            }
        }
    }
    None
}

pub fn format_tool_arg_summary(tool_name: &str, args: &Value) -> String {
    let lower = tool_name.to_lowercase();
    if let Some(path_str) = get_arg_str(
        args,
        &["Path", "path", "file_path", "TargetFile", "AbsolutePath", "File"],
    ) {
        let base = basename_from_arg_path(&path_str);
        let start = get_arg_str(args, &["StartLine", "start_line", "offset"]);
        let end = get_arg_str(args, &["EndLine", "end_line"]);
        return match (start, end) {
            (Some(s), Some(e)) => format!("{}:{}-{}", base, s, e),
            (Some(s), None) => format!("{}:{}", base, s),
            _ => base,
        };
    }

    if lower.contains("search") || lower == "websearch" || lower == "grep" {
        if let Some(q) = get_arg_str(args, &["query", "Query", "pattern", "Pattern"]) {
            return truncate(&q, 120);
        }
    }

    if lower.contains("fetch") || lower == "webfetch" || lower == "read_url_content" {
        if let Some(u) = get_arg_str(args, &["url", "Url", "URL"]) {
            return truncate(&u, 140);
        }
    }

    if let Some(cmd) = get_arg_str(args, &["command", "CommandLine", "cmd", "script"]) {
        return truncate(&cmd, 120);
    }

    if let Some(desc) = get_arg_str(args, &["description", "Description", "focus", "Role", "Prompt"]) {
        return truncate(&desc, 120);
    }

    String::new()
}

pub fn classify_tool_action(tool_name: &str, args: &Value) -> ToolActionClassification {
    let lower = tool_name.to_lowercase();

    if lower == "powershell" || lower == "pwsh" || lower.contains("powershell") {
        let cmd = get_arg_str(args, &["command", "CommandLine", "script"]).unwrap_or_default();
        let desc = get_arg_str(args, &["description", "Description"]);
        let target = desc.unwrap_or_else(|| truncate(&cmd, 80));
        return ToolActionClassification {
            category: "command".to_string(),
            verb: "pwsh".to_string(),
            target,
            file_ext: None,
            full_input: if cmd.is_empty() { None } else { Some(cmd) },
        };
    }

    if lower == "bash" || lower == "run_command" || lower == "command" || lower == "exec_command" {
        let cmd = get_arg_str(args, &["command", "CommandLine", "cmd"]).unwrap_or_default();
        let desc = get_arg_str(args, &["description", "Description"]);
        let target = desc.unwrap_or_else(|| truncate(&cmd, 80));
        return ToolActionClassification {
            category: "command".to_string(),
            verb: "Ran".to_string(),
            target,
            file_ext: None,
            full_input: if cmd.is_empty() { None } else { Some(cmd) },
        };
    }

    if matches!(
        lower.as_str(),
        "read_file" | "read" | "view_file" | "view_file_outline" | "view_code_item"
    ) {
        let path = get_arg_str(args, &["Path", "path", "file_path", "AbsolutePath"]).unwrap_or_default();
        let base = basename_from_arg_path(&path);
        let file_ext = uppercase_ext(&path);
        let start = get_arg_str(args, &["StartLine", "start_line"]);
        let end = get_arg_str(args, &["EndLine", "end_line"]);
        let target = match (start, end) {
            (Some(s), Some(e)) => format!("{} #L{}-{}", base, s, e),
            (Some(s), None) => format!("{} #L{}", base, s),
            _ => base,
        };
        return ToolActionClassification {
            category: "read".to_string(),
            verb: "Analyzed".to_string(),
            target,
            file_ext,
            full_input: None,
        };
    }

    if matches!(
        lower.as_str(),
        "edit_file" | "edit" | "replace_file_content" | "multi_replace_file_content"
    ) {
        let path =
            get_arg_str(args, &["Path", "path", "file_path", "TargetFile"]).unwrap_or_default();
        return ToolActionClassification {
            category: "edit".to_string(),
            verb: "Edited".to_string(),
            target: basename_from_arg_path(&path),
            file_ext: uppercase_ext(&path),
            full_input: None,
        };
    }

    if matches!(
        lower.as_str(),
        "write_file" | "write" | "write_to_file"
    ) {
        let path =
            get_arg_str(args, &["Path", "path", "file_path", "TargetFile"]).unwrap_or_default();
        return ToolActionClassification {
            category: "write".to_string(),
            verb: "Created".to_string(),
            target: basename_from_arg_path(&path),
            file_ext: uppercase_ext(&path),
            full_input: None,
        };
    }

    if lower.contains("search") || lower == "grep" || lower == "glob" {
        let target = format_tool_arg_summary(tool_name, args);
        return ToolActionClassification {
            category: "search".to_string(),
            verb: "Searched".to_string(),
            target,
            file_ext: None,
            full_input: None,
        };
    }

    ToolActionClassification {
        category: "tool".to_string(),
        verb: tool_name.to_string(),
        target: format_tool_arg_summary(tool_name, args),
        file_ext: None,
        full_input: None,
    }
}

pub fn extract_tool_result_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.to_string();
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                parts.push(t.to_string());
            } else if let Some(s) = item.as_str() {
                parts.push(s.to_string());
            }
        }
        return parts.join("\n");
    }
    if let Some(obj) = val.as_object() {
        if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
            return t.to_string();
        }
    }
    String::new()
}

pub fn load_agent_trace_details(opts: TraceLoadOptions<'_>) -> Option<AgentTraceDetails> {
    match opts.provider {
        AgentProvider::Gemini => load_gemini_trace(&opts),
        AgentProvider::Claude => load_claude_trace(&opts),
        AgentProvider::Codex => load_codex_trace(&opts),
    }
}

fn load_gemini_trace(opts: &TraceLoadOptions<'_>) -> Option<AgentTraceDetails> {
    let tp = resolve_agy_transcript_path(opts.raw_id, opts.agy_data_dir)?;
    let raw = fs::read_to_string(&tp).ok()?;

    let agent_id = opts
        .agent_id
        .map(str::to_string)
        .unwrap_or_else(|| format!("gemini:{}", opts.raw_id));

    let mut title = opts
        .fallback_session
        .map(|s| s.name.clone())
        .unwrap_or_else(|| format!("AGY {}", &opts.raw_id[..opts.raw_id.len().min(8)]));
    let mut model = opts.fallback_session.and_then(|s| s.model.clone());
    let mut started_at: Option<String> = None;
    let mut updated_at = now_iso();
    let mut initial_prompt: Option<String> = None;
    let mut current_action: Option<String> = opts
        .fallback_session
        .and_then(|s| s.current_action.clone());
    let mut current_focus: Option<String> = None;
    let mut plan_steps: Option<Vec<TracePlanStep>> = None;

    let mut input_tokens: u64 = 0;
    let mut output_tokens: u64 = 0;
    let mut cache_read_tokens: u64 = 0;

    let mut tool_calls: Vec<ToolCallTraceItem> = Vec::new();
    let mut transcript: Vec<ActivityEntry> = Vec::new();

    for (line_idx, line) in raw.lines().enumerate() {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let entry_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ts = val
            .get("created_at")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(now_iso);
        if started_at.is_none() {
            started_at = Some(ts.clone());
        }
        updated_at = ts.clone();

        if let Some(m) = val.get("model").and_then(|v| v.as_str()) {
            model = Some(m.to_string());
        }
        input_tokens += val.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
        output_tokens += val.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
        cache_read_tokens += val
            .get("cache_read_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        match entry_type {
            "USER_INPUT" => {
                let raw_txt = val.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let extracted = user_request_tag_re()
                    .captures(raw_txt)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_else(|| raw_txt.to_string());
                let clean = clean_coordinator_wrapper(&extracted);
                if !clean.is_empty() {
                    if initial_prompt.is_none() {
                        initial_prompt = Some(clean.clone());
                        if opts.fallback_session.is_none() {
                            title = truncate(&clean, 64);
                        }
                    }
                    transcript.push(ActivityEntry {
                        id: format!("u-{}", line_idx),
                        timestamp: ts,
                        kind: ActivityKind::User,
                        label: "Prompt".into(),
                        text: clean,
                        tool_call_id: None,
                        tool_input: None,
                        tool_output: None,
                        tool_status: None,
                        file_ext: None,
                    });
                }
            }
            "SYSTEM_MESSAGE" => {
                let raw_txt = val.get("content").and_then(|v| v.as_str()).unwrap_or("");
                let formatted = format_system_message_entry(raw_txt);
                if !formatted.skip {
                    transcript.push(ActivityEntry {
                        id: format!("sys-{}", line_idx),
                        timestamp: ts,
                        kind: ActivityKind::System,
                        label: formatted.label,
                        text: formatted.summary,
                        tool_call_id: None,
                        tool_input: None,
                        tool_output: None,
                        tool_status: None,
                        file_ext: None,
                    });
                }
            }
            "GENERIC" => {
                // Attach edit diff stats or tool output back to the latest tool call; NEVER emit GENERIC as assistant text!
                let raw_txt = val.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
                if !raw_txt.is_empty() {
                    if let Some(last_tc) = tool_calls.last_mut() {
                        if let Some(caps) = diff_counts_re().captures(raw_txt) {
                            last_tc.added_lines = caps.get(1).and_then(|m| m.as_str().parse().ok());
                            last_tc.removed_lines =
                                caps.get(2).and_then(|m| m.as_str().parse().ok());
                        }
                        last_tc.output = Some(raw_txt.to_string());
                        last_tc.status = Some(ToolRunStatus::Done);
                    }
                }
            }
            "PLANNER_RESPONSE" => {
                let txt = val
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !txt.is_empty() {
                    transcript.push(ActivityEntry {
                        id: format!("a-{}", line_idx),
                        timestamp: ts.clone(),
                        kind: ActivityKind::Assistant,
                        label: "Antigravity".into(),
                        text: txt.to_string(),
                        tool_call_id: None,
                        tool_input: None,
                        tool_output: None,
                        tool_status: None,
                        file_ext: None,
                    });
                }
                if let Some(arr) = val.get("tool_calls").and_then(|v| v.as_array()) {
                    for (tc_idx, tc) in arr.iter().enumerate() {
                        let name = tc.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                        let args = tc.get("args").unwrap_or(&Value::Null);
                        if name == "update_focus" {
                            if let Some(f) = get_arg_str(args, &["focus"]) {
                                current_focus = Some(f);
                            }
                            continue;
                        }
                        if name == "update_steps" {
                            if let Some(steps_arr) = args.get("steps").and_then(|v| v.as_array()) {
                                let parsed_steps: Vec<TracePlanStep> = steps_arr
                                    .iter()
                                    .filter_map(|s| {
                                        let st_title = s.get("title")?.as_str()?.to_string();
                                        let st_status = s
                                            .get("status")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("pending")
                                            .to_string();
                                        Some(TracePlanStep {
                                            title: st_title,
                                            status: st_status,
                                        })
                                    })
                                    .collect();
                                if !parsed_steps.is_empty() {
                                    plan_steps = Some(parsed_steps);
                                }
                            }
                            continue;
                        }

                        let cls = classify_tool_action(name, args);
                        let summary = format_tool_arg_summary(name, args);
                        let tc_id = tc
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("gtc-{}-{}", line_idx, tc_idx));

                        if !summary.is_empty() {
                            current_action = Some(format!("{} {}", cls.verb, summary));
                        }

                        tool_calls.push(ToolCallTraceItem {
                            id: tc_id.clone(),
                            step_index: Some(tool_calls.len() as u32 + 1),
                            timestamp: ts.clone(),
                            tool_name: name.to_string(),
                            summary: if summary.is_empty() {
                                cls.target.clone()
                            } else {
                                summary
                            },
                            detail: cls.full_input.clone(),
                            status: Some(ToolRunStatus::Done),
                            category: Some(cls.category),
                            verb: Some(cls.verb.clone()),
                            target: Some(cls.target.clone()),
                            file_ext: cls.file_ext.clone(),
                            added_lines: None,
                            removed_lines: None,
                            output: None,
                        });

                        transcript.push(ActivityEntry {
                            id: format!("gt-{}", tc_id),
                            timestamp: ts.clone(),
                            kind: ActivityKind::Tool,
                            label: cls.verb,
                            text: cls.target,
                            tool_call_id: Some(tc_id),
                            tool_input: cls.full_input,
                            tool_output: None,
                            tool_status: Some(ToolRunStatus::Done),
                            file_ext: cls.file_ext,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    let duration_ms = match (
        parse_iso_timestamp_ms(started_at.as_deref()),
        parse_iso_timestamp_ms(Some(&updated_at)),
    ) {
        (Some(s), Some(e)) if e >= s => Some((e - s) as u64),
        _ => None,
    };

    let sum_tokens = input_tokens + output_tokens + cache_read_tokens;
    let total_tokens = if sum_tokens > 0 {
        Some(sum_tokens)
    } else {
        None
    };

    Some(AgentTraceDetails {
        agent_id,
        provider: AgentProvider::Gemini,
        raw_id: opts.raw_id.to_string(),
        title,
        status: opts
            .fallback_session
            .map(|s| s.status)
            .unwrap_or(AgentStatus::Idle),
        model,
        subagent_type: opts
            .fallback_session
            .and_then(|s| s.subagent_type.clone()),
        parent_agent_id: opts
            .fallback_session
            .and_then(|s| s.parent_agent_id.clone()),
        started_at,
        updated_at,
        duration_ms,
        total_tokens,
        input_tokens: if input_tokens > 0 {
            Some(input_tokens)
        } else {
            None
        },
        output_tokens: if output_tokens > 0 {
            Some(output_tokens)
        } else {
            None
        },
        cache_read_tokens: if cache_read_tokens > 0 {
            Some(cache_read_tokens)
        } else {
            None
        },
        initial_prompt,
        current_action,
        current_focus,
        plan_steps,
        tool_calls,
        transcript,
        transcript_path: Some(tp.to_string_lossy().to_string()),
    })
}

fn find_claude_jsonl_and_meta(
    claude_home: &Path,
    raw_id: &str,
) -> Option<(PathBuf, Option<PathBuf>)> {
    let projects_dir = claude_home.join("projects");
    let rd = fs::read_dir(&projects_dir).ok()?;

    if let Some((parent_sid, sub_id)) = raw_id.split_once(':') {
        for proj in rd.flatten() {
            let sub_dir = proj.path().join(parent_sid).join("subagents");
            let jsonl = sub_dir.join(format!("agent-{}.jsonl", sub_id));
            if jsonl.is_file() {
                let meta = sub_dir.join(format!("agent-{}.meta.json", sub_id));
                return Some((jsonl, if meta.is_file() { Some(meta) } else { None }));
            }
        }
        return None;
    }

    for proj in rd.flatten() {
        let jsonl = proj.path().join(format!("{}.jsonl", raw_id));
        if jsonl.is_file() {
            return Some((jsonl, None));
        }
    }
    None
}

fn load_claude_trace(opts: &TraceLoadOptions<'_>) -> Option<AgentTraceDetails> {
    let claude_home = resolve_claude_home(opts.claude_home);
    let (jsonl_path, meta_path) = find_claude_jsonl_and_meta(&claude_home, opts.raw_id)?;
    let raw = fs::read_to_string(&jsonl_path).ok()?;

    let meta: Option<Value> = meta_path
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok());

    let agent_id = opts
        .agent_id
        .map(str::to_string)
        .unwrap_or_else(|| format!("claude:{}", opts.raw_id));

    let mut title = opts
        .fallback_session
        .map(|s| s.name.clone())
        .or_else(|| {
            meta.as_ref()
                .and_then(|m| m.get("description").and_then(|v| v.as_str()))
                .map(str::to_string)
        })
        .unwrap_or_else(|| format!("Claude {}", &opts.raw_id[..opts.raw_id.len().min(8)]));

    let subagent_type = meta
        .as_ref()
        .and_then(|m| m.get("agentType").and_then(|v| v.as_str()))
        .map(str::to_string);
    let mut model = opts
        .fallback_session
        .and_then(|s| s.model.clone())
        .or_else(|| {
            meta.as_ref()
                .and_then(|m| m.get("pickedEffortModel").and_then(|v| v.as_str()))
                .map(str::to_string)
        });

    let mut started_at: Option<String> = None;
    let mut updated_at = now_iso();
    let mut initial_prompt: Option<String> = None;
    let mut current_action: Option<String> = opts
        .fallback_session
        .and_then(|s| s.current_action.clone());
    let mut input_tokens: u64 = 0;
    let mut output_tokens: u64 = 0;
    let mut cache_read_tokens: u64 = 0;
    let mut total_tokens: u64 = 0;

    let mut tool_calls: Vec<ToolCallTraceItem> = Vec::new();
    let mut tool_index_by_id: HashMap<String, usize> = HashMap::new();
    let mut transcript: Vec<ActivityEntry> = Vec::new();
    let mut transcript_tool_idx: HashMap<String, usize> = HashMap::new();

    for (line_idx, line) in raw.lines().enumerate() {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let ts = val
            .get("timestamp")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(now_iso);
        if started_at.is_none() {
            started_at = Some(ts.clone());
        }
        updated_at = ts.clone();

        if opts.fallback_session.is_none() {
            if let Some(t) = val
                .get("customTitle")
                .or_else(|| val.get("aiTitle"))
                .and_then(|v| v.as_str())
            {
                title = t.to_string();
            }
        }

        let entry_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let Some(msg) = val.get("message") else { continue };
        if let Some(m) = msg.get("model").and_then(|v| v.as_str()) {
            model = Some(m.to_string());
        }
        if let Some(usage) = msg.get("usage") {
            let inp = usage.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            let cache_cr = usage
                .get("cache_creation_input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cache_rd = usage
                .get("cache_read_input_tokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let outp = usage.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
            input_tokens += inp + cache_cr;
            cache_read_tokens += cache_rd;
            output_tokens += outp;
            total_tokens += inp + cache_cr + cache_rd + outp;
        }

        if entry_type == "user" {
            // 1. Check tool_result blocks
            if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                for block in arr {
                    if block.get("type").and_then(|t| t.as_str()) == Some("tool_result") {
                        let tu_id = block
                            .get("tool_use_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let is_error = block
                            .get("is_error")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let res_text = extract_tool_result_text(block.get("content"));
                        let status = if is_error {
                            ToolRunStatus::Error
                        } else {
                            ToolRunStatus::Done
                        };
                        if let Some(&idx) = tool_index_by_id.get(tu_id) {
                            tool_calls[idx].status = Some(status);
                            if !res_text.is_empty() {
                                tool_calls[idx].output = Some(res_text.clone());
                            }
                        }
                        if let Some(&t_idx) = transcript_tool_idx.get(tu_id) {
                            transcript[t_idx].tool_status = Some(status);
                            if !res_text.is_empty() {
                                transcript[t_idx].tool_output = Some(res_text);
                            }
                        }
                    }
                }
            }
            // 2. Check user prompt text
            if let Some(raw_txt) = extract_text_from_claude_content(msg.get("content")) {
                let clean = clean_coordinator_wrapper(&raw_txt);
                if !clean.is_empty() {
                    if initial_prompt.is_none() {
                        initial_prompt = Some(clean.clone());
                    }
                    transcript.push(ActivityEntry {
                        id: format!("cu-{}", line_idx),
                        timestamp: ts,
                        kind: ActivityKind::User,
                        label: "Prompt".into(),
                        text: clean,
                        tool_call_id: None,
                        tool_input: None,
                        tool_output: None,
                        tool_status: None,
                        file_ext: None,
                    });
                }
            }
        } else if entry_type == "assistant" {
            if let Some(txt) = extract_text_from_claude_content(msg.get("content")) {
                if !txt.is_empty() {
                    transcript.push(ActivityEntry {
                        id: format!("ca-{}", line_idx),
                        timestamp: ts.clone(),
                        kind: ActivityKind::Assistant,
                        label: "Claude".into(),
                        text: txt,
                        tool_call_id: None,
                        tool_input: None,
                        tool_output: None,
                        tool_status: None,
                        file_ext: None,
                    });
                }
            }
            if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                for (tc_idx, block) in arr.iter().enumerate() {
                    if block.get("type").and_then(|t| t.as_str()) != Some("tool_use") {
                        continue;
                    }
                    let tc_id = block
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("ctc-{}-{}", line_idx, tc_idx));
                    let name = block.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                    let args = block.get("input").unwrap_or(&Value::Null);
                    let cls = classify_tool_action(name, args);
                    let summary = format_tool_arg_summary(name, args);

                    if current_action.is_none() && !summary.is_empty() {
                        current_action = Some(format!("{} {}", cls.verb, summary));
                    }

                    let tc_vec_idx = tool_calls.len();
                    tool_index_by_id.insert(tc_id.clone(), tc_vec_idx);
                    tool_calls.push(ToolCallTraceItem {
                        id: tc_id.clone(),
                        step_index: Some(tc_vec_idx as u32 + 1),
                        timestamp: ts.clone(),
                        tool_name: name.to_string(),
                        summary: if summary.is_empty() {
                            cls.target.clone()
                        } else {
                            summary
                        },
                        detail: cls.full_input.clone(),
                        status: Some(ToolRunStatus::Running),
                        category: Some(cls.category),
                        verb: Some(cls.verb.clone()),
                        target: Some(cls.target.clone()),
                        file_ext: cls.file_ext.clone(),
                        added_lines: None,
                        removed_lines: None,
                        output: None,
                    });

                    let tr_vec_idx = transcript.len();
                    transcript_tool_idx.insert(tc_id.clone(), tr_vec_idx);
                    transcript.push(ActivityEntry {
                        id: format!("ct-{}", tc_id),
                        timestamp: ts.clone(),
                        kind: ActivityKind::Tool,
                        label: cls.verb,
                        text: cls.target,
                        tool_call_id: Some(tc_id),
                        tool_input: cls.full_input,
                        tool_output: None,
                        tool_status: Some(ToolRunStatus::Running),
                        file_ext: cls.file_ext,
                    });
                }
            }
        }
    }

    let duration_ms = match (
        parse_iso_timestamp_ms(started_at.as_deref()),
        parse_iso_timestamp_ms(Some(&updated_at)),
    ) {
        (Some(s), Some(e)) if e >= s => Some((e - s) as u64),
        _ => None,
    };

    Some(AgentTraceDetails {
        agent_id,
        provider: AgentProvider::Claude,
        raw_id: opts.raw_id.to_string(),
        title,
        status: opts
            .fallback_session
            .map(|s| s.status)
            .unwrap_or(AgentStatus::Idle),
        model,
        subagent_type,
        parent_agent_id: opts
            .fallback_session
            .and_then(|s| s.parent_agent_id.clone()),
        started_at,
        updated_at,
        duration_ms,
        total_tokens: if total_tokens > 0 {
            Some(total_tokens)
        } else {
            None
        },
        input_tokens: if input_tokens > 0 {
            Some(input_tokens)
        } else {
            None
        },
        output_tokens: if output_tokens > 0 {
            Some(output_tokens)
        } else {
            None
        },
        cache_read_tokens: if cache_read_tokens > 0 {
            Some(cache_read_tokens)
        } else {
            None
        },
        initial_prompt,
        current_action,
        current_focus: None,
        plan_steps: None,
        tool_calls,
        transcript,
        transcript_path: Some(jsonl_path.to_string_lossy().to_string()),
    })
}

fn load_codex_trace(opts: &TraceLoadOptions<'_>) -> Option<AgentTraceDetails> {
    let codex_home = resolve_codex_home(opts.codex_home);
    let db_path = codex_home.join("state_5.sqlite");
    if !db_path.is_file() {
        return None;
    }
    let conn =
        rusqlite::Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()?;
    let (title, rollout_path): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT title, rollout_path FROM threads WHERE id = ?1",
            rusqlite::params![opts.raw_id],
            |r| Ok((r.get(0).ok(), r.get(1).ok())),
        )
        .ok()?;

    let mut transcript = Vec::new();
    if let Some(ref rp) = rollout_path {
        if let Ok(raw) = fs::read_to_string(rp) {
            for (idx, line) in raw.lines().enumerate() {
                if let Ok(val) = serde_json::from_str::<Value>(line) {
                    if let Some(msg) = val
                        .get("payload")
                        .and_then(|p| p.get("message"))
                        .and_then(|m| m.as_str())
                    {
                        if !msg.trim().is_empty() {
                            transcript.push(ActivityEntry {
                                id: format!("cx-{}", idx),
                                timestamp: now_iso(),
                                kind: ActivityKind::Assistant,
                                label: "Codex".into(),
                                text: msg.to_string(),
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

    Some(AgentTraceDetails {
        agent_id: opts
            .agent_id
            .map(str::to_string)
            .unwrap_or_else(|| format!("codex:{}", opts.raw_id)),
        provider: AgentProvider::Codex,
        raw_id: opts.raw_id.to_string(),
        title: title
            .or_else(|| opts.fallback_session.map(|s| s.name.clone()))
            .unwrap_or_else(|| format!("Codex {}", &opts.raw_id[..opts.raw_id.len().min(8)])),
        status: opts
            .fallback_session
            .map(|s| s.status)
            .unwrap_or(AgentStatus::Idle),
        model: opts.fallback_session.and_then(|s| s.model.clone()),
        subagent_type: None,
        parent_agent_id: None,
        started_at: opts.fallback_session.and_then(|s| s.started_at.clone()),
        updated_at: opts
            .fallback_session
            .map(|s| s.updated_at.clone())
            .unwrap_or_else(now_iso),
        duration_ms: None,
        total_tokens: None,
        input_tokens: None,
        output_tokens: None,
        cache_read_tokens: None,
        initial_prompt: opts.fallback_session.map(|s| s.current_task.clone()),
        current_action: None,
        current_focus: None,
        plan_steps: None,
        tool_calls: Vec::new(),
        transcript,
        transcript_path: rollout_path,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentSource;

    #[test]
    fn format_tool_arg_summary_covers_all_common_shapes() {
        assert_eq!(
            format_tool_arg_summary(
                "read_file",
                &serde_json::json!({
                    "Path": r"c:\repos\office-of-agents\shared\types.ts",
                    "StartLine": 10,
                    "EndLine": 45
                })
            ),
            "types.ts:10-45"
        );
        assert_eq!(
            format_tool_arg_summary(
                "Bash",
                &serde_json::json!({ "command": "npm run typecheck && npm test" })
            ),
            "npm run typecheck && npm test"
        );
        assert_eq!(
            format_tool_arg_summary(
                "WebSearch",
                &serde_json::json!({ "query": "LoRaWAN payload decoder Tektelic" })
            ),
            "LoRaWAN payload decoder Tektelic"
        );
        assert_eq!(
            format_tool_arg_summary(
                "WebFetch",
                &serde_json::json!({ "url": "https://github.com/TheThingsNetwork/lorawan-devices" })
            ),
            "https://github.com/TheThingsNetwork/lorawan-devices"
        );
    }

    #[test]
    fn loads_antigravity_trace_with_diff_counts_and_skips_generic_chat_spam() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let raw_id = "conv-ide-9999";
        let logs = tmp
            .path()
            .join("brain")
            .join(raw_id)
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&logs).unwrap();

        let entries = [
            serde_json::json!({
                "type": "USER_INPUT",
                "created_at": "2026-12-07T12:00:00.000Z",
                "content": "<USER_REQUEST>\nFix UI trace\n</USER_REQUEST>"
            }),
            serde_json::json!({
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-07T12:00:02.000Z",
                "content": "<SYSTEM_MESSAGE>\n[plan review due] Call enter_plan_mode now.\n</SYSTEM_MESSAGE>"
            }),
            serde_json::json!({
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-07T12:00:04.000Z",
                "content": "<SYSTEM_MESSAGE>\nTask id \"conv/task-689\" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>"
            }),
            serde_json::json!({
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-07T12:00:10.000Z",
                "model": "gemini-2.5-pro",
                "input_tokens": 1200,
                "output_tokens": 300,
                "cache_read_tokens": 500,
                "tool_calls": [
                    { "name": "update_focus", "args": { "focus": "Editing AgentAvatar trace cards" } },
                    { "name": "update_steps", "args": { "steps": [
                        { "title": "Add backend traceInspector", "status": "done" },
                        { "title": "Build frontend trace timeline", "status": "in_progress" }
                    ]}},
                    { "name": "edit_file", "args": { "Path": "\"c:\\\\repos\\\\AgentAvatar.tsx\"" } }
                ]
            }),
            serde_json::json!({
                "type": "GENERIC",
                "created_at": "2026-12-07T12:00:12.000Z",
                "content": "Applied edits (+39/-4 lines)."
            }),
        ];
        fs::write(
            logs.join("transcript.jsonl"),
            entries
                .iter()
                .map(|e| e.to_string())
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let trace = load_agent_trace_details(TraceLoadOptions {
            provider: AgentProvider::Gemini,
            raw_id,
            agent_id: None,
            agy_data_dir: Some(tmp.path()),
            claude_home: None,
            codex_home: None,
            fallback_session: None,
        })
        .expect("trace");

        assert_eq!(trace.initial_prompt.as_deref(), Some("Fix UI trace"));
        assert_eq!(
            trace.current_focus.as_deref(),
            Some("Editing AgentAvatar trace cards")
        );
        assert_eq!(trace.plan_steps.as_ref().map(|v| v.len()), Some(2));
        assert_eq!(trace.tool_calls.len(), 1);
        assert_eq!(trace.tool_calls[0].verb.as_deref(), Some("Edited"));
        assert_eq!(trace.tool_calls[0].added_lines, Some(39));
        assert_eq!(trace.tool_calls[0].removed_lines, Some(4));
        assert_eq!(
            trace
                .transcript
                .iter()
                .filter(|t| t.kind == ActivityKind::Assistant)
                .count(),
            0
        );
        let sys: Vec<_> = trace
            .transcript
            .iter()
            .filter(|t| t.kind == ActivityKind::System)
            .collect();
        assert_eq!(sys.len(), 1);
        assert_eq!(sys[0].label, "Task");
        assert_eq!(sys[0].text, "task-689 finished (exit 0)");
    }

    #[test]
    fn loads_claude_pwsh_and_coordinator_wrapper_trace() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let session_uuid = "cccccccc-1111-2222-3333-dddddddddddd";
        let proj = tmp.path().join("projects").join("C--repos-sensa-app");
        fs::create_dir_all(&proj).unwrap();

        let full_cmd = "$env:TWG_AGENT_DEFAULTS='1'; twg jira workitem update FWP-172 --assignee me --json";
        let lines = [
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-12-07T08:06:00.000Z",
                "message": {
                    "role": "user",
                    "content": "[SENIOR COORDINATOR CONTEXT: Claude Main]\nActive repository (cwd): C:\\repos\\sensa-app\n\nDirector Duke's message:\nassign FWP-172"
                }
            }),
            serde_json::json!({
                "type": "assistant",
                "timestamp": "2026-12-07T08:06:05.000Z",
                "message": {
                    "role": "assistant",
                    "content": [{
                        "type": "tool_use",
                        "id": "tu-ps-1",
                        "name": "PowerShell",
                        "input": { "command": full_cmd }
                    }]
                }
            }),
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-12-07T08:06:08.000Z",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "tu-ps-1",
                        "is_error": false,
                        "content": [{ "type": "text", "text": "{\"key\":\"FWP-172\",\"assignee\":\"Duke Nguyen\"}" }]
                    }]
                }
            }),
        ];
        fs::write(
            proj.join(format!("{}.jsonl", session_uuid)),
            lines
                .iter()
                .map(|l| l.to_string())
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let ps = classify_tool_action(
            "PowerShell",
            &serde_json::json!({ "command": full_cmd, "description": "Assign FWP-172" }),
        );
        assert_eq!(ps.verb, "pwsh");
        assert!(ps.file_ext.is_none());
        assert_eq!(ps.target, "Assign FWP-172");
        assert_eq!(ps.full_input.as_deref(), Some(full_cmd));

        let fallback = AgentSession {
            id: format!("managed:claude:{}", session_uuid),
            raw_id: session_uuid.to_string(),
            provider: AgentProvider::Claude,
            allow_edits: Some(true),
            auto_mode: None,
            name: "Claude Main".to_string(),
            original_name: None,
            role: "Senior Coordinator".to_string(),
            status: AgentStatus::Working,
            waiting_for: None,
            source: AgentSource::Managed,
            source_label: "Pinned Senior Lead".to_string(),
            cwd: r"C:\repos\sensa-app".to_string(),
            repo_name: "sensa-app".to_string(),
            model: None,
            pid: None,
            updated_at: "2026-12-07T08:06:08.000Z".to_string(),
            started_at: Some("2026-12-07T08:06:00.000Z".to_string()),
            current_task: "assign FWP-172".to_string(),
            last_message: None,
            streaming_text: None,
            can_receive_messages: true,
            messaging_note: None,
            inbound_policy: None,
            is_live_process: true,
            is_managed: true,
            is_meeting_only: None,
            in_meeting: false,
            zone: crate::models::AgentZone::Desk,
            handoff_target_id: None,
            handoff_label: None,
            inactive_hours: 0.0,
            recent_activity: Vec::new(),
            hierarchy: None,
            is_pinned_senior: None,
            is_historical: None,
            is_subagent: None,
            parent_agent_id: None,
            parent_raw_id: None,
            nesting_depth: None,
            subagent_type: None,
            squad_color: None,
            git_branch: None,
            step_count: None,
            recalled_from_session_id: None,
            quota_mode: None,
            current_action: None,
            tool_call_count: None,
            total_tokens: None,
            duration_ms: None,
        };

        let trace = load_agent_trace_details(TraceLoadOptions {
            provider: AgentProvider::Claude,
            raw_id: session_uuid,
            agent_id: Some(&fallback.id),
            agy_data_dir: None,
            claude_home: Some(tmp.path()),
            codex_home: None,
            fallback_session: Some(&fallback),
        })
        .expect("claude trace");

        assert_eq!(trace.initial_prompt.as_deref(), Some("assign FWP-172"));
        assert_eq!(trace.tool_calls[0].detail.as_deref(), Some(full_cmd));
        assert_eq!(
            trace.tool_calls[0].output.as_deref(),
            Some("{\"key\":\"FWP-172\",\"assignee\":\"Duke Nguyen\"}")
        );
        let tr_tool = trace
            .transcript
            .iter()
            .find(|t| t.kind == ActivityKind::Tool)
            .expect("tool entry");
        assert_eq!(tr_tool.label, "pwsh");
        assert_eq!(tr_tool.tool_input.as_deref(), Some(full_cmd));
        assert_eq!(
            tr_tool.tool_output.as_deref(),
            Some("{\"key\":\"FWP-172\",\"assignee\":\"Duke Nguyen\"}")
        );
    }
}
