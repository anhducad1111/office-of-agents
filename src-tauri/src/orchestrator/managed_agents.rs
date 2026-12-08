use crate::discovery::helpers::{
    build_tokio_command, now_iso, normalize_workspace_path, repo_name_from_path,
    resolve_executable_on_path, truncate,
};
use crate::discovery::trace_inspector::{classify_tool_action, format_tool_arg_summary};
use crate::models::{
    ActivityEntry, ActivityKind, AgentHierarchyMeta, AgentProvider, AgentSession, AgentSource,
    AgentStatus, AgentZone, QuotaAccessMode, ReasoningEffort, SpawnAgentRequest, ToolRunStatus,
};
use crate::orchestrator::cli_builder::{
    build_agy_turn_args, build_claude_turn_args, build_codex_turn_args,
    claude_session_exists_for_cwd, parse_agy_json_envelope, parse_claude_stream_line,
    AgyTurnArgsOpts, ClaudeStreamEvent, ClaudeTurnArgsOpts, CodexTurnArgsOpts,
};
use crate::orchestrator::safety_policy::SafetyPolicyGuard;
use crate::uploads::extract_attached_image_paths;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Child;
use tokio::sync::RwLock;

#[derive(Debug, Clone)]
pub enum ManagedProgressEvent {
    SessionUpdated,
    AgentOutput {
        agent_id: String,
        entry: Box<ActivityEntry>,
    },
}

#[derive(Debug, Clone)]
pub struct RegisterIdleAgentParams {
    pub id: String,
    pub raw_id: String,
    pub provider: AgentProvider,
    pub name: String,
    pub role: String,
    pub cwd: String,
    pub model: Option<String>,
    pub effort: Option<ReasoningEffort>,
    pub persona: Option<String>,
    pub allow_edits: bool,
    pub auto_mode: bool,
    pub is_meeting_only: bool,
    pub hierarchy: Option<AgentHierarchyMeta>,
    pub cli_session_id: Option<String>,
}

#[cfg(windows)]
mod win_job {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct ProcessTreeGuard {
        job: HANDLE,
    }

    // Win32 HANDLE is safe to send/drop from another thread.
    unsafe impl Send for ProcessTreeGuard {}
    unsafe impl Sync for ProcessTreeGuard {}

    impl ProcessTreeGuard {
        pub fn attach(child: &tokio::process::Child) -> Option<Self> {
            let raw_handle = child.raw_handle()?;
            unsafe {
                let job = CreateJobObjectW(null_mut(), null_mut());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &mut info as *mut _ as *mut _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(job);
                    return None;
                }
                if AssignProcessToJobObject(job, raw_handle as HANDLE) == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self { job })
            }
        }

        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.job, 1);
            }
        }
    }

    impl Drop for ProcessTreeGuard {
        fn drop(&mut self) {
            unsafe {
                TerminateJobObject(self.job, 1);
                CloseHandle(self.job);
            }
        }
    }
}

#[cfg(not(windows))]
mod win_job {
    pub struct ProcessTreeGuard {
        pid: u32,
    }

    impl ProcessTreeGuard {
        pub fn attach(child: &tokio::process::Child) -> Option<Self> {
            child.id().map(|pid| Self { pid })
        }

