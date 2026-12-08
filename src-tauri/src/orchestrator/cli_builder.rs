use crate::discovery::claude_adapter::resolve_claude_home;
use crate::discovery::helpers::{normalize_workspace_path, workspace_path_key};
use crate::discovery::model_catalog::resolve_agy_model_args;
use crate::discovery::trace_inspector::extract_tool_result_text;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::Path;

pub fn sanitize_cli_model_arg(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if matches!(
        lower.as_str(),
        "default" | "auto" | "claude-code-cli" | "codex-cli" | "antigravity"
    ) {
        return None;
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn claude_project_slug(cwd: &str) -> String {
    let norm = normalize_workspace_path(cwd);
    norm.replace([':', '/', '\\'], "-")
}

pub fn claude_session_exists_for_cwd(
    session_id: &str,
    cwd: &str,
    override_claude_home: Option<&Path>,
) -> bool {
    let sid = session_id.trim();
    if sid.is_empty() {
        return false;
    }
    let projects_dir = resolve_claude_home(override_claude_home).join("projects");
    if !projects_dir.is_dir() {
        return false;
    }

    let slug = claude_project_slug(cwd);
    let exact = projects_dir.join(&slug).join(format!("{}.jsonl", sid));
    if exact.is_file() {
        return true;
    }

    let slug_lower = slug.to_lowercase();
    if let Ok(entries) = fs::read_dir(&projects_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                if name.to_lowercase() == slug_lower && p.join(format!("{}.jsonl", sid)).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone)]
pub struct ClaudeTurnArgsOpts<'a> {
    pub prompt: &'a str,
    pub cwd: &'a str,
    pub extra_dirs: &'a [String],
    pub cli_session_id: &'a str,
    pub is_follow_up: bool,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub allow_edits: bool,
    pub auto_mode: bool,
    pub output_format: &'a str,
}

pub fn build_claude_turn_args(opts: &ClaudeTurnArgsOpts<'_>) -> Vec<String> {
    let mut args = Vec::new();
    if opts.is_follow_up {
        args.push("--resume".to_string());
        args.push(opts.cli_session_id.to_string());
    } else {
        args.push("--session-id".to_string());
        args.push(opts.cli_session_id.to_string());
    }

    args.push("-p".to_string());
    args.push(opts.prompt.to_string());

    let fmt = if opts.output_format.trim().is_empty() {
        "stream-json"
    } else {
        opts.output_format.trim()
    };
    args.push("--output-format".to_string());
    args.push(fmt.to_string());
    if fmt == "stream-json" {
        args.push("--verbose".to_string());
        args.push("--include-partial-messages".to_string());
    }

    let perm_mode = if opts.allow_edits && opts.auto_mode {
        "auto"
    } else if opts.allow_edits {
        "acceptEdits"
    } else {
        "plan"
    };
    args.push("--permission-mode".to_string());
    args.push(perm_mode.to_string());
    args.push("--permission-prompts".to_string());
    args.push("none".to_string());

    let mut seen_dirs = HashSet::new();
    let norm_cwd = normalize_workspace_path(opts.cwd);
    if !norm_cwd.is_empty() && seen_dirs.insert(workspace_path_key(&norm_cwd)) {
        args.push("--add-dir".to_string());
        args.push(norm_cwd);
    }
    for d in opts.extra_dirs {
        let norm_d = normalize_workspace_path(d);
        if !norm_d.is_empty() && seen_dirs.insert(workspace_path_key(&norm_d)) {
            args.push("--add-dir".to_string());
            args.push(norm_d);
        }
    }

    let clean_model = sanitize_cli_model_arg(opts.model);
    if let Some(ref m) = clean_model {
        args.push("--model".to_string());
        args.push(m.clone());
    }

    let is_haiku = clean_model
        .as_deref()
        .is_some_and(|m| m.to_lowercase().contains("haiku"));
    if !is_haiku {
        if let Some(eff) = opts.effort.map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--effort".to_string());
            args.push(eff.to_lowercase());
        }
    }

    args
}

#[derive(Debug, Clone)]
pub struct AgyTurnArgsOpts<'a> {
    pub prompt: &'a str,
    pub cwd: &'a str,
    pub cli_session_id: Option<&'a str>,
    pub is_follow_up: bool,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub allow_edits: bool,
    pub auto_mode: bool,
    pub output_format: &'a str,
    pub print_timeout_sec: Option<u32>,
}

