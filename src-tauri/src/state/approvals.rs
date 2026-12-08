use crate::discovery::helpers::now_iso;
use crate::models::{
    AgentSession, DelegateTaskRequest, PendingOrchestrationApproval, ResumeMiddleRequest,
    SpawnAgentRequest,
};
use crate::orchestrator::senior_prompt::{
    parse_senior_orchestration_actions, SeniorOrchestrationAction,
};
use crate::state::room_store::RoomStore;
use std::sync::Arc;

pub struct ApproveOrchestrationResult {
    pub ok: bool,
    pub agent: Option<AgentSession>,
    pub detail: String,
}

impl RoomStore {
    pub async fn enqueue_senior_orchestration_for_approval(
        &self,
        senior_agent_id: &str,
        reply: &str,
    ) -> Vec<PendingOrchestrationApproval> {
        let parsed = parse_senior_orchestration_actions(reply);
        if parsed.actions.is_empty() {
            return Vec::new();
        }
        let senior = self.get_agent(senior_agent_id).await;
        let senior_name = senior
            .as_ref()
            .map(|s| s.name.clone())
            .unwrap_or_else(|| "Senior".to_string());
        let senior_cwd = senior
            .as_ref()
            .map(|s| s.cwd.clone())
            .unwrap_or_else(|| ".".to_string());
        let senior_provider = senior
            .as_ref()
            .map(|s| s.provider)
            .unwrap_or(crate::models::AgentProvider::Claude);

        let mut added = Vec::new();
        let now = now_iso();

        for act in parsed.actions {
            let item = match act {
                SeniorOrchestrationAction::SpawnMiddle {
                    provider,
                    name,
                    role,
                    cwd,
                    allow_edits,
                    prompt,
                    model,
                } => PendingOrchestrationApproval {
                    id: uuid::Uuid::new_v4().to_string(),
                    senior_agent_id: senior_agent_id.to_string(),
                    senior_name: senior_name.clone(),
                    action: "spawn_middle".to_string(),
                    provider,
                    name,
                    role,
                    raw_id: None,
                    cwd: cwd.unwrap_or_else(|| senior_cwd.clone()),
                    model,
                    allow_edits: allow_edits.unwrap_or(false),
                    prompt,
                    created_at: now.clone(),
                    status: "pending".to_string(),
                    decision_note: None,
                },
                SeniorOrchestrationAction::ResumeMiddle {
                    provider,
                    raw_id,
                    prompt,
                    cwd,
                    allow_edits,
                } => PendingOrchestrationApproval {
                    id: uuid::Uuid::new_v4().to_string(),
                    senior_agent_id: senior_agent_id.to_string(),
                    senior_name: senior_name.clone(),
                    action: "resume_middle".to_string(),
                    provider,
                    name: None,
                    role: Some("Middle Executor".to_string()),
                    raw_id: Some(raw_id),
                    cwd: cwd.unwrap_or_else(|| senior_cwd.clone()),
                    model: None,
                    allow_edits: allow_edits.unwrap_or(false),
                    prompt,
                    created_at: now.clone(),
                    status: "pending".to_string(),
                    decision_note: None,
                },
                SeniorOrchestrationAction::Delegate {
                    to_agent_id,
                    title,
                    prompt,
                    allow_edits,
                } => PendingOrchestrationApproval {
                    id: uuid::Uuid::new_v4().to_string(),
                    senior_agent_id: senior_agent_id.to_string(),
                    senior_name: senior_name.clone(),
                    action: "delegate".to_string(),
                    provider: senior_provider,
                    name: title,
                    role: None,
                    raw_id: Some(to_agent_id),
                    cwd: senior_cwd.clone(),
                    model: None,
                    allow_edits: allow_edits.unwrap_or(false),
                    prompt,
                    created_at: now.clone(),
                    status: "pending".to_string(),
                    decision_note: None,
                },
            };
            added.push(item);
        }

        if !added.is_empty() {
            {
                let mut g = self.inner.write().await;
                g.pending_approvals.extend(added.clone());
            }
            self.emit_snapshot().await;
        }
        added
    }