        pub fn terminate(&self) {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(self.pid as i32), libc::SIGTERM);
            }
            let _ = self.pid;
        }
    }

    impl Drop for ProcessTreeGuard {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

pub use win_job::ProcessTreeGuard;

#[derive(Debug, Clone)]
pub struct ManagedAgentRecord {
    pub session: AgentSession,
    pub cli_session_id: Option<String>,
    pub has_completed_cli_turn: bool,
    pub effort: Option<ReasoningEffort>,
    pub persona: Option<String>,
    pub has_pid_active: bool,
}

pub struct ManagedAgentPool {
    records: Arc<RwLock<HashMap<String, ManagedAgentRecord>>>,
    guards: Arc<RwLock<HashMap<String, Arc<ProcessTreeGuard>>>>,
    safety: Arc<SafetyPolicyGuard>,
}

impl ManagedAgentPool {
    pub fn new(safety: Arc<SafetyPolicyGuard>) -> Self {
        Self {
            records: Arc::new(RwLock::new(HashMap::new())),
            guards: Arc::new(RwLock::new(HashMap::new())),
            safety,
        }
    }

    pub async fn list_sessions(&self) -> Vec<AgentSession> {
        let guard = self.records.read().await;
        guard.values().map(|r| r.session.clone()).collect()
    }

    pub async fn get_session(&self, agent_id: &str) -> Option<AgentSession> {
        self.records
            .read()
            .await
            .get(agent_id)
            .map(|r| r.session.clone())
    }

    pub async fn register_idle_agent(&self, params: RegisterIdleAgentParams) -> AgentSession {
        let now = now_iso();
        let norm_cwd = normalize_workspace_path(&params.cwd);
        let repo_name = repo_name_from_path(&norm_cwd);
        let session = AgentSession {
            id: params.id.clone(),
            raw_id: params.raw_id,
            provider: params.provider,
            allow_edits: Some(params.allow_edits),
            auto_mode: Some(params.auto_mode),
            name: params.name,
            original_name: None,
            role: params.role,
            status: AgentStatus::Idle,
            waiting_for: None,
            source: AgentSource::Managed,
            source_label: if params
                .hierarchy
                .as_ref()
                .is_some_and(|h| h.senior_slot.is_some())
            {
                "Pinned Senior Lead".to_string()
            } else if params.is_meeting_only {
                "Meeting Specialist".to_string()
            } else {
                "Managed Agent".to_string()
            },
            cwd: norm_cwd,
            repo_name,
            model: params.model,
            pid: None,
            updated_at: now.clone(),
            started_at: Some(now),
            current_task: "Ready for instructions".to_string(),
            last_message: None,
            streaming_text: None,
            can_receive_messages: true,
            messaging_note: Some("Managed CLI worker".to_string()),
            inbound_policy: Some("managed".to_string()),
            is_live_process: true,
            is_managed: true,
            is_meeting_only: if params.is_meeting_only {
                Some(true)
            } else {
                None
            },
            in_meeting: params.is_meeting_only,
            zone: if params.is_meeting_only {
                AgentZone::Meeting
            } else {
                AgentZone::Desk
            },
            handoff_target_id: None,
            handoff_label: None,
            inactive_hours: 0.0,
            recent_activity: Vec::new(),
            is_pinned_senior: params
                .hierarchy
                .as_ref()
                .and_then(|h| h.senior_slot.map(|_| true)),
            hierarchy: params.hierarchy,
            is_historical: Some(false),
            is_subagent: None,
            parent_agent_id: None,
            parent_raw_id: None,
            nesting_depth: None,
            subagent_type: None,
            squad_color: None,
            git_branch: None,
            step_count: None,
            recalled_from_session_id: None,
            quota_mode: Some(QuotaAccessMode::ActiveAccountDispatch),
            current_action: None,
            tool_call_count: Some(0),
            total_tokens: None,
            duration_ms: None,
        };

        let mut map = self.records.write().await;
        map.insert(
            params.id,
            ManagedAgentRecord {
                session: session.clone(),
                cli_session_id: params.cli_session_id,
                has_completed_cli_turn: false,
                effort: params.effort,
                persona: params.persona,
                has_pid_active: false,
            },
        );
        session
    }

    pub async fn spawn_from_request(&self, req: &SpawnAgentRequest) -> AgentSession {
        let short_id = &uuid::Uuid::new_v4().to_string()[..8];
        let id = format!("managed:{}:{}", req.provider.as_str(), short_id);
        let cli_sid = if req.provider == AgentProvider::Claude {
            Some(uuid::Uuid::new_v4().to_string())
        } else {
            req.recalled_session_id.clone()
        };
        let tier = req.tier.unwrap_or(2);
        let hierarchy = Some(AgentHierarchyMeta {
            tier,
            senior_slot: None,
            parent_agent_id: req.parent_id.clone(),
            parent_raw_id: None,
            root_agent_id: req.parent_id.clone(),
            root_senior_id: req.parent_id.clone(),
            assigned_senior_id: req.parent_id.clone(),
            nesting_depth: if tier >= 3 { 2 } else { 1 },
            subagent_ids: None,
            subagent_count: None,
            subagent_type: None,
            resumable: true,
            resume_kind: "managed".to_string(),
        });

        self.register_idle_agent(RegisterIdleAgentParams {
            id,
            raw_id: short_id.to_string(),
            provider: req.provider,
            name: req.name.clone(),
            role: req.role.clone(),
            cwd: req.cwd.clone(),
            model: req.model.clone(),
            effort: req.effort,
            persona: req.persona.clone(),
            allow_edits: req.allow_edits.unwrap_or(true),
            auto_mode: req.auto_mode.unwrap_or(false),
            is_meeting_only: false,
            hierarchy,
            cli_session_id: cli_sid,
        })
        .await
    }

    pub async fn update_agent_fields<F>(&self, agent_id: &str, f: F) -> Option<AgentSession>
    where
        F: FnOnce(&mut ManagedAgentRecord),
    {
        let mut map = self.records.write().await;
        let rec = map.get_mut(agent_id)?;
        f(rec);
        Some(rec.session.clone())
    }

    pub async fn stop_agent(&self, agent_id: &str) -> bool {
        if let Some(guard) = self.guards.write().await.remove(agent_id) {
            guard.terminate();
        }
        let updated = self
            .update_agent_fields(agent_id, |rec| {
                rec.has_pid_active = false;
                rec.session.pid = None;
                rec.session.status = AgentStatus::Idle;
                rec.session.streaming_text = None;
                rec.session.current_action = Some("Stopped".to_string());
                rec.session.updated_at = now_iso();
            })
            .await;
        updated.is_some()
    }

    pub async fn remove_agent(&self, agent_id: &str) -> bool {
        let _ = self.stop_agent(agent_id).await;
        self.records.write().await.remove(agent_id).is_some()
    }

    pub async fn dispose_all(&self) {
        let keys: Vec<String> = self.guards.read().await.keys().cloned().collect();
        for k in keys {
            if let Some(g) = self.guards.write().await.remove(&k) {
                g.terminate();
            }
        }
        let mut map = self.records.write().await;
        for rec in map.values_mut() {
            rec.has_pid_active = false;
            rec.session.pid = None;
            if rec.session.status == AgentStatus::Working {
                rec.session.status = AgentStatus::Idle;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn run_turn<F>(
        &self,
        agent_id: &str,
        prompt: &str,
        uploads_dir: &Path,
        extra_dirs: &[String],
        dry_run: bool,
        on_progress: F,
    ) -> Result<String, String>
    where
        F: Fn(ManagedProgressEvent) + Send + Sync + 'static,
    {
        let rec_snapshot = {
            let mut map = self.records.write().await;
            let rec = map
                .get_mut(agent_id)
                .ok_or_else(|| format!("Managed agent not found: {}", agent_id))?;
            rec.session.status = AgentStatus::Working;
            rec.session.current_task = truncate(prompt, 120);
            rec.session.streaming_text = Some(String::new());
            rec.session.updated_at = now_iso();
            rec.clone()
        };
        on_progress(ManagedProgressEvent::SessionUpdated);

        if dry_run {
            let reply = format!(
                "[Dry-Run: {} ({})] Processed task cleanly in {}",
                rec_snapshot.session.name,
                rec_snapshot.session.provider.as_str(),
                rec_snapshot.session.cwd
            );
            let _ = self
                .update_agent_fields(agent_id, |rec| {
                    rec.session.status = AgentStatus::Idle;
                    rec.session.last_message = Some(reply.clone());
                    rec.session.streaming_text = None;
                    rec.session.updated_at = now_iso();
                })
                .await;
            on_progress(ManagedProgressEvent::SessionUpdated);
            return Ok(reply);
        }

        let active_working = self
            .records
            .read()
            .await
            .values()
            .filter(|r| {
                r.session.provider == rec_snapshot.session.provider
                    && r.session.status == AgentStatus::Working
                    && r.session.id != agent_id
            })
            .count();

        let now_ms = chrono::Utc::now().timestamp_millis();
        let gate = self.safety.check_dispatch_allowed(
            rec_snapshot.session.provider,
            "oauth_consumer",
            active_working,
            !rec_snapshot.has_completed_cli_turn,
            now_ms,
        );
        if !gate.allowed {
            let err = gate
                .detail
                .unwrap_or_else(|| "Dispatch blocked by safety policy".to_string());
            let _ = self
                .update_agent_fields(agent_id, |rec| {
                    rec.session.status = AgentStatus::Error;
                    rec.session.current_action = Some(err.clone());
                    rec.session.streaming_text = None;
                })
                .await;
            on_progress(ManagedProgressEvent::SessionUpdated);
            return Err(err);
        }

        self.safety
            .record_dispatch_start(rec_snapshot.session.provider, now_ms);

        let cwd = if rec_snapshot.session.cwd.trim().is_empty() {
            std::env::current_dir()
                .map(|p| normalize_workspace_path(&p.to_string_lossy()))
                .unwrap_or_else(|_| ".".to_string())
        } else {
            rec_snapshot.session.cwd.clone()
        };
        let allow_edits = rec_snapshot.session.allow_edits.unwrap_or(true);
        let auto_mode = rec_snapshot.session.auto_mode.unwrap_or(false);
        let effort_str = rec_snapshot.effort.map(|e| e.as_str().to_string());
        let image_paths = extract_attached_image_paths(prompt, uploads_dir);

        let (bin_name, args): (&str, Vec<String>) = match rec_snapshot.session.provider {
            AgentProvider::Claude => {
                let sid = rec_snapshot
                    .cli_session_id
                    .clone()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let follow_up = rec_snapshot.has_completed_cli_turn
                    && claude_session_exists_for_cwd(&sid, &cwd, None);
                let args = build_claude_turn_args(&ClaudeTurnArgsOpts {
                    prompt,
                    cwd: &cwd,
                    extra_dirs,
                    cli_session_id: &sid,
                    is_follow_up: follow_up,
                    model: rec_snapshot.session.model.as_deref(),
                    effort: effort_str.as_deref(),
                    allow_edits,
                    auto_mode,
                    output_format: "stream-json",
                });
                ("claude", args)
            }
            AgentProvider::Gemini => {
                let follow_up = rec_snapshot.has_completed_cli_turn
                    && rec_snapshot.cli_session_id.is_some();
                let args = build_agy_turn_args(&AgyTurnArgsOpts {
                    prompt,
                    cwd: &cwd,
                    cli_session_id: rec_snapshot.cli_session_id.as_deref(),
                    is_follow_up: follow_up,
                    model: rec_snapshot.session.model.as_deref(),
                    effort: effort_str.as_deref(),
                    allow_edits,
                    auto_mode,
                    output_format: "json",
                    print_timeout_sec: Some(240),
                });
                ("agy", args)
            }
            AgentProvider::Codex => {
                let follow_up = rec_snapshot.has_completed_cli_turn
                    && rec_snapshot.cli_session_id.is_some();
                let args = build_codex_turn_args(&CodexTurnArgsOpts {
                    prompt,
                    cwd: &cwd,
                    cli_session_id: rec_snapshot.cli_session_id.as_deref(),
                    is_follow_up: follow_up,
                    model: rec_snapshot.session.model.as_deref(),
                    effort: effort_str.as_deref(),
                    allow_edits,
                    auto_mode,
                    image_paths: &image_paths,
                });
                ("codex", args)
            }
        };

        let Some(bin_path) = resolve_executable_on_path(bin_name) else {
            let err = format!("{} CLI binary not found on PATH", bin_name);
            let _ = self
                .update_agent_fields(agent_id, |rec| {
                    rec.session.status = AgentStatus::Error;
                    rec.session.current_action = Some(err.clone());
                    rec.session.streaming_text = None;
                })
                .await;
            on_progress(ManagedProgressEvent::SessionUpdated);
            return Err(err);
        };

        let mut cmd = build_tokio_command(&bin_path, &args);
        if Path::new(&cwd).is_dir() {
            cmd.current_dir(&cwd);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child: Child = cmd.spawn().map_err(|e| {
            let msg = format!("Failed to spawn {}: {}", bin_name, e);
            msg
        })?;
        let pid = child.id();
        if let Some(tree_guard) = ProcessTreeGuard::attach(&child) {
            self.guards
                .write()
                .await
                .insert(agent_id.to_string(), Arc::new(tree_guard));
        }

        let _ = self
            .update_agent_fields(agent_id, |rec| {
                rec.has_pid_active = true;
                rec.session.pid = pid;
            })
            .await;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let stderr_handle = tokio::spawn(async move {
            let mut buf = String::new();
            if let Some(mut se) = stderr {
                let _ = se.read_to_string(&mut buf).await;
            }
            buf
        });

        let mut final_text = String::new();
        let mut raw_stdout = String::new();

        if rec_snapshot.session.provider == AgentProvider::Claude {
            if let Some(so) = stdout {
                let mut reader = BufReader::new(so).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    raw_stdout.push_str(&line);
                    raw_stdout.push('\n');
                    for ev in parse_claude_stream_line(&line) {
                        match ev {
                            ClaudeStreamEvent::Init { session_id, model } => {
                                let _ = self
                                    .update_agent_fields(agent_id, |rec| {
                                        rec.cli_session_id = Some(session_id);
                                        if let Some(m) = model {
                                            rec.session.model = Some(m);
                                        }
                                    })
                                    .await;
                            }
                            ClaudeStreamEvent::TextDelta { text } => {
                                final_text.push_str(&text);
                                let _ = self
                                    .update_agent_fields(agent_id, |rec| {
                                        if let Some(ref mut st) = rec.session.streaming_text {
                                            st.push_str(&text);
                                        } else {
                                            rec.session.streaming_text = Some(text);
                                        }
                                    })
                                    .await;
                                on_progress(ManagedProgressEvent::SessionUpdated);
                            }
                            ClaudeStreamEvent::ToolUse { id, name, input } => {
                                let cls = classify_tool_action(&name, &input);
                                let summary = format_tool_arg_summary(&name, &input);
                                let entry = ActivityEntry {
                                    id: format!("tool-{}", id),
                                    timestamp: now_iso(),
                                    kind: ActivityKind::Tool,
                                    label: cls.verb.clone(),
                                    text: if summary.is_empty() {
                                        cls.target.clone()
                                    } else {
                                        summary.clone()
                                    },
                                    tool_call_id: Some(id),
                                    tool_input: cls.full_input,
                                    tool_output: None,
                                    tool_status: Some(ToolRunStatus::Running),
                                    file_ext: cls.file_ext,
                                };
                                let _ = self
                                    .update_agent_fields(agent_id, |rec| {
                                        rec.session.current_action =
                                            Some(format!("{} {}", entry.label, entry.text));
                                        let next_cnt =
                                            rec.session.tool_call_count.unwrap_or(0) + 1;
                                        rec.session.tool_call_count = Some(next_cnt);
                                        rec.session.recent_activity.push(entry.clone());
                                        if rec.session.recent_activity.len() > 24 {
                                            rec.session.recent_activity.remove(0);
                                        }
                                    })
                                    .await;
                                on_progress(ManagedProgressEvent::AgentOutput {
                                    agent_id: agent_id.to_string(),
                                    entry: Box::new(entry),
                                });
                            }
                            ClaudeStreamEvent::ToolResult {
                                tool_use_id,
                                is_error,
                                output,
                            } => {
                                let _ = self
                                    .update_agent_fields(agent_id, |rec| {
                                        for act in rec.session.recent_activity.iter_mut().rev() {
                                            if act.tool_call_id.as_deref() == Some(&tool_use_id) {
                                                act.tool_status = Some(if is_error {
                                                    ToolRunStatus::Error
                                                } else {
                                                    ToolRunStatus::Done
                                                });
                                                act.tool_output = output;
                                                break;
                                            }
                                        }
                                    })
                                    .await;
                                on_progress(ManagedProgressEvent::SessionUpdated);
                            }
                            ClaudeStreamEvent::AssistantText { text, .. } => {
                                if final_text.is_empty() {
                                    final_text = text;
                                }
                            }
                            ClaudeStreamEvent::Result { text, session_id, .. } => {
                                if !text.trim().is_empty() {
                                    final_text = text;
                                }
                                if let Some(sid) = session_id {
                                    let _ = self
                                        .update_agent_fields(agent_id, |rec| {
                                            rec.cli_session_id = Some(sid);
                                        })
                                        .await;
                                }
                            }
                        }
                    }
                }
            }
        } else if let Some(mut so) = stdout {
            let _ = so.read_to_string(&mut raw_stdout).await;
            if rec_snapshot.session.provider == AgentProvider::Gemini {
                let env = parse_agy_json_envelope(&raw_stdout);
                if let Some(cid) = env.conversation_id {
                    let _ = self
                        .update_agent_fields(agent_id, |rec| {
                            rec.cli_session_id = Some(cid);
                        })
                        .await;
                }
                final_text = env
                    .response
                    .unwrap_or_else(|| raw_stdout.trim().to_string());
            } else {
                final_text = raw_stdout.trim().to_string();
            }
        }

        let status = child.wait().await;
        let stderr_text = stderr_handle.await.unwrap_or_default();
        self.guards.write().await.remove(agent_id);

        let exit_code = status.as_ref().map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
        let combined_err = format!("{}\n{}", stderr_text, raw_stdout);
        let _ = self.safety.inspect_output_for_abuse_or_rate_limit(
            rec_snapshot.session.provider,
            &combined_err,
            exit_code,
            chrono::Utc::now().timestamp_millis(),
        );

        let ok = status.as_ref().is_ok_and(|s| s.success());
        let reply = final_text.trim().to_string();

        let _ = self
            .update_agent_fields(agent_id, |rec| {
                rec.has_pid_active = false;
                rec.session.pid = None;
                rec.session.streaming_text = None;
                rec.session.updated_at = now_iso();
                if ok {
                    rec.has_completed_cli_turn = true;
                    rec.session.status = AgentStatus::Idle;
                    rec.session.current_action = None;
                    if !reply.is_empty() {
                        rec.session.last_message = Some(reply.clone());
                    }
                } else {
                    rec.session.status = AgentStatus::Error;
                    rec.session.current_action = Some(format!(
                        "Failed (exit {}): {}",
                        exit_code,
                        truncate(&stderr_text, 120)
                    ));
                }
            })
            .await;
        on_progress(ManagedProgressEvent::SessionUpdated);

        if ok {
            Ok(reply)
        } else {
            Err(if !stderr_text.trim().is_empty() {
                stderr_text.trim().to_string()
            } else {
                format!("Managed CLI exited with status {}", exit_code)
            })
        }
    }
}

pub fn default_uploads_path(data_dir: &Path) -> PathBuf {
    data_dir.join("uploads")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn process_tree_guard_kills_spawned_child_on_drop() {
        let mut cmd = if cfg!(windows) {
            let mut c = tokio::process::Command::new("cmd.exe");
            c.args(["/d", "/c", "ping -n 30 127.0.0.1 >NUL"]);
            #[cfg(windows)]
            c.creation_flags(0x0800_0000);
            c
        } else {
            let mut c = tokio::process::Command::new("sleep");
            c.arg("30");
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let mut child = cmd.spawn().expect("spawn sleep/ping");
        let guard = ProcessTreeGuard::attach(&child).expect("attach process tree guard");
        guard.terminate();
        drop(guard);

        let waited = tokio::time::timeout(std::time::Duration::from_secs(5), child.wait())
            .await
            .expect("process should terminate promptly after job object close")
            .expect("wait status");
        assert!(!waited.success() || waited.code().is_some());
    }
}
