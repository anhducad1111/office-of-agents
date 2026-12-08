use crate::api::ws::WsHubState;
use crate::discovery::account_probe::probe_active_accounts;
use crate::discovery::discover_all_sessions;
use crate::discovery::helpers::{
    normalize_workspace_path, now_iso, repo_name_from_path, workspace_path_key,
};
use crate::discovery::history_recall::summarize_historical_conversation;
use crate::models::{
    ActiveAccountMap, AgentHierarchyMeta, AgentProvider, AgentSession, AgentStatus,
    AgentZone, DelegationAssignment, DiscoveryHealth, DispatchRequest, DispatchResult,
    HandoffPulse, HistoricalContextDigest, HistoryQueryParams, HistoryQueryResult, MeetingSession,
    PendingOrchestrationApproval, PersistedState, PinnedSeniorBinding, ProviderDiscoveryHealth,
    ResumedMiddleEntry, RoomSnapshot, SafetyPolicySnapshot, SeniorSlot,
    ServerWsEvent, SpawnAgentRequest, SprintTask,
};
use crate::orchestrator::cli_builder::{claude_session_exists_for_cwd, sanitize_cli_model_arg};
use crate::orchestrator::dispatcher::dispatch_to_external_agent;
use crate::orchestrator::managed_agents::{
    ManagedAgentPool, ManagedProgressEvent, RegisterIdleAgentParams,
};
use crate::orchestrator::safety_policy::SafetyPolicyGuard;
use crate::orchestrator::senior_prompt::{
    build_senior_coordinator_prompt, SeniorPromptContext,
};
use crate::state::persistence::StatePersistence;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

const HUMAN_PRESET_NAMES: &[&str] = &[
    "Liam", "Noah", "Owen", "Ethan", "Lucas", "Mason", "Aria", "Maya", "Zoe", "Nora", "Chloe",
    "Elena", "Leo", "Milo", "Eli", "Ben", "Evan", "Sam", "Iris", "Ruby", "Clara", "Toby", "Jude",
    "Caleb",
];

pub struct RoomStoreInner {
    pub director_name: String,
    pub external_agents: Vec<AgentSession>,
    pub health: DiscoveryHealth,
    pub active_accounts: ActiveAccountMap,
    pub meeting: Option<MeetingSession>,
    pub meeting_history: Vec<MeetingSession>,
    pub tasks: Vec<SprintTask>,
    pub custom_roles: HashMap<String, String>,
    pub custom_names: HashMap<String, String>,
    pub dismissed_agents: HashMap<String, String>,
    pub pinned_seniors: HashMap<String, PinnedSeniorBinding>,
    pub unpinned_seniors: HashMap<String, bool>,
    pub assignments: Vec<DelegationAssignment>,
    pub agent_senior_overrides: HashMap<String, String>,
    pub resumed_middle_sessions: HashMap<String, ResumedMiddleEntry>,
    pub pending_approvals: Vec<PendingOrchestrationApproval>,
    pub handoffs: Vec<HandoffPulse>,
    pub roundtable_abort: Option<CancellationToken>,
    pub execution_abort: Option<CancellationToken>,
    pub live_watch_active: bool,
}

pub struct RoomStore {
    pub inner: RwLock<RoomStoreInner>,
    pub persistence: Mutex<StatePersistence>,
    pub pool: Arc<ManagedAgentPool>,
    pub safety: Arc<SafetyPolicyGuard>,
    pub ws_hub: WsHubState,
    pub data_dir: PathBuf,
    pub uploads_dir: PathBuf,
    pub cancel_token: CancellationToken,
}

impl RoomStore {
    pub async fn create(
        data_dir: PathBuf,
        uploads_dir: PathBuf,
        ws_hub: WsHubState,
        default_director_name: String,
    ) -> Arc<Self> {
        let persistence = StatePersistence::new(data_dir.clone());
        let loaded = persistence.load_state();

        let director_name = loaded
            .as_ref()
            .and_then(|s| s.director_name.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if default_director_name.trim().is_empty() {
                    "Director".to_string()
                } else {
                    default_director_name.trim().to_string()
                }
            });