pub fn build_agy_turn_args(opts: &AgyTurnArgsOpts<'_>) -> Vec<String> {
    let mut args = vec![
        "--mode".to_string(),
        if opts.auto_mode { "auto" } else { "ask" }.to_string(),
    ];

    if opts.is_follow_up {
        if let Some(cid) = opts.cli_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--conversation".to_string());
            args.push(cid.to_string());
        }
    }

    let norm_cwd = normalize_workspace_path(opts.cwd);
    if !norm_cwd.is_empty() {
        args.push("--add-dir".to_string());
        args.push(norm_cwd);
    }

    let fmt = if opts.output_format.trim().is_empty() {
        "json"
    } else {
        opts.output_format.trim()
    };
    args.push("--output-format".to_string());
    args.push(fmt.to_string());

    if let Some(secs) = opts.print_timeout_sec {
        args.push("--print-timeout".to_string());
        args.push(format!("{}s", secs.max(10)));
    }

    let clean_model = sanitize_cli_model_arg(opts.model);
    args.extend(resolve_agy_model_args(clean_model.as_deref(), opts.effort));

    args.push("-p".to_string());
    args.push(opts.prompt.to_string());
    args
}

#[derive(Debug, Clone)]
pub struct CodexTurnArgsOpts<'a> {
    pub prompt: &'a str,
    pub cwd: &'a str,
    pub cli_session_id: Option<&'a str>,
    pub is_follow_up: bool,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub allow_edits: bool,
    pub auto_mode: bool,
    pub image_paths: &'a [String],
}

pub fn build_codex_turn_args(opts: &CodexTurnArgsOpts<'_>) -> Vec<String> {
    let mut args = vec!["exec".to_string(), "--skip-git-repo-check".to_string()];

    // Mutual exclusion: `--approve-for-me` vs sandbox flags
    if opts.auto_mode && opts.allow_edits {
        args.push("--approve-for-me".to_string());
    } else if opts.allow_edits {
        args.push("-c".to_string());
        args.push("sandbox_mode=\"workspace-write\"".to_string());
    } else {
        args.push("-c".to_string());
        args.push("sandbox_mode=\"read-only\"".to_string());
    }

    if let Some(m) = sanitize_cli_model_arg(opts.model) {
        args.push("--model".to_string());
        args.push(m);
    }

    if let Some(eff) = opts.effort.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-c".to_string());
        args.push(format!("model_reasoning_effort=\"{}\"", eff.to_lowercase()));
    }

    let norm_cwd = normalize_workspace_path(opts.cwd);
    if !norm_cwd.is_empty() {
        args.push("-C".to_string());
        args.push(norm_cwd);
    }

    if opts.is_follow_up {
        if let Some(sid) = opts.cli_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            args.push("resume".to_string());
            args.push(sid.to_string());
            args.push(opts.prompt.to_string());
            return args;
        }
    }

    for img in opts.image_paths {
        let trimmed = img.trim();
        if !trimmed.is_empty() {
            args.push("-i".to_string());
            args.push(trimmed.to_string());
        }
    }

    args.push(opts.prompt.to_string());
    args
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClaudeStreamEvent {
    Init {
        session_id: String,
        model: Option<String>,
    },
    TextDelta {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        is_error: bool,
        output: Option<String>,
    },
    AssistantText {
        text: String,
        model: Option<String>,
    },
    Result {
        text: String,
        session_id: Option<String>,
        is_error: bool,
    },
}

