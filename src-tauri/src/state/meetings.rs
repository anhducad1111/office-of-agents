use crate::discovery::helpers::{
    normalize_workspace_path, now_iso, repo_name_from_path, truncate,
};
use crate::models::{
    AgentProvider, AgentZone, DispatchRequest, MeetingExecutionState, MeetingExecutionStep,
    MeetingExecutionStepProgress, MeetingMessage, MeetingMode, MeetingParticipantSummary,
    MeetingPlannedAction, MeetingRoleSpec, MeetingSession, ServerWsEvent,
};
use crate::orchestrator::managed_agents::RegisterIdleAgentParams;
use crate::state::room_store::RoomStore;
use std::collections::HashMap;
use std::fs;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub enum MeetingError {
    AlreadyActive(String),
    NotFound(String),
    BadInput(String),
}

impl std::fmt::Display for MeetingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MeetingError::AlreadyActive(m)
            | MeetingError::NotFound(m)
            | MeetingError::BadInput(m) => f.write_str(m),
        }
    }
}

pub struct StartMeetingParams {
    pub mode: MeetingMode,
    pub topic: String,
    pub agenda: String,
    pub cwd: Option<String>,
    pub roles: Option<Vec<MeetingRoleSpec>>,
    pub participant_ids: Vec<String>,
    pub role_assignments: HashMap<String, String>,
    pub auto_start_round: Option<bool>,
    pub dry_run: bool,
}

pub struct BroadcastParams {
    pub message: String,
    pub target_ids: Option<Vec<String>>,
    pub dry_run: bool,
    pub expect_reply: bool,
}

pub struct RoundtableParams {
    pub message: Option<String>,
    pub target_ids: Option<Vec<String>>,
    pub rounds: Option<u32>,
    pub dry_run: bool,
}

pub struct ExecuteMeetingParams {
    pub agent_order: Option<Vec<String>>,
    pub step_prompts: Option<HashMap<String, String>>,
    pub note: Option<String>,
    pub allow_edits: Option<bool>,
    pub dry_run: bool,
}

