use crate::discovery::helpers::{build_tokio_command, normalize_workspace_path, resolve_executable_on_path};
use crate::models::{AgentProvider, AgentSession, DispatchRequest, DispatchResult};
use crate::orchestrator::cli_builder::{
    build_agy_turn_args, build_claude_turn_args, build_codex_turn_args,
    claude_session_exists_for_cwd, parse_agy_json_envelope, parse_claude_stream_line,
    AgyTurnArgsOpts, ClaudeStreamEvent, ClaudeTurnArgsOpts, CodexTurnArgsOpts,
};
use crate::uploads::extract_attached_image_paths;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::time::timeout;

pub async fn dispatch_to_external_agent(
    target: &AgentSession,
    req: &DispatchRequest,
    uploads_dir: &Path,
    extra_dirs: &[String],
) -> DispatchResult {
    if req.dry_run.unwrap_or(false) {
        return DispatchResult {
            ok: true,
            agent_id: target.id.clone(),
            status: "dispatched".to_string(),
            reply: Some(format!(
                "[Dry-Run] Delivered message to {} ({}) in {}",
                target.name,
                target.provider.as_str(),
                target.cwd
            )),
            msg_id: Some(format!("dry-{}", uuid::Uuid::new_v4())),
            queued_item: None,
            detail: Some("Dry-run external dispatch simulated cleanly".to_string()),
            inbound_policy: None,
        };
    }

    let timeout_secs = req.wait_seconds.unwrap_or(180.0).clamp(15.0, 600.0);
    let cwd = if target.cwd.trim().is_empty() {
        std::env::current_dir()
            .map(|p| normalize_workspace_path(&p.to_string_lossy()))
            .unwrap_or_else(|_| ".".to_string())
    } else {
        target.cwd.clone()
    };

    let image_paths = extract_attached_image_paths(&req.message, uploads_dir);
    let allow_edits = target.allow_edits.unwrap_or(true);
    let auto_mode = target.auto_mode.unwrap_or(false);

    match target.provider {
        AgentProvider::Claude => {
            let Some(bin) = resolve_executable_on_path("claude") else {
                return fail_dispatch(&target.id, "Claude CLI binary not found on PATH");
            };
            let is_follow_up = claude_session_exists_for_cwd(&target.raw_id, &cwd, None);
            let args = build_claude_turn_args(&ClaudeTurnArgsOpts {
                prompt: &req.message,
                cwd: &cwd,
                extra_dirs,
                cli_session_id: &target.raw_id,
                is_follow_up,
                model: target.model.as_deref(),
                effort: None,
                allow_edits,
                auto_mode,
                output_format: "stream-json",
            });
            run_one_shot_cli(&bin, &args, &cwd, timeout_secs, AgentProvider::Claude, &target.id)
                .await
        }
        AgentProvider::Gemini => {
            let Some(bin) = resolve_executable_on_path("agy") else {
                return fail_dispatch(&target.id, "Antigravity (agy) CLI binary not found on PATH");
            };
            let args = build_agy_turn_args(&AgyTurnArgsOpts {
                prompt: &req.message,
                cwd: &cwd,
                cli_session_id: if target.raw_id.is_empty() {
                    None
                } else {
                    Some(&target.raw_id)
                },
                is_follow_up: !target.raw_id.is_empty(),
                model: target.model.as_deref(),
                effort: None,
                allow_edits,
                auto_mode,
                output_format: "json",
                print_timeout_sec: Some(timeout_secs as u32),
            });
            run_one_shot_cli(&bin, &args, &cwd, timeout_secs, AgentProvider::Gemini, &target.id)
                .await
        }
        AgentProvider::Codex => {
            let Some(bin) = resolve_executable_on_path("codex") else {
                return fail_dispatch(&target.id, "Codex CLI binary not found on PATH");
            };
            let args = build_codex_turn_args(&CodexTurnArgsOpts {
                prompt: &req.message,
                cwd: &cwd,
                cli_session_id: if target.raw_id.is_empty() {
                    None
                } else {
                    Some(&target.raw_id)
                },
                is_follow_up: !target.raw_id.is_empty(),
                model: target.model.as_deref(),
                effort: None,
                allow_edits,
                auto_mode,
                image_paths: &image_paths,
            });
            run_one_shot_cli(&bin, &args, &cwd, timeout_secs, AgentProvider::Codex, &target.id)
                .await
        }
    }
}

async fn run_one_shot_cli(
    bin: &Path,
    args: &[String],
    cwd: &str,
    timeout_secs: f64,
    provider: AgentProvider,
    agent_id: &str,
) -> DispatchResult {
    let mut cmd = build_tokio_command(bin, args);
    if !cwd.is_empty() && Path::new(cwd).is_dir() {
        cmd.current_dir(cwd);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let fut = cmd.output();
    match timeout(Duration::from_secs_f64(timeout_secs), fut).await {
        Ok(Ok(out)) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            let reply_text = match provider {
                AgentProvider::Claude => extract_claude_reply(&stdout),
                AgentProvider::Gemini => parse_agy_json_envelope(&stdout)
                    .response
                    .unwrap_or_else(|| stdout.trim().to_string()),
                AgentProvider::Codex => stdout.trim().to_string(),
            };

            if out.status.success() {
                DispatchResult {
                    ok: true,
                    agent_id: agent_id.to_string(),
                    status: "completed".to_string(),
                    reply: if reply_text.is_empty() {
                        None
                    } else {
                        Some(reply_text)
                    },
                    msg_id: Some(uuid::Uuid::new_v4().to_string()),
                    queued_item: None,
                    detail: None,
                    inbound_policy: None,
                }
            } else {
                let err_detail = if !stderr.trim().is_empty() {
                    stderr.trim().to_string()
                } else {
                    format!("Process exited with code {}", out.status.code().unwrap_or(-1))
                };
                fail_dispatch(agent_id, &err_detail)
            }
        }
        Ok(Err(e)) => fail_dispatch(agent_id, &format!("Failed to spawn CLI process: {}", e)),
        Err(_) => fail_dispatch(agent_id, "External CLI dispatch timed out"),
    }
}

fn extract_claude_reply(stdout: &str) -> String {
    let mut final_result: Option<String> = None;
    let mut assistant_chunks = Vec::new();
    for line in stdout.lines() {
        for ev in parse_claude_stream_line(line) {
            match ev {
                ClaudeStreamEvent::AssistantText { text, .. } => assistant_chunks.push(text),
                ClaudeStreamEvent::Result { text, .. } if !text.trim().is_empty() => {
                    final_result = Some(text);
                }
                _ => {}
            }
        }
    }
    final_result.unwrap_or_else(|| {
        if assistant_chunks.is_empty() {
            stdout.trim().to_string()
        } else {
            assistant_chunks.join("\n")
        }
    })
}

fn fail_dispatch(agent_id: &str, detail: &str) -> DispatchResult {
    DispatchResult {
        ok: false,
        agent_id: agent_id.to_string(),
        status: "failed".to_string(),
        reply: None,
        msg_id: None,
        queued_item: None,
        detail: Some(detail.to_string()),
        inbound_policy: None,
    }
}