    pub async fn approve_orchestration(
        self: &Arc<Self>,
        approval_id: &str,
    ) -> ApproveOrchestrationResult {
        let approval_opt = {
            let mut g = self.inner.write().await;
            let pos = g
                .pending_approvals
                .iter()
                .position(|a| a.id == approval_id);
            pos.map(|idx| g.pending_approvals.remove(idx))
        };

        let Some(approval) = approval_opt else {
            return ApproveOrchestrationResult {
                ok: false,
                agent: None,
                detail: "Pending approval not found".to_string(),
            };
        };

        let res = match approval.action.as_str() {
            "spawn_middle" => {
                let agent = self
                    .spawn_managed_agent(&SpawnAgentRequest {
                        provider: approval.provider,
                        name: approval
                            .name
                            .clone()
                            .unwrap_or_else(|| "Middle Worker".to_string()),
                        role: approval
                            .role
                            .clone()
                            .unwrap_or_else(|| "Specialist".to_string()),
                        cwd: approval.cwd.clone(),
                        prompt: approval.prompt.clone(),
                        model: approval.model.clone(),
                        effort: None,
                        persona: None,
                        launch_mode: Some("managed".to_string()),
                        allow_edits: Some(approval.allow_edits),
                        auto_mode: Some(false),
                        tier: Some(2),
                        parent_id: Some(approval.senior_agent_id.clone()),
                        recalled_session_id: None,
                    })
                    .await;
                ApproveOrchestrationResult {
                    ok: true,
                    detail: format!("Approved and spawned {}", agent.name),
                    agent: Some(agent),
                }
            }
            "resume_middle" => {
                let raw_id = approval.raw_id.clone().unwrap_or_default();
                let out = self
                    .resume_middle_session(&ResumeMiddleRequest {
                        provider: approval.provider,
                        raw_id,
                        prompt: Some(approval.prompt.clone()),
                        cwd: Some(approval.cwd.clone()),
                        assigned_senior_id: Some(approval.senior_agent_id.clone()),
                        transport: Some("cli".to_string()),
                        allow_edits: Some(approval.allow_edits),
                        auto_mode: Some(false),
                        model: approval.model.clone(),
                        effort: None,
                        target_tier: Some(2),
                        parent_agent_id: Some(approval.senior_agent_id.clone()),
                        dry_run: Some(false),
                    })
                    .await;
                ApproveOrchestrationResult {
                    ok: out.ok,
                    agent: out.agent,
                    detail: out
                        .detail
                        .unwrap_or_else(|| "Executed resume_middle approval".to_string()),
                }
            }
            "delegate" => {
                let to_id = approval.raw_id.clone().unwrap_or_default();
                let out = self
                    .delegate_task(&DelegateTaskRequest {
                        from_agent_id: Some(approval.senior_agent_id.clone()),
                        to_agent_id: to_id,
                        title: approval.name.clone(),
                        prompt: approval.prompt.clone(),
                        cwd: Some(approval.cwd.clone()),
                        attach_history_ids: None,
                        allow_edits: Some(approval.allow_edits),
                        auto_mode: Some(false),
                        expect_reply: Some(false),
                        wait_seconds: None,
                        dry_run: Some(false),
                    })
                    .await;
                ApproveOrchestrationResult {
                    ok: out.ok,
                    agent: None,
                    detail: out
                        .detail
                        .unwrap_or_else(|| "Delegation started".to_string()),
                }
            }
            other => ApproveOrchestrationResult {
                ok: false,
                agent: None,
                detail: format!("Unknown orchestration action: {}", other),
            },
        };

        self.emit_snapshot().await;
        res
    }

    pub async fn reject_orchestration(&self, approval_id: &str, _note: Option<&str>) -> bool {
        let removed = {
            let mut g = self.inner.write().await;
            let before = g.pending_approvals.len();
            g.pending_approvals.retain(|a| a.id != approval_id);
            g.pending_approvals.len() < before
        };
        if removed {
            self.emit_snapshot().await;
        }
        removed
    }
}