pub fn parse_claude_stream_line(line: &str) -> Vec<ClaudeStreamEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };

    let mut events = Vec::new();
    let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");

    match msg_type {
        "system" => {
            if val.get("subtype").and_then(|v| v.as_str()) == Some("init") {
                if let Some(sid) = val.get("session_id").and_then(|v| v.as_str()) {
                    events.push(ClaudeStreamEvent::Init {
                        session_id: sid.to_string(),
                        model: val
                            .get("model")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                    });
                }
            }
        }
        "stream_event" => {
            if let Some(ev) = val.get("event") {
                if ev.get("type").and_then(|v| v.as_str()) == Some("content_block_delta") {
                    if let Some(delta) = ev.get("delta") {
                        if delta.get("type").and_then(|v| v.as_str()) == Some("text_delta") {
                            if let Some(txt) = delta.get("text").and_then(|v| v.as_str()) {
                                events.push(ClaudeStreamEvent::TextDelta {
                                    text: txt.to_string(),
                                });
                            }
                        }
                    }
                }
            }
        }
        "assistant" => {
            if let Some(msg) = val.get("message") {
                let model = msg
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                if let Some(arr) = msg.get("content").and_then(|v| v.as_array()) {
                    for block in arr {
                        let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if btype == "tool_use" {
                            let id = block
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let name = block
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string();
                            let input = block.get("input").cloned().unwrap_or(Value::Null);
                            events.push(ClaudeStreamEvent::ToolUse { id, name, input });
                        } else if btype == "text" {
                            if let Some(txt) = block.get("text").and_then(|v| v.as_str()) {
                                if !txt.is_empty() {
                                    events.push(ClaudeStreamEvent::AssistantText {
                                        text: txt.to_string(),
                                        model: model.clone(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        "user" => {
            if let Some(arr) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                for block in arr {
                    if block.get("type").and_then(|v| v.as_str()) == Some("tool_result") {
                        let tool_use_id = block
                            .get("tool_use_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let is_error = block
                            .get("is_error")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let extracted = extract_tool_result_text(block.get("content"));
                        events.push(ClaudeStreamEvent::ToolResult {
                            tool_use_id,
                            is_error,
                            output: if extracted.is_empty() {
                                None
                            } else {
                                Some(extracted)
                            },
                        });
                    }
                }
            }
        }
        "result" => {
            let text = val
                .get("result")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let session_id = val
                .get("session_id")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let is_error = val
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            events.push(ClaudeStreamEvent::Result {
                text,
                session_id,
                is_error,
            });
        }
        _ => {}
    }

    events
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgyJsonEnvelope {
    pub parsed: bool,
    pub conversation_id: Option<String>,
    pub response: Option<String>,
    pub status: Option<String>,
}

pub fn parse_agy_json_envelope(raw: &str) -> AgyJsonEnvelope {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return AgyJsonEnvelope {
            parsed: false,
            conversation_id: None,
            response: None,
            status: None,
        };
    }

    for candidate in std::iter::once(trimmed).chain(trimmed.lines().rev().map(str::trim)) {
        if !candidate.starts_with('{') {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(candidate) {
            if val.is_object() {
                return AgyJsonEnvelope {
                    parsed: true,
                    conversation_id: val
                        .get("conversation_id")
                        .or_else(|| val.get("conversationId"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    response: val
                        .get("response")
                        .or_else(|| val.get("text"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    status: val
                        .get("status")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                };
            }
        }
    }

    AgyJsonEnvelope {
        parsed: false,
        conversation_id: None,
        response: Some(trimmed.to_string()),
        status: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_cli_model_arg_rejects_placeholders() {
        assert_eq!(sanitize_cli_model_arg(Some("Claude Code CLI")), None);
        assert_eq!(sanitize_cli_model_arg(Some("Antigravity / Gemini")), None);
        assert_eq!(sanitize_cli_model_arg(Some("Codex CLI")), None);
        assert_eq!(sanitize_cli_model_arg(Some("Default")), None);
        assert_eq!(sanitize_cli_model_arg(Some("invalid model name")), None);
        assert_eq!(
            sanitize_cli_model_arg(Some("claude-sonnet-4-6")).as_deref(),
            Some("claude-sonnet-4-6")
        );
        assert_eq!(sanitize_cli_model_arg(Some("sonnet")).as_deref(), Some("sonnet"));
        assert_eq!(
            sanitize_cli_model_arg(Some("gemini-4-neon-high")).as_deref(),
            Some("gemini-4-neon-high")
        );
    }

    #[test]
    fn claude_turn_args_and_slug_parity() {
        let uuid = "7785ab42-d833-466a-b52d-82a46685326b";
        let first = build_claude_turn_args(&ClaudeTurnArgsOpts {
            prompt: "Check build health",
            cwd: r"C:\repos\sensa-app",
            extra_dirs: &[
                r"C:\repos\sensa-app".to_string(),
                r"C:\data\uploads".to_string(),
            ],
            cli_session_id: uuid,
            is_follow_up: false,
            model: Some("Claude Code CLI"),
            effort: Some("medium"),
            allow_edits: true,
            auto_mode: true,
            output_format: "stream-json",
        });
        assert!(first.contains(&"--session-id".to_string()));
        assert!(!first.contains(&"--resume".to_string()));
        assert!(!first.contains(&"--model".to_string()));
        assert!(first.contains(&"--verbose".to_string()));
        assert!(first.contains(&"--include-partial-messages".to_string()));

        let follow = build_claude_turn_args(&ClaudeTurnArgsOpts {
            prompt: "Continue",
            cwd: r"C:\repos\sensa-app",
            extra_dirs: &[],
            cli_session_id: uuid,
            is_follow_up: true,
            model: Some("claude-haiku-4-5"),
            effort: Some("high"),
            allow_edits: true,
            auto_mode: false,
            output_format: "text",
        });
        assert_eq!(follow[0], "--resume");
        assert_eq!(follow[1], uuid);
        assert!(!follow.contains(&"--effort".to_string()));

        assert_eq!(claude_project_slug(r"C:\repos\sensa-app\"), "C--repos-sensa-app");
        assert_eq!(claude_project_slug("/Users/duke/work"), "-Users-duke-work");

        let tmp = tempfile::tempdir().expect("tempdir");
        let pdir = tmp.path().join("projects").join("c--repos-sensa-app");
        fs::create_dir_all(&pdir).unwrap();
        let existing = "11111111-2222-3333-4444-555555555555";
        fs::write(pdir.join(format!("{}.jsonl", existing)), "{}\n").unwrap();
        assert!(claude_session_exists_for_cwd(
            existing,
            r"C:\repos\sensa-app",
            Some(tmp.path())
        ));
        assert!(!claude_session_exists_for_cwd(
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            r"C:\repos\sensa-app",
            Some(tmp.path())
        ));
    }

    #[test]
    fn agy_and_codex_turn_args_enforce_safety_and_mutual_exclusion() {
        let agy = build_agy_turn_args(&AgyTurnArgsOpts {
            prompt: "Summarize today",
            cwd: r"C:\repos\sensa-app",
            cli_session_id: None,
            is_follow_up: false,
            model: None,
            effort: None,
            allow_edits: true,
            auto_mode: true,
            output_format: "json",
            print_timeout_sec: Some(90),
        });
        assert!(!agy.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(agy.windows(2).any(|w| w == ["--mode", "auto"]));
        assert!(agy.windows(2).any(|w| w == ["--print-timeout", "90s"]));

        let codex_auto = build_codex_turn_args(&CodexTurnArgsOpts {
            prompt: "Continue",
            cwd: r"C:\repos\personal",
            cli_session_id: Some("thread-123"),
            is_follow_up: true,
            model: None,
            effort: None,
            allow_edits: true,
            auto_mode: true,
            image_paths: &[],
        });
        let approve_pos = codex_auto.iter().position(|x| x == "--approve-for-me").unwrap();
        let resume_pos = codex_auto.iter().position(|x| x == "resume").unwrap();
        assert!(approve_pos < resume_pos);
        assert!(!codex_auto.iter().any(|x| x.contains("sandbox_mode")));

        let codex_ro = build_codex_turn_args(&CodexTurnArgsOpts {
            prompt: "Describe screenshot",
            cwd: r"C:\repos\personal",
            cli_session_id: None,
            is_follow_up: false,
            model: None,
            effort: None,
            allow_edits: false,
            auto_mode: false,
            image_paths: &[r"C:\data\uploads\img-1.png".to_string()],
        });
        assert!(!codex_ro.contains(&"--approve-for-me".to_string()));
        assert!(codex_ro.contains(&"sandbox_mode=\"read-only\"".to_string()));
        assert!(codex_ro
            .windows(2)
            .any(|w| w == ["-i", r"C:\data\uploads\img-1.png"]));
    }

    #[test]
    fn parse_stream_and_agy_envelope_decode_correctly() {
        let init = parse_claude_stream_line(
            r#"{"type":"system","subtype":"init","session_id":"sess-123","model":"claude-sonnet-4-6"}"#,
        );
        assert_eq!(
            init,
            vec![ClaudeStreamEvent::Init {
                session_id: "sess-123".into(),
                model: Some("claude-sonnet-4-6".into())
            }]
        );

        let tr = parse_claude_stream_line(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu-2","is_error":false,"content":[{"type":"text","text":"FWP-172 assigned"}]}]}}"#,
        );
        assert_eq!(
            tr,
            vec![ClaudeStreamEvent::ToolResult {
                tool_use_id: "tu-2".into(),
                is_error: false,
                output: Some("FWP-172 assigned".into()),
            }]
        );

        let env = parse_agy_json_envelope(
            "CLI preamble\n{\"conversation_id\":\"conv-888\",\"response\":\"Done\",\"status\":\"completed\"}",
        );
        assert!(env.parsed);
        assert_eq!(env.conversation_id.as_deref(), Some("conv-888"));
        assert_eq!(env.response.as_deref(), Some("Done"));
    }
}