        let now = now_iso();
        let initial_inner = RoomStoreInner {
            director_name,
            external_agents: Vec::new(),
            health: DiscoveryHealth {
                claude: ProviderDiscoveryHealth::default(),
                codex: ProviderDiscoveryHealth::default(),
                gemini: ProviderDiscoveryHealth::default(),
                last_scan_at: now,
            },
            active_accounts: probe_active_accounts(),
            meeting: loaded.as_ref().and_then(|s| s.meeting.clone()),
            meeting_history: loaded
                .as_ref()
                .map(|s| s.meeting_history.clone())
                .unwrap_or_default(),
            tasks: loaded
                .as_ref()
                .map(|s| s.tasks.clone())
                .unwrap_or_default(),
            custom_roles: loaded
                .as_ref()
                .map(|s| s.custom_roles.clone())
                .unwrap_or_default(),
            custom_names: loaded
                .as_ref()
                .map(|s| s.custom_names.clone())
                .unwrap_or_default(),
            dismissed_agents: loaded
                .as_ref()
                .map(|s| s.dismissed_agents.clone())
                .unwrap_or_default(),
            pinned_seniors: loaded
                .as_ref()
                .map(|s| s.pinned_seniors.clone())
                .unwrap_or_default(),
            unpinned_seniors: loaded
                .as_ref()
                .map(|s| s.unpinned_seniors.clone())
                .unwrap_or_default(),
            assignments: loaded
                .as_ref()
                .map(|s| s.assignments.clone())
                .unwrap_or_default(),
            agent_senior_overrides: loaded
                .as_ref()
                .map(|s| s.agent_senior_overrides.clone())
                .unwrap_or_default(),
            resumed_middle_sessions: loaded
                .as_ref()
                .map(|s| s.resumed_middle_sessions.clone())
                .unwrap_or_default(),
            pending_approvals: Vec::new(),
            handoffs: Vec::new(),
            roundtable_abort: None,
            execution_abort: None,
            live_watch_active: false,
        };

        let safety = Arc::new(SafetyPolicyGuard::default());
        let pool = Arc::new(ManagedAgentPool::new(safety.clone()));

        let store = Arc::new(Self {
            inner: RwLock::new(initial_inner),
            persistence: Mutex::new(persistence),
            pool,
            safety,
            ws_hub,
            data_dir,
            uploads_dir,
            cancel_token: CancellationToken::new(),
        });

