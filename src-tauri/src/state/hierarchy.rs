use crate::discovery::account_probe::probe_active_accounts;
use crate::discovery::helpers::{normalize_workspace_path, now_iso, truncate};
use crate::models::{
    ActiveAccountIdentity, AgentHierarchyMeta, AgentProvider, AgentSession, AgentStatus, AgentZone,
    DelegateTaskRequest, DelegationAssignment, DelegationStatus, DispatchRequest, DispatchResult,
    HandoffPulse, PinnedSeniorBinding, QuotaAccessMode, ReasoningEffort, ResumedMiddleEntry,
    ResumeMiddleRequest, SeniorSlot, ServerWsEvent,
};
use crate::orchestrator::cli_builder::{claude_session_exists_for_cwd, sanitize_cli_model_arg};
use crate::orchestrator::managed_agents::RegisterIdleAgentParams;
use crate::state::room_store::{director_slug, RoomStore};
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorInfo {
    pub id: String,
    pub name: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeniorHierarchySlotNode {
    pub slot: SeniorSlot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<PinnedSeniorBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentSession>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyTreeResponse {
    pub director: DirectorInfo,
    pub seniors: Vec<SeniorHierarchySlotNode>,
    pub middle: Vec<AgentSession>,
    pub juniors: Vec<AgentSession>,
    pub unassigned_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaGateResult {
    pub ok: bool,
    pub quota_mode: QuotaAccessMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<ActiveAccountIdentity>,
}

pub struct PinSeniorParams {
    pub slot: SeniorSlot,
    pub agent_id: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub effort: Option<ReasoningEffort>,
    pub cli_session_id: Option<String>,
    pub auto_resume_on_boot: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinSeniorResult {
    pub binding: PinnedSeniorBinding,
    pub agent: AgentSession,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeMiddleResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentSession>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<DispatchResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateTaskResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment: Option<DelegationAssignment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<DispatchResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl RoomStore {
    pub async fn assert_quota_dispatch_gate(
        &self,
        provider: AgentProvider,
        dry_run: bool,
    ) -> QuotaGateResult {
        if dry_run {
            return QuotaGateResult {
                ok: true,
                quota_mode: QuotaAccessMode::LocalReadOnly,
                detail: None,
                account: None,
            };
        }
        let accounts = self.get_active_accounts(true).await;
        let account = match provider {
            AgentProvider::Claude => accounts.claude,
            AgentProvider::Codex => accounts.codex,
            AgentProvider::Gemini => accounts.gemini,
        };
        if !account.dispatch_ready {
            let detail = account.detail.clone();
            return QuotaGateResult {
                ok: false,
                quota_mode: QuotaAccessMode::LocalReadOnly,
                detail: Some(detail),
                account: Some(account),
            };
        }
        QuotaGateResult {
            ok: true,
            quota_mode: QuotaAccessMode::ActiveAccountDispatch,
            detail: None,
            account: Some(account),
        }
    }

    pub async fn get_hierarchy_tree(&self) -> HierarchyTreeResponse {
        let agents = self.get_agents().await;
        let g = self.inner.read().await;
        let seniors = [SeniorSlot::ClaudeMain, SeniorSlot::AgyMain]
            .into_iter()
            .map(|slot| {
                let binding = g.pinned_seniors.get(slot.as_str()).cloned();
                let agent = binding
                    .as_ref()
                    .and_then(|b| agents.iter().find(|a| a.id == b.agent_id).cloned());
                SeniorHierarchySlotNode {
                    slot,
                    binding,
                    agent,
                }
            })
            .collect();

        let middle: Vec<AgentSession> = agents
            .iter()
            .filter(|a| a.hierarchy.as_ref().is_some_and(|h| h.tier == 2))
            .cloned()
            .collect();
        let juniors: Vec<AgentSession> = agents
            .iter()
            .filter(|a| a.hierarchy.as_ref().is_some_and(|h| h.tier == 3))
            .cloned()
            .collect();
        let unassigned_count = middle
            .iter()
            .filter(|m| {
                m.hierarchy
                    .as_ref()
                    .is_none_or(|h| h.assigned_senior_id.is_none())
            })
            .count();

        HierarchyTreeResponse {
            director: DirectorInfo {
                id: format!("director:{}", director_slug(&g.director_name)),
                name: g.director_name.clone(),
                role: "Director".to_string(),
            },
            seniors,
            middle,
            juniors,
            unassigned_count,
        }
    }

    pub async fn pin_senior(&self, params: PinSeniorParams) -> PinSeniorResult {
        let provider = match params.slot {
            SeniorSlot::ClaudeMain => AgentProvider::Claude,
            SeniorSlot::AgyMain => AgentProvider::Gemini,
        };
        let display_name = match params.slot {
            SeniorSlot::ClaudeMain => "Claude Main",
            SeniorSlot::AgyMain => "AGY Main",
        };
        let default_cwd = std::env::current_dir()
            .map(|p| normalize_workspace_path(&p.to_string_lossy()))
            .unwrap_or_else(|_| ".".to_string());
        let cwd = params
            .cwd
            .as_deref()
            .filter(|c| !c.trim().is_empty() && Path::new(c).exists())
            .map(normalize_workspace_path)
            .unwrap_or(default_cwd);

        let agent_id = params
            .agent_id
            .clone()
            .unwrap_or_else(|| format!("managed:{}:senior-{}", provider.as_str(), params.slot.as_str()));

        let mut existing = self.get_agent(&agent_id).await;
        if existing.is_none() {
            let sid = if provider == AgentProvider::Claude {
                params
                    .cli_session_id
                    .clone()
                    .or_else(|| Some(uuid::Uuid::new_v4().to_string()))
            } else {
                params.cli_session_id.clone()
            };
            let created = self
                .pool
                .register_idle_agent(RegisterIdleAgentParams {
                    id: agent_id.clone(),
                    raw_id: format!("senior-{}", params.slot.as_str()),
                    provider,
                    name: display_name.to_string(),
                    role: "Senior Coordinator".to_string(),
                    cwd: cwd.clone(),
                    model: params.model.clone(),
                    effort: params.effort,
                    persona: None,
                    allow_edits: true,
                    auto_mode: true,
                    is_meeting_only: false,
                    hierarchy: Some(AgentHierarchyMeta {
                        tier: 1,
                        senior_slot: Some(params.slot),
                        parent_agent_id: None,
                        parent_raw_id: None,
                        root_agent_id: Some(agent_id.clone()),
                        root_senior_id: Some(agent_id.clone()),
                        assigned_senior_id: Some(agent_id.clone()),
                        nesting_depth: 0,
                        subagent_ids: None,
                        subagent_count: None,
                        subagent_type: None,
                        resumable: true,
                        resume_kind: "managed".to_string(),
                    }),
                    cli_session_id: sid,
                })
                .await;
            existing = Some(created);
        }

        let agent_val = existing.unwrap();
        let resolved_cwd = if agent_val.cwd.trim().is_empty() {
            cwd
        } else {
            agent_val.cwd.clone()
        };

        let valid_cli_sid = if provider == AgentProvider::Claude {
            params
                .cli_session_id
                .as_deref()
                .filter(|s| claude_session_exists_for_cwd(s, &resolved_cwd, None))
                .map(str::to_string)
                .or_else(|| {
                    if claude_session_exists_for_cwd(&agent_val.raw_id, &resolved_cwd, None) {
                        Some(agent_val.raw_id.clone())
                    } else {
                        None
                    }
                })
        } else {
            params.cli_session_id.clone()
        };

        let binding = PinnedSeniorBinding {
            slot: params.slot,
            provider,
            agent_id: agent_val.id.clone(),
            cli_session_id: valid_cli_sid,
            cwd: resolved_cwd,
            model: sanitize_cli_model_arg(params.model.as_deref())
                .or_else(|| sanitize_cli_model_arg(agent_val.model.as_deref())),
            effort: params.effort,
            pinned_at: now_iso(),
            auto_resume_on_boot: params.auto_resume_on_boot.unwrap_or(true),
        };

        {
            let mut g = self.inner.write().await;
            g.unpinned_seniors.remove(params.slot.as_str());
            g.pinned_seniors
                .insert(params.slot.as_str().to_string(), binding.clone());
            g.custom_names
                .insert(agent_val.id.clone(), display_name.to_string());
            g.custom_roles
                .insert(agent_val.id.clone(), "Senior Coordinator".to_string());
        }
        self.save_state().await;
        self.emit_snapshot().await;
        let final_agent = self.get_agent(&agent_val.id).await.unwrap_or(agent_val);
        PinSeniorResult {
            binding,
            agent: final_agent,
        }
    }

    pub async fn unpin_senior(&self, slot: SeniorSlot) -> bool {
        let removed = {
            let mut g = self.inner.write().await;
            let ex = g.pinned_seniors.remove(slot.as_str());
            if ex.is_some() {
                g.unpinned_seniors.insert(slot.as_str().to_string(), true);
                true
            } else {
                false
            }
        };
        if removed {
            self.save_state().await;
            self.emit_snapshot().await;
        }
        removed
    }

    pub async fn reassign_parent(&self, agent_id: &str, parent_id: Option<&str>) -> bool {
        {
            let mut g = self.inner.write().await;
            match parent_id {
                Some(p) if !p.trim().is_empty() => {
                    g.agent_senior_overrides
                        .insert(agent_id.to_string(), p.trim().to_string());
                }
                _ => {
                    g.agent_senior_overrides.remove(agent_id);
                }
            }
        }
        self.save_state().await;
        self.emit_snapshot().await;
        true
    }

    pub async fn resume_middle_session(
        self: &Arc<Self>,
        req: &ResumeMiddleRequest,
    ) -> ResumeMiddleResult {
        let prompt_clean = req.prompt.as_deref().map(str::trim).unwrap_or("");
        let has_prompt = !prompt_clean.is_empty();
        let dry_run = req.dry_run.unwrap_or(false);
        let gate = self
            .assert_quota_dispatch_gate(req.provider, dry_run || !has_prompt)
            .await;
        if has_prompt && !dry_run && !gate.ok {
            return ResumeMiddleResult {
                ok: false,
                agent: None,
                dispatch: None,
                account_warning: None,
                detail: gate.detail,
            };
        }

        let digest = self.summarize_history(req.provider, &req.raw_id);
        let default_cwd = std::env::current_dir()
            .map(|p| normalize_workspace_path(&p.to_string_lossy()))
            .unwrap_or_else(|_| ".".to_string());
        let cwd = req
            .cwd
            .as_deref()
            .filter(|c| !c.trim().is_empty() && Path::new(c).exists())
            .map(normalize_workspace_path)
            .or_else(|| {
                digest
                    .as_ref()
                    .map(|d| d.cwd.clone())
                    .filter(|c| !c.trim().is_empty() && Path::new(c).exists())
            })
            .unwrap_or(default_cwd);

        let default_senior_id = {
            let g = self.inner.read().await;
            let slot_key = match req.provider {
                AgentProvider::Claude => Some("claude-main"),
                AgentProvider::Gemini => Some("agy-main"),
                AgentProvider::Codex => None,
            };
            slot_key.and_then(|k| g.pinned_seniors.get(k).map(|b| b.agent_id.clone()))
        };
        let parent_agent_id = req
            .parent_agent_id
            .clone()
            .or(req.assigned_senior_id.clone())
            .or(default_senior_id);

        let short_raw = &req.raw_id[..req.raw_id.len().min(12)];
        let managed_id = format!("managed:{}:recalled-{}", req.provider.as_str(), short_raw);
        let tier = if req.target_tier == Some(3) { 3 } else { 2 };

        let attached = self
            .pool
            .register_idle_agent(RegisterIdleAgentParams {
                id: managed_id.clone(),
                raw_id: req.raw_id.clone(),
                provider: req.provider,
                name: digest
                    .as_ref()
                    .map(|d| truncate(&d.title, 36))
                    .unwrap_or_else(|| format!("{}-{}", req.provider.as_str(), &req.raw_id[..req.raw_id.len().min(6)])),
                role: if tier == 3 {
                    "Junior Subagent".to_string()
                } else {
                    "Middle Executor".to_string()
                },
                cwd: cwd.clone(),
                model: req.model.clone(),
                effort: req.effort,
                persona: None,
                allow_edits: req.allow_edits.unwrap_or(true),
                auto_mode: req.auto_mode.unwrap_or(false),
                is_meeting_only: false,
                hierarchy: Some(AgentHierarchyMeta {
                    tier,
                    senior_slot: None,
                    parent_agent_id: parent_agent_id.clone(),
                    parent_raw_id: None,
                    root_agent_id: parent_agent_id.clone(),
                    root_senior_id: parent_agent_id.clone(),
                    assigned_senior_id: parent_agent_id.clone(),
                    nesting_depth: if tier == 3 { 2 } else { 1 },
                    subagent_ids: None,
                    subagent_count: None,
                    subagent_type: None,
                    resumable: true,
                    resume_kind: "managed".to_string(),
                }),
                cli_session_id: Some(req.raw_id.clone()),
            })
            .await;

        let _ = self
            .pool
            .update_agent_fields(&attached.id, |rec| {
                rec.session.recalled_from_session_id = Some(req.raw_id.clone());
                rec.has_completed_cli_turn = true;
            })
            .await;

        {
            let mut g = self.inner.write().await;
            g.resumed_middle_sessions.insert(
                attached.id.clone(),
                ResumedMiddleEntry {
                    provider: req.provider,
                    raw_id: req.raw_id.clone(),
                    managed_agent_id: Some(attached.id.clone()),
                    cwd: cwd.clone(),
                    resumed_at: now_iso(),
                },
            );
            if let Some(ref pid) = parent_agent_id {
                g.handoffs.push(HandoffPulse {
                    id: uuid::Uuid::new_v4().to_string(),
                    from_agent_id: pid.clone(),
                    to_agent_id: attached.id.clone(),
                    chain: Some(vec![pid.clone(), attached.id.clone()]),
                    label: Some("Recall & Resume".to_string()),
                    started_at: now_iso(),
                });
            }
        }

        let dispatch = if has_prompt {
            Some(
                self.dispatch_message(&DispatchRequest {
                    agent_id: attached.id.clone(),
                    message: prompt_clean.to_string(),
                    dry_run: Some(dry_run),
                    expect_reply: Some(true),
                    wait_seconds: None,
                })
                .await,
            )
        } else {
            None
        };

        self.save_state().await;
        self.emit_snapshot().await;

        let active_account = probe_active_accounts();
        let acct = match req.provider {
            AgentProvider::Claude => active_account.claude,
            AgentProvider::Codex => active_account.codex,
            AgentProvider::Gemini => active_account.gemini,
        };

        let final_agent = self.get_agent(&attached.id).await.unwrap_or(attached);
        ResumeMiddleResult {
            ok: true,
            detail: Some(if has_prompt {
                format!("Resumed {} and dispatched prompt", final_agent.name)
            } else {
                format!("Attached {} in standby (0 quota)", final_agent.name)
            }),
            agent: Some(final_agent),
            dispatch,
            account_warning: acct.email.map(|e| {
                format!(
                    "Dispatches use currently signed-in {} account ({}).",
                    req.provider.as_str(),
                    e
                )
            }),
        }
    }

    pub async fn list_assignments(
        &self,
        status_filter: Option<DelegationStatus>,
        to_agent_id: Option<&str>,
    ) -> Vec<DelegationAssignment> {
        let g = self.inner.read().await;
        g.assignments
            .iter()
            .filter(|a| {
                if let Some(st) = status_filter {
                    if a.status != st {
                        return false;
                    }
                }
                if let Some(tid) = to_agent_id {
                    if a.to_agent_id != tid {
                        return false;
                    }
                }
                true
            })
            .cloned()
            .collect()
    }

    pub async fn delegate_task(
        self: &Arc<Self>,
        req: &DelegateTaskRequest,
    ) -> DelegateTaskResult {
        let mut target_id = req.to_agent_id.clone();
        if target_id == "claude-main" || target_id == "agy-main" {
            let slot = SeniorSlot::parse(&target_id).unwrap();
            let bound = self
                .inner
                .read()
                .await
                .pinned_seniors
                .get(slot.as_str())
                .map(|b| b.agent_id.clone());
            if let Some(bid) = bound {
                target_id = bid;
            } else {
                let pinned = self
                    .pin_senior(PinSeniorParams {
                        slot,
                        agent_id: None,
                        cwd: req.cwd.clone(),
                        model: None,
                        effort: None,
                        cli_session_id: None,
                        auto_resume_on_boot: Some(true),
                    })
                    .await;
                target_id = pinned.agent.id;
            }
        }

        let Some(target_agent) = self.get_agent(&target_id).await else {
            return DelegateTaskResult {
                ok: false,
                assignment: None,
                dispatch: None,
                detail: Some(format!("Target agent \"{}\" not found", req.to_agent_id)),
            };
        };

        let dry_run = req.dry_run.unwrap_or(false);
        let gate = self
            .assert_quota_dispatch_gate(target_agent.provider, dry_run)
            .await;
        if !dry_run && !gate.ok {
            return DelegateTaskResult {
                ok: false,
                assignment: None,
                dispatch: None,
                detail: gate.detail,
            };
        }

        let (director_id, from_agent_id) = {
            let g = self.inner.read().await;
            let did = format!("director:{}", director_slug(&g.director_name));
            let fid = req.from_agent_id.clone().unwrap_or_else(|| did.clone());
            (did, fid)
        };
        let is_director_from =
            from_agent_id == director_id || from_agent_id.starts_with("director:");
        let from_tier = if is_director_from {
            0
        } else {
            self.get_agent(&from_agent_id)
                .await
                .and_then(|a| a.hierarchy.map(|h| h.tier))
                .unwrap_or(1)
        };
        let to_tier = target_agent.hierarchy.as_ref().map(|h| h.tier).unwrap_or(2);

        let mut context_blocks = Vec::new();
        if let Some(ref hist_ids) = req.attach_history_ids {
            for hid in hist_ids.iter().take(5) {
                if let Some((prov_str, raw_id)) = hid.split_once(':') {
                    if let Some(prov) = AgentProvider::from_str_lossy(prov_str) {
                        if let Some(digest) = self.summarize_history(prov, raw_id) {
                            context_blocks.push(digest.digest_markdown);
                        }
                    }
                }
            }
        }

        let effective_prompt = if context_blocks.is_empty() {
            req.prompt.trim().to_string()
        } else {
            format!(
                "[Attached Historical Context — Local Read]\n{}\n\n[Delegated Directive]\n{}",
                context_blocks.join("\n\n"),
                req.prompt.trim()
            )
        };

        let now = now_iso();
        let cwd = req
            .cwd
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(normalize_workspace_path)
            .unwrap_or_else(|| target_agent.cwd.clone());
        let task_title = truncate(
            req.title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| req.prompt.trim()),
            80,
        );

        let mut assignment = DelegationAssignment {
            id: uuid::Uuid::new_v4().to_string(),
            from_tier,
            from_agent_id: from_agent_id.clone(),
            to_tier,
            to_agent_id: target_agent.id.clone(),
            target_session_raw_id: target_agent
                .recalled_from_session_id
                .clone()
                .or_else(|| Some(target_agent.raw_id.clone())),
            task_title: task_title.clone(),
            prompt: req.prompt.trim().to_string(),
            cwd,
            allow_edits: req.allow_edits.unwrap_or(false),
            status: if dry_run {
                DelegationStatus::Completed
            } else {
                DelegationStatus::Running
            },
            dispatch_mode: if target_agent.recalled_from_session_id.is_some() {
                "resume-middle".to_string()
            } else if target_agent.is_managed {
                "new-session".to_string()
            } else {
                "live-inbox".to_string()
            },
            result_summary: if dry_run {
                Some(format!("[Dry-run] Delegated to {}", target_agent.name))
            } else {
                None
            },
            error_detail: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            completed_at: if dry_run { Some(now.clone()) } else { None },
        };

        {
            let mut g = self.inner.write().await;
            g.assignments.insert(0, assignment.clone());
            if g.assignments.len() > 100 {
                g.assignments.truncate(100);
            }
            g.handoffs.push(HandoffPulse {
                id: uuid::Uuid::new_v4().to_string(),
                from_agent_id,
                to_agent_id: target_agent.id.clone(),
                chain: None,
                label: Some(task_title),
                started_at: now,
            });
        }
        self.ws_hub
            .publish(ServerWsEvent::AssignmentUpdated(assignment.clone()))
            .await;
        self.save_state().await;
        self.emit_snapshot().await;

        if dry_run {
            return DelegateTaskResult {
                ok: true,
                assignment: Some(assignment),
                dispatch: Some(DispatchResult {
                    ok: true,
                    agent_id: target_agent.id.clone(),
                    status: "dry_run".to_string(),
                    reply: None,
                    msg_id: None,
                    queued_item: None,
                    detail: Some(format!(
                        "[Dry-run] Delegation prepared for {}",
                        target_agent.name
                    )),
                    inbound_policy: None,
                }),
                detail: None,
            };
        }

        let dispatch = self
            .dispatch_message(&DispatchRequest {
                agent_id: target_agent.id.clone(),
                message: effective_prompt,
                dry_run: Some(false),
                expect_reply: req.expect_reply,
                wait_seconds: req.wait_seconds,
            })
            .await;

        let done_at = now_iso();
        assignment.updated_at = done_at.clone();
        if !dispatch.ok {
            assignment.status = DelegationStatus::Failed;
            assignment.error_detail = dispatch.detail.clone();
            assignment.completed_at = Some(done_at);
        } else if let Some(ref reply) = dispatch.reply {
            assignment.status = DelegationStatus::Completed;
            assignment.result_summary = Some(truncate(reply, 1200));
            assignment.completed_at = Some(done_at);
        }

        {
            let mut g = self.inner.write().await;
            if let Some(slot) = g.assignments.iter_mut().find(|a| a.id == assignment.id) {
                *slot = assignment.clone();
            }
        }
        self.ws_hub
            .publish(ServerWsEvent::AssignmentUpdated(assignment.clone()))
            .await;
        self.save_state().await;
        self.emit_snapshot().await;

        DelegateTaskResult {
            ok: dispatch.ok,
            assignment: Some(assignment),
            dispatch: Some(dispatch),
            detail: None,
        }
    }

    pub async fn cancel_assignment(&self, assignment_id: &str) -> Option<DelegationAssignment> {
        let mut target_to_stop: Option<String> = None;
        let updated = {
            let mut g = self.inner.write().await;
            let found = g.assignments.iter_mut().find(|a| a.id == assignment_id)?;
            if matches!(
                found.status,
                DelegationStatus::Running | DelegationStatus::Queued
            ) {
                found.status = DelegationStatus::Cancelled;
                let ts = now_iso();
                found.updated_at = ts.clone();
                found.completed_at = Some(ts);
                target_to_stop = Some(found.to_agent_id.clone());
            }
            found.clone()
        };
        if let Some(tid) = target_to_stop {
            let _ = self.pool.stop_agent(&tid).await;
        }
        self.ws_hub
            .publish(ServerWsEvent::AssignmentUpdated(updated.clone()))
            .await;
        self.save_state().await;
        self.emit_snapshot().await;
        Some(updated)
    }

    pub fn ensure_zone_invariant(agent: &AgentSession) -> bool {
        if agent.zone == AgentZone::Desk {
            return agent.status == AgentStatus::Working
                || agent.is_pinned_senior.unwrap_or(false)
                || agent.is_managed;
        }
        true
    }
}