impl RoomStore {
    pub async fn start_meeting(&self, params: StartMeetingParams) -> Result<MeetingSession, MeetingError> {
        {
            let g = self.inner.read().await;
            if g.meeting.is_some() {
                return Err(MeetingError::AlreadyActive(
                    "A meeting is already in progress. End the current meeting first.".to_string(),
                ));
            }
        }

        let resolved_cwd = params
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_workspace_path)
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| normalize_workspace_path(&p.to_string_lossy()))
                    .unwrap_or_else(|_| ".".to_string())
            });
        let repo_name = repo_name_from_path(&resolved_cwd);

        let mut participant_ids = params.participant_ids.clone();
        let mut role_assignments = params.role_assignments.clone();

        if let Some(specs) = params.roles {
            for (idx, spec) in specs.into_iter().enumerate() {
                let short = &uuid::Uuid::new_v4().to_string()[..8];
                let id = format!("managed:{}:meet-{}", spec.provider.as_str(), short);
                let cli_sid = if spec.provider == AgentProvider::Claude {
                    Some(uuid::Uuid::new_v4().to_string())
                } else {
                    None
                };
                let display_name = spec
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{} {}", spec.role, idx + 1));

                let created = self
                    .pool
                    .register_idle_agent(RegisterIdleAgentParams {
                        id: id.clone(),
                        raw_id: format!("meet-{}", short),
                        provider: spec.provider,
                        name: display_name,
                        role: spec.role.clone(),
                        cwd: resolved_cwd.clone(),
                        model: spec.model.clone(),
                        effort: spec.effort,
                        persona: spec.persona.clone(),
                        allow_edits: false,
                        auto_mode: false,
                        is_meeting_only: true,
                        hierarchy: None,
                        cli_session_id: cli_sid,
                    })
                    .await;

                role_assignments.insert(created.id.clone(), spec.role);
                participant_ids.push(created.id);
            }
        } else {
            // Pull existing selected participants to Meeting zone if any
            for pid in &participant_ids {
                let _ = self
                    .pool
                    .update_agent_fields(pid, |rec| {
                        rec.session.in_meeting = true;
                        rec.session.zone = AgentZone::Meeting;
                    })
                    .await;
            }
        }

        if participant_ids.is_empty() {
            return Err(MeetingError::BadInput(
                "At least one meeting participant or role is required".to_string(),
            ));
        }

        let topic = if params.topic.trim().is_empty() {
            "Engineering Solution Meeting".to_string()
        } else {
            params.topic.trim().to_string()
        };
        let now = now_iso();
        let welcome = MeetingMessage {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: now.clone(),
            sender_id: "system".to_string(),
            sender_name: "Meeting Host".to_string(),
            provider: None,
            role: None,
            content: format!("Opened {} meeting on \"{}\".", mode_label(params.mode), topic),
            mentions: None,
            kind: Some("system".to_string()),
            round: None,
            execution_step: None,
            delivery_status: None,
            detail: None,
        };

        let meeting = MeetingSession {
            id: uuid::Uuid::new_v4().to_string(),
            active: true,
            mode: params.mode,
            topic,
            agenda: params.agenda,
            cwd: Some(resolved_cwd),
            repo_name: Some(repo_name),
            started_at: now,
            ended_at: None,
            participant_ids,
            muted_ids: Some(Vec::new()),
            role_assignments,
            messages: vec![welcome],
            round_count: Some(0),
            roundtable_running: Some(false),
            execution: None,
            active_speaker_id: None,
            pending_replies: None,
            conclusion: None,
            note_file_path: None,
            participant_summary: None,
        };

        self.inner.write().await.meeting = Some(meeting.clone());
        self.save_state().await;
        self.emit_snapshot().await;
        Ok(meeting)
    }

    pub async fn update_meeting_participants(
        &self,
        participant_ids: Vec<String>,
    ) -> Option<MeetingSession> {
        let updated = {
            let mut g = self.inner.write().await;
            let m = g.meeting.as_mut()?;
            m.participant_ids = participant_ids;
            m.clone()
        };
        self.save_state().await;
        self.emit_snapshot().await;
        Some(updated)
    }

    pub async fn toggle_mute_participant(&self, agent_id: &str) -> Option<MeetingSession> {
        let updated = {
            let mut g = self.inner.write().await;
            let m = g.meeting.as_mut()?;
            let muted = m.muted_ids.get_or_insert_with(Vec::new);
            if let Some(pos) = muted.iter().position(|id| id == agent_id) {
                muted.remove(pos);
            } else {
                muted.push(agent_id.to_string());
            }
            m.clone()
        };
        self.save_state().await;
        self.emit_snapshot().await;
        Some(updated)
    }

    pub async fn append_meeting_message(&self, msg: MeetingMessage) {
        {
            let mut g = self.inner.write().await;
            if let Some(ref mut m) = g.meeting {
                m.messages.push(msg.clone());
            }
        }
        self.ws_hub.publish(ServerWsEvent::MeetingMessage(msg)).await;
    }

    pub async fn broadcast_to_meeting(
        self: &Arc<Self>,
        params: BroadcastParams,
    ) -> Result<serde_json::Value, MeetingError> {
        let meeting = {
            self.inner
                .read()
                .await
                .meeting
                .clone()
                .ok_or_else(|| MeetingError::NotFound("No active meeting".to_string()))?
        };
        let (director_name, unmuted_ids) = {
            let g = self.inner.read().await;
            let muted = meeting.muted_ids.clone().unwrap_or_default();
            let base = params.target_ids.unwrap_or_else(|| meeting.participant_ids.clone());
            let filtered: Vec<String> = base
                .into_iter()
                .filter(|id| !muted.contains(id))
                .collect();
            (g.director_name.clone(), filtered)
        };

        self.append_meeting_message(MeetingMessage {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: now_iso(),
            sender_id: "user".to_string(),
            sender_name: director_name,
            provider: None,
            role: Some("Director".to_string()),
            content: params.message.clone(),
            mentions: None,
            kind: Some("chat".to_string()),
            round: None,
            execution_step: None,
            delivery_status: Some("delivered".to_string()),
            detail: None,
        })
        .await;

        let mut dispatches = Vec::new();
        for aid in unmuted_ids {
            let agent = self.get_agent(&aid).await;
            let res = self
                .dispatch_message(&DispatchRequest {
                    agent_id: aid.clone(),
                    message: format!("[Meeting: {}]\n{}", meeting.topic, params.message),
                    dry_run: Some(params.dry_run),
                    expect_reply: Some(params.expect_reply),
                    wait_seconds: None,
                })
                .await;
            if let Some(ref reply) = res.reply {
                self.append_meeting_message(MeetingMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    timestamp: now_iso(),
                    sender_id: aid.clone(),
                    sender_name: agent.as_ref().map(|a| a.name.clone()).unwrap_or_else(|| aid.clone()),
                    provider: agent.as_ref().map(|a| a.provider),
                    role: agent.as_ref().map(|a| a.role.clone()),
                    content: reply.clone(),
                    mentions: None,
                    kind: Some("chat".to_string()),
                    round: None,
                    execution_step: None,
                    delivery_status: Some("replied".to_string()),
                    detail: None,
                })
                .await;
            }
            dispatches.push(res);
        }

        self.save_state().await;
        self.emit_snapshot().await;
        Ok(serde_json::json!({ "dispatches": dispatches }))
    }

    pub async fn start_meeting_roundtable(
        self: &Arc<Self>,
        params: RoundtableParams,
    ) -> Result<serde_json::Value, MeetingError> {
        let meeting = {
            self.inner
                .read()
                .await
                .meeting
                .clone()
                .ok_or_else(|| MeetingError::NotFound("No active meeting".to_string()))?
        };
        let directive = params
            .message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Share concise status and recommendations.")
            .to_string();

        let abort_tok = CancellationToken::new();
        let (director_name, next_round) = {
            let mut g = self.inner.write().await;
            if let Some(ref mut m) = g.meeting {
                let r = m.round_count.unwrap_or(0) + 1;
                m.round_count = Some(r);
                m.roundtable_running = Some(true);
                g.roundtable_abort = Some(abort_tok.clone());
                (g.director_name.clone(), r)
            } else {
                return Err(MeetingError::NotFound("No active meeting".to_string()));
            }
        };

        self.append_meeting_message(MeetingMessage {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: now_iso(),
            sender_id: "user".to_string(),
            sender_name: director_name,
            provider: None,
            role: Some("Director".to_string()),
            content: directive.clone(),
            mentions: None,
            kind: Some("chat".to_string()),
            round: Some(next_round),
            execution_step: None,
            delivery_status: Some("delivered".to_string()),
            detail: None,
        })
        .await;

        let all_agents = self.get_agents().await;
        let muted = meeting.muted_ids.unwrap_or_default();
        let base_ids = params.target_ids.unwrap_or(meeting.participant_ids);

        // Route strictly to @mentioned participant(s) when explicit @mention matches a name
        let directive_lower = directive.to_lowercase();
        let mentioned: Vec<String> = base_ids
            .iter()
            .filter(|id| !muted.contains(id))
            .filter(|id| {
                all_agents
                    .iter()
                    .find(|a| &a.id == *id)
                    .is_some_and(|a| directive_lower.contains(&format!("@{}", a.name.to_lowercase())))
            })
            .cloned()
            .collect();

        let speakers: Vec<String> = if mentioned.is_empty() {
            base_ids.into_iter().filter(|id| !muted.contains(id)).collect()
        } else {
            mentioned
        };

        let rounds = params.rounds.unwrap_or(1).clamp(1, 3);
        for _ in 0..rounds {
            for sp_id in &speakers {
                if abort_tok.is_cancelled() {
                    break;
                }
                let agent = self.get_agent(sp_id).await;
                {
                    let mut g = self.inner.write().await;
                    if let Some(ref mut m) = g.meeting {
                        m.active_speaker_id = Some(sp_id.clone());
                    }
                }
                let res = self
                    .dispatch_message(&DispatchRequest {
                        agent_id: sp_id.clone(),
                        message: format!(
                            "[Roundtable #{} — Topic: {}]\n{}",
                            next_round, meeting.topic, directive
                        ),
                        dry_run: Some(params.dry_run),
                        expect_reply: Some(true),
                        wait_seconds: None,
                    })
                    .await;
                let text = res.reply.unwrap_or_else(|| {
                    format!(
                        "[{}] No response ({})",
                        agent.as_ref().map(|a| a.name.as_str()).unwrap_or(sp_id),
                        res.detail.unwrap_or_default()
                    )
                });
                self.append_meeting_message(MeetingMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    timestamp: now_iso(),
                    sender_id: sp_id.clone(),
                    sender_name: agent.as_ref().map(|a| a.name.clone()).unwrap_or_else(|| sp_id.clone()),
                    provider: agent.as_ref().map(|a| a.provider),
                    role: agent.as_ref().map(|a| a.role.clone()),
                    content: text,
                    mentions: None,
                    kind: Some("chat".to_string()),
                    round: Some(next_round),
                    execution_step: None,
                    delivery_status: Some("replied".to_string()),
                    detail: None,
                })
                .await;
            }
        }

        {
            let mut g = self.inner.write().await;
            if let Some(ref mut m) = g.meeting {
                m.roundtable_running = Some(false);
                m.active_speaker_id = None;
            }
            g.roundtable_abort = None;
        }
        self.save_state().await;
        self.emit_snapshot().await;
        Ok(serde_json::json!({ "ok": true, "round": next_round }))
    }

    pub async fn stop_meeting_roundtable(&self) -> bool {
        let tok_opt = {
            let mut g = self.inner.write().await;
            if let Some(ref mut m) = g.meeting {
                m.roundtable_running = Some(false);
                m.active_speaker_id = None;
            }
            g.roundtable_abort.take()
        };
        if let Some(tok) = tok_opt {
            tok.cancel();
            self.emit_snapshot().await;
            true
        } else {
            false
        }
    }

    pub async fn start_meeting_execution(
        self: &Arc<Self>,
        params: ExecuteMeetingParams,
    ) -> Result<serde_json::Value, MeetingError> {
        let meeting = {
            self.inner
                .read()
                .await
                .meeting
                .clone()
                .ok_or_else(|| MeetingError::NotFound("No active meeting".to_string()))?
        };
        let muted = meeting.muted_ids.clone().unwrap_or_default();
        let ordered_ids: Vec<String> = params
            .agent_order
            .unwrap_or_else(|| meeting.participant_ids.clone())
            .into_iter()
            .filter(|id| !muted.contains(id))
            .collect();

        let all_agents = self.get_agents().await;
        let step_prompts = params.step_prompts.unwrap_or_default();
        let mut steps = Vec::new();
        for (idx, aid) in ordered_ids.iter().enumerate() {
            let ag = all_agents.iter().find(|a| &a.id == aid);
            let role = meeting
                .role_assignments
                .get(aid)
                .cloned()
                .or_else(|| ag.map(|a| a.role.clone()))
                .unwrap_or_else(|| "Engineer".to_string());
            steps.push(MeetingExecutionStep {
                agent_id: aid.clone(),
                agent_name: ag.map(|a| a.name.clone()).unwrap_or_else(|| aid.clone()),
                role,
                provider: ag.map(|a| a.provider).unwrap_or(AgentProvider::Claude),
                order: (idx + 1) as u32,
                status: "pending".to_string(),
                custom_prompt: step_prompts.get(aid).cloned(),
                started_at: None,
                completed_at: None,
                summary: None,
            });
        }

        let abort_tok = CancellationToken::new();
        let allow_edits = params.allow_edits.unwrap_or(false);
        let exec_state = MeetingExecutionState {
            running: true,
            started_at: now_iso(),
            completed_at: None,
            current_step_index: 0,
            allow_edits,
            steps: steps.clone(),
        };
        {
            let mut g = self.inner.write().await;
            if let Some(ref mut m) = g.meeting {
                m.execution = Some(exec_state);
            }
            g.execution_abort = Some(abort_tok.clone());
        }
        self.emit_snapshot().await;

        let total = steps.len() as u32;
        for (idx, step) in steps.iter().enumerate() {
            if abort_tok.is_cancelled() {
                break;
            }
            let _ = self
                .pool
                .update_agent_fields(&step.agent_id, |rec| {
                    rec.session.allow_edits = Some(allow_edits);
                })
                .await;

            {
                let mut g = self.inner.write().await;
                if let Some(ref mut ex) = g.meeting.as_mut().and_then(|m| m.execution.as_mut()) {
                    ex.current_step_index = idx as i32;
                    if let Some(s) = ex.steps.get_mut(idx) {
                        s.status = "running".to_string();
                        s.started_at = Some(now_iso());
                    }
                }
            }

            let step_prompt = step
                .custom_prompt
                .clone()
                .unwrap_or_else(|| {
                    params
                        .note
                        .clone()
                        .unwrap_or_else(|| format!("Execute {} action items for {}", step.role, meeting.topic))
                });

            let res = self
                .dispatch_message(&DispatchRequest {
                    agent_id: step.agent_id.clone(),
                    message: step_prompt,
                    dry_run: Some(params.dry_run),
                    expect_reply: Some(true),
                    wait_seconds: None,
                })
                .await;

            let summary_text = res
                .reply
                .clone()
                .unwrap_or_else(|| res.detail.clone().unwrap_or_else(|| "Completed".to_string()));
            let final_status = if res.ok { "done" } else { "failed" };

            {
                let mut g = self.inner.write().await;
                if let Some(ref mut ex) = g.meeting.as_mut().and_then(|m| m.execution.as_mut()) {
                    if let Some(s) = ex.steps.get_mut(idx) {
                        s.status = final_status.to_string();
                        s.completed_at = Some(now_iso());
                        s.summary = Some(truncate(&summary_text, 400));
                    }
                }
            }

            self.append_meeting_message(MeetingMessage {
                id: uuid::Uuid::new_v4().to_string(),
                timestamp: now_iso(),
                sender_id: step.agent_id.clone(),
                sender_name: step.agent_name.clone(),
                provider: Some(step.provider),
                role: Some(step.role.clone()),
                content: summary_text,
                mentions: None,
                kind: Some("execution".to_string()),
                round: None,
                execution_step: Some(MeetingExecutionStepProgress {
                    index: (idx + 1) as u32,
                    total,
                    status: final_status.to_string(),
                }),
                delivery_status: Some("replied".to_string()),
                detail: None,
            })
            .await;
        }

        {
            let mut g = self.inner.write().await;
            if let Some(ref mut ex) = g.meeting.as_mut().and_then(|m| m.execution.as_mut()) {
                ex.running = false;
                ex.completed_at = Some(now_iso());
            }
            g.execution_abort = None;
        }
        self.save_state().await;
        self.emit_snapshot().await;
        Ok(serde_json::json!({ "ok": true, "steps": total }))
    }

    pub async fn stop_meeting_execution(&self) -> bool {
        let tok_opt = {
            let mut g = self.inner.write().await;
            if let Some(ref mut ex) = g.meeting.as_mut().and_then(|m| m.execution.as_mut()) {
                ex.running = false;
            }
            g.execution_abort.take()
        };
        if let Some(tok) = tok_opt {
            tok.cancel();
            self.emit_snapshot().await;
            true
        } else {
            false
        }
    }

    pub async fn skip_execution_step(&self, agent_id: &str) -> Result<serde_json::Value, MeetingError> {
        {
            let mut g = self.inner.write().await;
            let ex = g
                .meeting
                .as_mut()
                .and_then(|m| m.execution.as_mut())
                .ok_or_else(|| MeetingError::NotFound("No active meeting execution".to_string()))?;
            let step = ex
                .steps
                .iter_mut()
                .find(|s| s.agent_id == agent_id)
                .ok_or_else(|| MeetingError::NotFound("Execution step not found".to_string()))?;
            step.status = "skipped".to_string();
            step.completed_at = Some(now_iso());
        }
        self.save_state().await;
        self.emit_snapshot().await;
        Ok(serde_json::json!({ "ok": true }))
    }

    pub async fn retry_execution_step(
        self: &Arc<Self>,
        agent_id: &str,
        custom_prompt: Option<String>,
        _allow_edits: Option<bool>,
        dry_run: bool,
    ) -> Result<serde_json::Value, MeetingError> {
        let (step, total, topic) = {
            let mut g = self.inner.write().await;
            let m = g
                .meeting
                .as_mut()
                .ok_or_else(|| MeetingError::NotFound("No active meeting".to_string()))?;
            let topic = m.topic.clone();
            let ex = m
                .execution
                .as_mut()
                .ok_or_else(|| MeetingError::NotFound("No active meeting execution".to_string()))?;
            let total = ex.steps.len() as u32;
            let step = ex
                .steps
                .iter_mut()
                .find(|s| s.agent_id == agent_id)
                .ok_or_else(|| MeetingError::NotFound("Execution step not found".to_string()))?;
            if let Some(cp) = custom_prompt {
                step.custom_prompt = Some(cp);
            }
            step.status = "running".to_string();
            step.started_at = Some(now_iso());
            (step.clone(), total, topic)
        };

        let prompt = step
            .custom_prompt
            .clone()
            .unwrap_or_else(|| format!("Retry {} step for {}", step.role, topic));
        let res = self
            .dispatch_message(&DispatchRequest {
                agent_id: step.agent_id.clone(),
                message: prompt,
                dry_run: Some(dry_run),
                expect_reply: Some(true),
                wait_seconds: None,
            })
            .await;

        let summary_text = res
            .reply
            .unwrap_or_else(|| res.detail.unwrap_or_else(|| "Retried".to_string()));
        let status_str = if res.ok { "done" } else { "failed" };

        {
            let mut g = self.inner.write().await;
            if let Some(ref mut ex) = g.meeting.as_mut().and_then(|m| m.execution.as_mut()) {
                if let Some(s) = ex.steps.iter_mut().find(|s| s.agent_id == agent_id) {
                    s.status = status_str.to_string();
                    s.completed_at = Some(now_iso());
                    s.summary = Some(truncate(&summary_text, 400));
                }
            }
        }

        self.append_meeting_message(MeetingMessage {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: now_iso(),
            sender_id: step.agent_id.clone(),
            sender_name: step.agent_name,
            provider: Some(step.provider),
            role: Some(step.role),
            content: summary_text,
            mentions: None,
            kind: Some("execution".to_string()),
            round: None,
            execution_step: Some(MeetingExecutionStepProgress {
                index: step.order,
                total,
                status: status_str.to_string(),
            }),
            delivery_status: Some("replied".to_string()),
            detail: None,
        })
        .await;

        self.save_state().await;
        self.emit_snapshot().await;
        Ok(serde_json::json!({ "ok": true }))
    }

    pub async fn generate_meeting_planned_actions(&self) -> Vec<MeetingPlannedAction> {
        let all_agents = self.get_agents().await;
        let g = self.inner.read().await;
        let Some(ref m) = g.meeting else {
            return Vec::new();
        };
        let muted = m.muted_ids.clone().unwrap_or_default();
        let mut actions = Vec::new();
        for (idx, aid) in m
            .participant_ids
            .iter()
            .filter(|id| !muted.contains(id))
            .enumerate()
        {
            let ag = all_agents.iter().find(|a| &a.id == aid);
            let last_msg = m
                .messages
                .iter()
                .rev()
                .find(|msg| &msg.sender_id == aid && msg.kind.as_deref() != Some("system"));
            let role = m
                .role_assignments
                .get(aid)
                .cloned()
                .or_else(|| ag.map(|a| a.role.clone()))
                .unwrap_or_else(|| "Engineer".to_string());
            actions.push(MeetingPlannedAction {
                agent_id: aid.clone(),
                agent_name: ag.map(|a| a.name.clone()).unwrap_or_else(|| aid.clone()),
                role: role.clone(),
                provider: ag.map(|a| a.provider).unwrap_or(AgentProvider::Claude),
                order: (idx + 1) as u32,
                summary: last_msg
                    .map(|lm| truncate(&lm.content, 160))
                    .unwrap_or_else(|| format!("Execute {} responsibilities for {}", role, m.topic)),
                has_spoken: last_msg.is_some(),
            });
        }
        actions
    }

    pub async fn generate_meeting_conclusion_draft(&self) -> String {
        let g = self.inner.read().await;
        let Some(ref m) = g.meeting else {
            return String::new();
        };
        let recent_points: Vec<String> = m
            .messages
            .iter()
            .filter(|msg| msg.sender_id != "system")
            .rev()
            .take(5)
            .map(|msg| format!("- {}: {}", msg.sender_name, truncate(&msg.content, 140)))
            .collect();
        format!(
            "Meeting Conclusion — {}\n{}",
            m.topic,
            recent_points.into_iter().rev().collect::<Vec<_>>().join("\n")
        )
    }

    pub async fn end_meeting(&self, conclusion: Option<&str>) -> Option<MeetingSession> {
        let agents_before = self.get_agents().await;
        let (mut ended, notes_dir) = {
            let mut g = self.inner.write().await;
            let mut m = g.meeting.take()?;
            m.active = false;
            m.roundtable_running = Some(false);
            m.active_speaker_id = None;
            m.ended_at = Some(now_iso());
            let clean_concl = conclusion
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Concluded meeting on {}", m.topic));
            m.conclusion = Some(clean_concl.clone());

            let summary: Vec<MeetingParticipantSummary> = m
                .participant_ids
                .iter()
                .map(|pid| {
                    let ag = agents_before.iter().find(|a| &a.id == pid);
                    MeetingParticipantSummary {
                        name: ag.map(|a| a.name.clone()).unwrap_or_else(|| pid.clone()),
                        role: m
                            .role_assignments
                            .get(pid)
                            .cloned()
                            .or_else(|| ag.map(|a| a.role.clone()))
                            .unwrap_or_else(|| "Participant".to_string()),
                        provider: ag.map(|a| a.provider).unwrap_or(AgentProvider::Claude),
                    }
                })
                .collect();
            m.participant_summary = Some(summary);

            let notes_dir = self
                .persistence
                .lock()
                .map(|p| p.notes_dir().to_path_buf())
                .unwrap_or_else(|_| self.data_dir.join("meeting-notes"));
            (m, notes_dir)
        };

        // Write Markdown meeting notes cleanly
        let _ = fs::create_dir_all(&notes_dir);
        let note_file = notes_dir.join(format!(
            "meeting-{}.md",
            &ended.id[..ended.id.len().min(8)]
        ));
        let md = format!(
            "# {}\n\n- Started: {}\n- Ended: {}\n\n## Conclusion\n\n{}\n",
            ended.topic,
            ended.started_at,
            ended.ended_at.as_deref().unwrap_or(""),
            ended.conclusion.as_deref().unwrap_or("")
        );
        if fs::write(&note_file, md).is_ok() {
            ended.note_file_path = Some(note_file.to_string_lossy().to_string());
        }

        // Move meeting-only participants to Rest Lounge (never wipe them!)
        for pid in &ended.participant_ids {
            let _ = self
                .pool
                .update_agent_fields(pid, |rec| {
                    rec.session.in_meeting = false;
                    rec.session.zone = if rec.session.is_meeting_only == Some(true) {
                        AgentZone::Rest
                    } else if rec.session.status == crate::models::AgentStatus::Working
                        || rec.session.is_pinned_senior == Some(true)
                    {
                        AgentZone::Desk
                    } else {
                        AgentZone::Rest
                    };
                })
                .await;
        }

        {
            let mut g = self.inner.write().await;
            if let Some(pos) = g.meeting_history.iter().position(|h| h.id == ended.id) {
                g.meeting_history[pos] = ended.clone();
            } else {
                g.meeting_history.insert(0, ended.clone());
            }
        }
        self.save_state().await;
        self.emit_snapshot().await;
        Some(ended)
    }

    pub async fn resume_meeting(&self, meeting_id: &str) -> Result<MeetingSession, MeetingError> {
        let mut restored = {
            let mut g = self.inner.write().await;
            if g.meeting.is_some() {
                return Err(MeetingError::AlreadyActive(
                    "A meeting is already in progress.".to_string(),
                ));
            }
            let pos = g
                .meeting_history
                .iter()
                .position(|h| h.id == meeting_id)
                .ok_or_else(|| MeetingError::NotFound("Historical meeting not found".to_string()))?;
            g.meeting_history.remove(pos)
        };

        restored.active = true;
        restored.ended_at = None;
        restored.messages.push(MeetingMessage {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: now_iso(),
            sender_id: "system".to_string(),
            sender_name: "Meeting Host".to_string(),
            provider: None,
            role: None,
            content: "Resumed meeting session.".to_string(),
            mentions: None,
            kind: Some("system".to_string()),
            round: None,
            execution_step: None,
            delivery_status: None,
            detail: None,
        });

        for pid in &restored.participant_ids {
            let _ = self
                .pool
                .update_agent_fields(pid, |rec| {
                    rec.session.in_meeting = true;
                    rec.session.zone = AgentZone::Meeting;
                })
                .await;
        }

        self.inner.write().await.meeting = Some(restored.clone());
        self.save_state().await;
        self.emit_snapshot().await;
        Ok(restored)
    }

    pub async fn delete_meeting_record(&self, meeting_id: &str) -> bool {
        let removed = {
            let mut g = self.inner.write().await;
            let before = g.meeting_history.len();
            g.meeting_history.retain(|m| m.id != meeting_id);
            g.meeting_history.len() < before
        };
        if removed {
            self.save_state().await;
            self.emit_snapshot().await;
        }
        removed
    }
}

fn mode_label(mode: MeetingMode) -> &'static str {
    match mode {
        MeetingMode::Scrum => "Scrum",
        MeetingMode::Planning => "Planning",
        MeetingMode::Review => "Review",
        MeetingMode::Broadcast => "Broadcast",
    }
}