        store.boot_default_seniors().await;
        store.emit_snapshot().await;
        store
    }

    pub async fn boot_default_seniors(&self) {
        let default_cwd = std::env::current_dir()
            .map(|p| normalize_workspace_path(&p.to_string_lossy()))
            .unwrap_or_else(|_| ".".to_string());

        for (slot, provider, display_name) in [
            (SeniorSlot::ClaudeMain, AgentProvider::Claude, "Claude Main"),
            (SeniorSlot::AgyMain, AgentProvider::Gemini, "AGY Main"),
        ] {
            let slot_key = slot.as_str().to_string();
            let (is_unpinned, existing_binding) = {
                let g = self.inner.read().await;
                (
                    g.unpinned_seniors.get(&slot_key).copied().unwrap_or(false),
                    g.pinned_seniors.get(&slot_key).cloned(),
                )
            };
            if is_unpinned {
                continue;
            }

            let agent_id = existing_binding
                .as_ref()
                .map(|b| b.agent_id.clone())
                .unwrap_or_else(|| format!("managed:{}:senior-{}", provider.as_str(), slot_key));
            let cwd = existing_binding
                .as_ref()
                .map(|b| b.cwd.clone())
                .filter(|c| !c.trim().is_empty() && std::path::Path::new(c).exists())
                .unwrap_or_else(|| default_cwd.clone());
            let valid_cli_sid = match provider {
                AgentProvider::Claude => existing_binding
                    .as_ref()
                    .and_then(|b| b.cli_session_id.clone())
                    .filter(|sid| claude_session_exists_for_cwd(sid, &cwd, None))
                    .or_else(|| Some(uuid::Uuid::new_v4().to_string())),
                _ => existing_binding
                    .as_ref()
                    .and_then(|b| b.cli_session_id.clone()),
            };

            let model = existing_binding.as_ref().and_then(|b| b.model.clone());
            let effort = existing_binding.as_ref().and_then(|b| b.effort);

            if self.pool.get_session(&agent_id).await.is_none() {
                self.pool
                    .register_idle_agent(RegisterIdleAgentParams {
                        id: agent_id.clone(),
                        raw_id: format!("senior-{}", slot_key),
                        provider,
                        name: display_name.to_string(),
                        role: "Senior Coordinator".to_string(),
                        cwd: cwd.clone(),
                        model: model.clone(),
                        effort,
                        persona: None,
                        allow_edits: true,
                        auto_mode: true,
                        is_meeting_only: false,
                        hierarchy: Some(AgentHierarchyMeta {
                            tier: 1,
                            senior_slot: Some(slot),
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
                        cli_session_id: valid_cli_sid.clone(),
                    })
                    .await;
            }

            let mut g = self.inner.write().await;
            g.pinned_seniors.entry(slot_key).or_insert_with(|| PinnedSeniorBinding {
                slot,
                provider,
                agent_id: agent_id.clone(),
                cli_session_id: valid_cli_sid,
                cwd,
                model: sanitize_cli_model_arg(model.as_deref()),
                effort,
                pinned_at: now_iso(),
                auto_resume_on_boot: true,
            });
            g.custom_names
                .entry(agent_id.clone())
                .or_insert_with(|| display_name.to_string());
            g.custom_roles
                .entry(agent_id)
                .or_insert_with(|| "Senior Coordinator".to_string());
        }
    }

    pub async fn save_state(&self) {
        let state = {
            let g = self.inner.read().await;
            PersistedState {
                version: Some(2),
                director_name: Some(g.director_name.clone()),
                meeting: g.meeting.clone(),
                meeting_history: g.meeting_history.clone(),
                tasks: g.tasks.clone(),
                custom_roles: g.custom_roles.clone(),
                custom_names: g.custom_names.clone(),
                dismissed_agents: g.dismissed_agents.clone(),
                pinned_seniors: g.pinned_seniors.clone(),
                unpinned_seniors: g.unpinned_seniors.clone(),
                assignments: g.assignments.clone(),
                agent_senior_overrides: g.agent_senior_overrides.clone(),
                resumed_middle_sessions: g.resumed_middle_sessions.clone(),
            }
        };
        if let Ok(mut guard) = self.persistence.lock() {
            let _ = guard.save_state(&state);
        }
    }

    pub async fn flush_state(&self) {
        self.save_state().await;
    }

    pub async fn set_live_watch_active(&self, active: bool) {
        self.inner.write().await.live_watch_active = active;
    }

    pub async fn is_live_watch_active(&self) -> bool {
        self.inner.read().await.live_watch_active
    }

    pub async fn get_agents(&self) -> Vec<AgentSession> {
        let managed = self.pool.list_sessions().await;
        let g = self.inner.read().await;

        let mut merged: Vec<AgentSession> = Vec::new();
        let mut seen = HashSet::new();

        for mut m in managed {
            seen.insert(m.id.clone());
            apply_customizations(&mut m, &g);
            merged.push(m);
        }

        for ext in &g.external_agents {
            if let Some(dismissed_at) = g.dismissed_agents.get(&ext.id) {
                let is_active =
                    ext.status == AgentStatus::Working || ext.status == AgentStatus::Waiting;
                let updated_ms =
                    crate::discovery::helpers::parse_iso_timestamp_ms(Some(&ext.updated_at))
                        .unwrap_or(0);
                let dismissed_ms =
                    crate::discovery::helpers::parse_iso_timestamp_ms(Some(dismissed_at))
                        .unwrap_or(0);
                if !(is_active && updated_ms > dismissed_ms) {
                    continue;
                }
            }
            if ext.status != AgentStatus::Working
                && ext.status != AgentStatus::Waiting
                && ext.inactive_hours > 4.0
            {
                continue;
            }
            if !seen.insert(ext.id.clone()) {
                continue;
            }
            let mut copy = ext.clone();
            apply_customizations(&mut copy, &g);
            merged.push(copy);
        }

        assign_unique_human_names(&mut merged);

        merged.sort_by(|a, b| {
            let a_pinned = a.is_pinned_senior.unwrap_or(false);
            let b_pinned = b.is_pinned_senior.unwrap_or(false);
            b_pinned
                .cmp(&a_pinned)
                .then_with(|| b.is_managed.cmp(&a.is_managed))
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });

        merged
    }

    pub async fn get_agent(&self, agent_id: &str) -> Option<AgentSession> {
        self.get_agents()
            .await
            .into_iter()
            .find(|a| a.id == agent_id)
    }

    pub async fn get_snapshot(&self) -> RoomSnapshot {
        let agents = self.get_agents().await;
        let safety_policy = self.safety.snapshot(chrono::Utc::now().timestamp_millis());
        let g = self.inner.read().await;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let active_handoffs: Vec<HandoffPulse> = g
            .handoffs
            .iter()
            .filter(|h| {
                chrono::DateTime::parse_from_rfc3339(&h.started_at)
                    .map(|dt| now_ms - dt.timestamp_millis() <= 60_000)
                    .unwrap_or(false)
            })
            .cloned()
            .collect();

        RoomSnapshot {
            agents,
            meeting: g.meeting.clone(),
            meeting_history: g.meeting_history.clone(),
            tasks: g.tasks.clone(),
            health: g.health.clone(),
            director_name: Some(g.director_name.clone()),
            dismissed_count: Some(g.dismissed_agents.len()),
            pinned_seniors: Some(g.pinned_seniors.clone()),
            assignments: Some(g.assignments.clone()),
            pending_approvals: Some(g.pending_approvals.clone()),
            safety_policy: Some(safety_policy),
            active_accounts: Some(g.active_accounts.clone()),
            handoffs: Some(active_handoffs),
        }
    }

    pub async fn emit_snapshot(&self) {
        let snap = self.get_snapshot().await;
        self.ws_hub
            .publish(ServerWsEvent::Snapshot(Box::new(snap)))
            .await;
    }

    pub async fn refresh_discovery(&self) -> RoomSnapshot {
        let agg = tokio::task::spawn_blocking(discover_all_sessions)
            .await
            .unwrap_or_else(|_| crate::discovery::DiscoveryAggregate {
                sessions: Vec::new(),
                health: DiscoveryHealth {
                    claude: ProviderDiscoveryHealth::default(),
                    codex: ProviderDiscoveryHealth::default(),
                    gemini: ProviderDiscoveryHealth::default(),
                    last_scan_at: now_iso(),
                },
            });

        let mut state_changed = false;
        {
            let mut g = self.inner.write().await;
            let now_ms = chrono::Utc::now().timestamp_millis();
            let active_ids: HashSet<String> = agg.sessions.iter().map(|s| s.id.clone()).collect();

            // Auto-restore dismissed sessions as soon as they resume active work (matches Node roomStore.ts)
            for ext in &agg.sessions {
                let is_active =
                    ext.status == AgentStatus::Working || ext.status == AgentStatus::Waiting;
                if !is_active {
                    continue;
                }
                if let Some(dismissed_at) = g.dismissed_agents.get(&ext.id) {
                    let updated_ms =
                        crate::discovery::helpers::parse_iso_timestamp_ms(Some(&ext.updated_at))
                            .unwrap_or(now_ms);
                    let dismissed_ms =
                        crate::discovery::helpers::parse_iso_timestamp_ms(Some(dismissed_at))
                            .unwrap_or(0);
                    if updated_ms > dismissed_ms || ext.status == AgentStatus::Working {
                        g.dismissed_agents.remove(&ext.id);
                        state_changed = true;
                    }
                }
            }

            // Prune obsolete dismissed IDs that no longer exist in discovery and are > 24h old
            let before_len = g.dismissed_agents.len();
            g.dismissed_agents.retain(|id, ts| {
                if active_ids.contains(id) {
                    return true;
                }
                let dismissed_ms =
                    crate::discovery::helpers::parse_iso_timestamp_ms(Some(ts)).unwrap_or(0);
                (now_ms - dismissed_ms) < 24 * 60 * 60 * 1000
            });
            if g.dismissed_agents.len() != before_len {
                state_changed = true;
            }

            g.external_agents = agg.sessions;
            g.health = agg.health;
        }
        if state_changed {
            self.save_state().await;
        }
        self.emit_snapshot().await;
        self.get_snapshot().await
    }

    pub async fn set_director_name(&self, name: &str) -> String {
        let clean = name.trim();
        let resolved = if clean.is_empty() {
            "Director".to_string()
        } else {
            clean.chars().take(60).collect()
        };
        {
            self.inner.write().await.director_name = resolved.clone();
        }
        self.save_state().await;
        self.emit_snapshot().await;
        resolved
    }

    pub async fn spawn_managed_agent(&self, req: &SpawnAgentRequest) -> AgentSession {
        let agent = self.pool.spawn_from_request(req).await;
        {
            let mut g = self.inner.write().await;
            if !req.name.trim().is_empty() {
                g.custom_names.insert(agent.id.clone(), req.name.trim().to_string());
            }
            if !req.role.trim().is_empty() {
                g.custom_roles.insert(agent.id.clone(), req.role.trim().to_string());
            }
        }
        self.save_state().await;
        self.emit_snapshot().await;
        self.get_agent(&agent.id).await.unwrap_or(agent)
    }

    pub async fn rename_agent(
        &self,
        agent_id: &str,
        name: &str,
        role: Option<&str>,
    ) -> Option<AgentSession> {
        {
            let mut g = self.inner.write().await;
            let trimmed_name = name.trim();
            if trimmed_name.is_empty() {
                g.custom_names.remove(agent_id);
            } else {
                g.custom_names
                    .insert(agent_id.to_string(), trimmed_name.to_string());
            }
            if let Some(r) = role {
                let tr = r.trim();
                if tr.is_empty() {
                    g.custom_roles.remove(agent_id);
                } else {
                    g.custom_roles.insert(agent_id.to_string(), tr.to_string());
                }
            }
        }
        let _ = self
            .pool
            .update_agent_fields(agent_id, |rec| {
                if !name.trim().is_empty() {
                    rec.session.name = name.trim().to_string();
                }
                if let Some(r) = role.filter(|s| !s.trim().is_empty()) {
                    rec.session.role = r.trim().to_string();
                }
            })
            .await;

        self.save_state().await;
        self.emit_snapshot().await;
        self.get_agent(agent_id).await
    }

    pub async fn set_agent_allow_edits(&self, agent_id: &str, allow: bool) -> bool {
        let ok = self
            .pool
            .update_agent_fields(agent_id, |rec| {
                rec.session.allow_edits = Some(allow);
            })
            .await
            .is_some();
        if ok {
            self.emit_snapshot().await;
        }
        ok
    }

    pub async fn set_agent_auto_mode(&self, agent_id: &str, auto_mode: bool) -> bool {
        let ok = self
            .pool
            .update_agent_fields(agent_id, |rec| {
                rec.session.auto_mode = Some(auto_mode);
            })
            .await
            .is_some();
        if ok {
            self.emit_snapshot().await;
        }
        ok
    }

    pub async fn set_agent_cwd(&self, agent_id: &str, new_cwd: &str) -> Option<AgentSession> {
        let norm = normalize_workspace_path(new_cwd);
        let repo = repo_name_from_path(&norm);
        let updated = self
            .pool
            .update_agent_fields(agent_id, |rec| {
                rec.session.cwd = norm.clone();
                rec.session.repo_name = repo.clone();
                rec.session.updated_at = now_iso();
            })
            .await;

        {
            let mut g = self.inner.write().await;
            for binding in g.pinned_seniors.values_mut() {
                if binding.agent_id == agent_id {
                    binding.cwd = norm.clone();
                }
            }
            for ext in &mut g.external_agents {
                if ext.id == agent_id {
                    ext.cwd = norm.clone();
                    ext.repo_name = repo.clone();
                }
            }
        }

        if updated.is_some() {
            self.save_state().await;
            self.emit_snapshot().await;
        }
        self.get_agent(agent_id).await
    }

    pub async fn stop_managed_agent(&self, agent_id: &str) -> bool {
        let stopped = self.pool.stop_agent(agent_id).await;
        if stopped {
            self.emit_snapshot().await;
        }
        stopped
    }

    pub async fn remove_managed_agent(&self, agent_id: &str) -> bool {
        let removed_managed = self.pool.remove_agent(agent_id).await;
        let existed_external = {
            let g = self.inner.read().await;
            g.external_agents.iter().any(|a| a.id == agent_id)
        };
        if !removed_managed && !existed_external {
            return false;
        }
        {
            let mut g = self.inner.write().await;
            if existed_external {
                g.dismissed_agents.insert(agent_id.to_string(), now_iso());
            }
            g.custom_names.remove(agent_id);
            g.custom_roles.remove(agent_id);
        }
        self.save_state().await;
        self.emit_snapshot().await;
        true
    }

    pub async fn dismiss_all_resting_agents(&self) -> usize {
        let agents = self.get_agents().await;
        let resting_ids: Vec<String> = agents
            .into_iter()
            .filter(|a| a.zone == AgentZone::Rest)
            .map(|a| a.id)
            .collect();
        let count = resting_ids.len();
        for id in resting_ids {
            let removed = self.pool.remove_agent(&id).await;
            let mut g = self.inner.write().await;
            if !removed {
                g.dismissed_agents.insert(id, now_iso());
            }
        }
        self.save_state().await;
        self.emit_snapshot().await;
        count
    }

    pub async fn restore_dismissed_agents(&self) -> usize {
        let count = {
            let mut g = self.inner.write().await;
            let n = g.dismissed_agents.len();
            g.dismissed_agents.clear();
            n
        };
        if count > 0 {
            self.save_state().await;
            self.emit_snapshot().await;
        }
        count
    }

    pub async fn get_active_accounts(&self, refresh: bool) -> ActiveAccountMap {
        if refresh {
            let fresh = tokio::task::spawn_blocking(probe_active_accounts)
                .await
                .unwrap_or_else(|_| probe_active_accounts());
            self.inner.write().await.active_accounts = fresh.clone();
            fresh
        } else {
            self.inner.read().await.active_accounts.clone()
        }
    }

    pub fn get_safety_policy_snapshot(&self) -> SafetyPolicySnapshot {
        self.safety.snapshot(chrono::Utc::now().timestamp_millis())
    }

    pub async fn reset_provider_safety_breaker(
        &self,
        provider: AgentProvider,
    ) -> SafetyPolicySnapshot {
        self.safety.reset_circuit_breaker(provider);
        self.emit_snapshot().await;
        self.get_safety_policy_snapshot()
    }

    pub async fn query_history(&self, params: HistoryQueryParams) -> HistoryQueryResult {
        tokio::task::spawn_blocking(move || {
            crate::discovery::history_recall::search_historical_conversations(&params)
        })
        .await
        .unwrap_or_else(|_| HistoryQueryResult {
            items: Vec::new(),
            total: 0,
            has_more: false,
            sources: crate::models::HistoryQuerySources {
                claude: crate::models::HistorySourceStatus {
                    available: false,
                    total: 0,
                    detail: None,
                },
                codex: crate::models::HistorySourceStatus {
                    available: false,
                    total: 0,
                    detail: None,
                },
                gemini: crate::models::HistorySourceStatus {
                    available: false,
                    total: 0,
                    detail: None,
                },
            },
        })
    }

    pub fn summarize_history(
        &self,
        provider: AgentProvider,
        raw_id: &str,
    ) -> Option<HistoricalContextDigest> {
        summarize_historical_conversation(provider, raw_id)
    }

    pub async fn dispatch_message(
        self: &Arc<Self>,
        req: &DispatchRequest,
    ) -> DispatchResult {
        let Some(target) = self.get_agent(&req.agent_id).await else {
            return DispatchResult {
                ok: false,
                agent_id: req.agent_id.clone(),
                status: "error".to_string(),
                reply: None,
                msg_id: None,
                queued_item: None,
                detail: Some(format!("Agent not found: {}", req.agent_id)),
                inbound_policy: None,
            };
        };

        let all_agents = self.get_agents().await;
        let is_senior = target
            .hierarchy
            .as_ref()
            .is_some_and(|h| h.senior_slot.is_some());

        let effective_message = if is_senior {
            let (director_name, workspaces) = {
                let g = self.inner.read().await;
                let mut ws: Vec<String> = all_agents
                    .iter()
                    .map(|a| a.cwd.clone())
                    .filter(|c| !c.trim().is_empty())
                    .collect();
                ws.push(target.cwd.clone());
                ws.sort();
                ws.dedup_by(|a, b| workspace_path_key(a) == workspace_path_key(b));
                (g.director_name.clone(), ws)
            };
            let hist = self
                .query_history(HistoryQueryParams {
                    cwd: Some(target.cwd.clone()),
                    limit: Some(8),
                    ..Default::default()
                })
                .await;
            build_senior_coordinator_prompt(&SeniorPromptContext {
                senior: &target,
                user_message: &req.message,
                director_name: &director_name,
                workspaces: &workspaces,
                active_agents: &all_agents,
                recent_history: &hist.items,
            })
        } else {
            req.message.clone()
        };

        let extra_dirs = vec![target.cwd.clone()];
        if target.is_managed {
            let store_clone = Arc::clone(self);
            let res = self
                .pool
                .run_turn(
                    &target.id,
                    &effective_message,
                    &self.uploads_dir,
                    &extra_dirs,
                    req.dry_run.unwrap_or(false),
                    move |ev| {
                        let st = Arc::clone(&store_clone);
                        tokio::spawn(async move {
                            match ev {
                                ManagedProgressEvent::SessionUpdated => {
                                    st.emit_snapshot().await;
                                }
                                ManagedProgressEvent::AgentOutput { agent_id, entry } => {
                                    st.ws_hub
                                        .publish(ServerWsEvent::AgentOutput {
                                            agent_id,
                                            entry: *entry,
                                        })
                                        .await;
                                    st.emit_snapshot().await;
                                }
                            }
                        });
                    },
                )
                .await;

            match res {
                Ok(reply) => {
                    if is_senior {
                        self.enqueue_senior_orchestration_for_approval(&target.id, &reply)
                            .await;
                    }
                    self.emit_snapshot().await;
                    DispatchResult {
                        ok: true,
                        agent_id: target.id,
                        status: "replied".to_string(),
                        reply: Some(reply),
                        msg_id: Some(uuid::Uuid::new_v4().to_string()),
                        queued_item: None,
                        detail: None,
                        inbound_policy: None,
                    }
                }
                Err(err) => {
                    self.emit_snapshot().await;
                    DispatchResult {
                        ok: false,
                        agent_id: target.id,
                        status: "error".to_string(),
                        reply: None,
                        msg_id: None,
                        queued_item: None,
                        detail: Some(err),
                        inbound_policy: None,
                    }
                }
            }
        } else {
            let mut modified_req = req.clone();
            modified_req.message = effective_message;
            let res = dispatch_to_external_agent(
                &target,
                &modified_req,
                &self.uploads_dir,
                &extra_dirs,
            )
            .await;
            self.emit_snapshot().await;
            res
        }
    }

    pub async fn launch_terminal_session(
        &self,
        provider: AgentProvider,
        name: &str,
        role: &str,
        cwd: &str,
        prompt: &str,
        model: Option<&str>,
    ) -> serde_json::Value {
        let req = SpawnAgentRequest {
            provider,
            name: if name.trim().is_empty() {
                format!("{} Terminal", provider.as_str())
            } else {
                name.trim().to_string()
            },
            role: role.to_string(),
            cwd: cwd.to_string(),
            prompt: prompt.to_string(),
            model: model.map(str::to_string),
            effort: None,
            persona: None,
            launch_mode: Some("managed".to_string()),
            allow_edits: Some(true),
            auto_mode: Some(false),
            tier: Some(2),
            parent_id: None,
            recalled_session_id: None,
        };
        let agent = self.pool.spawn_from_request(&req).await;
        self.emit_snapshot().await;
        serde_json::json!({
            "ok": true,
            "agent": agent
        })
    }

    pub async fn dispose(&self) {
        self.cancel_token.cancel();
        let (rt_abort, ex_abort) = {
            let mut g = self.inner.write().await;
            (g.roundtable_abort.take(), g.execution_abort.take())
        };
        if let Some(tok) = rt_abort {
            tok.cancel();
        }
        if let Some(tok) = ex_abort {
            tok.cancel();
        }
        self.pool.dispose_all().await;
        self.save_state().await;
    }
}

fn apply_customizations(agent: &mut AgentSession, g: &RoomStoreInner) {
    // Enforce identical zone mapping to Node roomStore.ts:
    // Pinned Seniors stay at Desk; active Meeting -> Meeting; Waiting -> Attention;
    // Working -> Desk; Idle/Offline/Error -> Rest Lounge.
    agent.zone = if agent.in_meeting {
        AgentZone::Meeting
    } else if agent.is_pinned_senior == Some(true) {
        AgentZone::Desk
    } else if agent.status == AgentStatus::Waiting {
        AgentZone::Attention
    } else if agent.status == AgentStatus::Working {
        AgentZone::Desk
    } else {
        AgentZone::Rest
    };

    if let Some(custom_name) = g.custom_names.get(&agent.id) {
        if agent.original_name.is_none() {
            agent.original_name = Some(agent.name.clone());
        }
        agent.name = custom_name.clone();
    }
    if let Some(custom_role) = g.custom_roles.get(&agent.id) {
        agent.role = custom_role.clone();
    }
    if let Some(override_parent) = g.agent_senior_overrides.get(&agent.id) {
        if let Some(ref mut h) = agent.hierarchy {
            h.parent_agent_id = Some(override_parent.clone());
            h.assigned_senior_id = Some(override_parent.clone());
            h.root_senior_id = Some(override_parent.clone());
        } else {
            agent.hierarchy = Some(AgentHierarchyMeta {
                tier: 2,
                senior_slot: None,
                parent_agent_id: Some(override_parent.clone()),
                parent_raw_id: None,
                root_agent_id: Some(override_parent.clone()),
                root_senior_id: Some(override_parent.clone()),
                assigned_senior_id: Some(override_parent.clone()),
                nesting_depth: 1,
                subagent_ids: None,
                subagent_count: None,
                subagent_type: None,
                resumable: true,
                resume_kind: if agent.is_managed {
                    "managed".into()
                } else {
                    "external".into()
                },
            });
        }
    }
}

fn assign_unique_human_names(agents: &mut [AgentSession]) {
    let mut used: HashSet<String> = HashSet::new();
    for a in agents.iter() {
        used.insert(a.name.to_lowercase());
    }

    let mut duplicate_check: HashSet<String> = HashSet::new();
    let mut cursor = 0usize;
    for a in agents.iter_mut() {
        let lower = a.name.to_lowercase();
        let needs_unique = !duplicate_check.insert(lower)
            || a.name.starts_with("Claude ")
            || a.name.starts_with("AGY ")
            || a.name.starts_with("Codex ");
        if needs_unique && a.is_pinned_senior != Some(true) {
            for offset in 0..HUMAN_PRESET_NAMES.len() {
                let candidate = HUMAN_PRESET_NAMES[(cursor + offset) % HUMAN_PRESET_NAMES.len()];
                if !used.contains(&candidate.to_lowercase()) {
                    used.insert(candidate.to_lowercase());
                    duplicate_check.insert(candidate.to_lowercase());
                    if a.original_name.is_none() {
                        a.original_name = Some(a.name.clone());
                    }
                    a.name = candidate.to_string();
                    cursor = (cursor + offset + 1) % HUMAN_PRESET_NAMES.len();
                    break;
                }
            }
        }
    }
}

pub fn director_slug(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "director".to_string()
    } else {
        trimmed.to_string()
    }
}
