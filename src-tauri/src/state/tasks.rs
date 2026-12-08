use crate::discovery::helpers::{now_iso, truncate};
use crate::models::{
    AgentProvider, DispatchRequest, ReasoningEffort, SpawnAgentRequest, SprintTask, TaskStatus,
};
use crate::state::room_store::RoomStore;
use serde::Deserialize;
use std::sync::Arc;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskParams {
    pub title: String,
    pub description: Option<String>,
    pub assignee_id: Option<String>,
    pub assignee_role: Option<String>,
    pub provider: Option<AgentProvider>,
    pub assignee_model: Option<String>,
    pub assignee_effort: Option<ReasoningEffort>,
    pub assignee_persona: Option<String>,
    pub cwd: Option<String>,
    pub priority: Option<String>,
    pub status: Option<TaskStatus>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskParams {
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<TaskStatus>,
    pub assignee_id: Option<String>,
    pub assignee_role: Option<String>,
    pub provider: Option<AgentProvider>,
    pub priority: Option<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRunOutput {
    pub ok: bool,
    pub task: SprintTask,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    pub detail: String,
}

impl RoomStore {
    pub async fn create_task(&self, params: CreateTaskParams) -> SprintTask {
        let now = now_iso();
        let task = SprintTask {
            id: uuid::Uuid::new_v4().to_string(),
            title: params.title.trim().to_string(),
            description: params.description.unwrap_or_default().trim().to_string(),
            status: params.status.unwrap_or(TaskStatus::Backlog),
            assignee_id: params.assignee_id,
            assignee_name: None,
            provider: params.provider,
            assignee_role: params.assignee_role,
            assignee_model: params.assignee_model,
            assignee_effort: params.assignee_effort,
            assignee_persona: params.assignee_persona,
            cwd: params.cwd,
            running: Some(false),
            result_summary: None,
            revision_notes: None,
            revision_count: None,
            run_error: None,
            priority: params.priority.unwrap_or_else(|| "medium".to_string()),
            created_at: now.clone(),
            updated_at: now,
        };
        {
            self.inner.write().await.tasks.insert(0, task.clone());
        }
        self.save_state().await;
        self.emit_snapshot().await;
        task
    }

    pub async fn update_task(&self, task_id: &str, patch: UpdateTaskParams) -> Option<SprintTask> {
        let updated = {
            let mut g = self.inner.write().await;
            let t = g.tasks.iter_mut().find(|t| t.id == task_id)?;
            if let Some(title) = patch.title {
                t.title = title;
            }
            if let Some(desc) = patch.description {
                t.description = desc;
            }
            if let Some(st) = patch.status {
                t.status = st;
            }
            if patch.assignee_id.is_some() {
                t.assignee_id = patch.assignee_id;
            }
            if patch.assignee_role.is_some() {
                t.assignee_role = patch.assignee_role;
            }
            if patch.provider.is_some() {
                t.provider = patch.provider;
            }
            if let Some(prio) = patch.priority {
                t.priority = prio;
            }
            if patch.cwd.is_some() {
                t.cwd = patch.cwd;
            }
            t.updated_at = now_iso();
            t.clone()
        };
        self.save_state().await;
        self.emit_snapshot().await;
        Some(updated)
    }

    pub async fn run_task(
        self: &Arc<Self>,
        task_id: &str,
        allow_edits: bool,
        dry_run: bool,
        cwd_override: Option<String>,
    ) -> Result<TaskRunOutput, String> {
        let mut task = {
            let g = self.inner.read().await;
            g.tasks
                .iter()
                .find(|t| t.id == task_id)
                .cloned()
                .ok_or_else(|| "Task not found".to_string())?
        };

        let mut agent_id = task.assignee_id.clone();
        if agent_id.as_deref().is_none_or(|s| s.trim().is_empty()) {
            let provider = task.provider.unwrap_or(AgentProvider::Claude);
            let role = task
                .assignee_role
                .clone()
                .unwrap_or_else(|| "Developer".to_string());
            let cwd = cwd_override
                .or_else(|| task.cwd.clone())
                .unwrap_or_else(|| {
                    std::env::current_dir()
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_else(|_| ".".to_string())
                });
            let spawned = self
                .spawn_managed_agent(&SpawnAgentRequest {
                    provider,
                    name: format!("{} Worker", role),
                    role: role.clone(),
                    cwd,
                    prompt: task.title.clone(),
                    model: task.assignee_model.clone(),
                    effort: task.assignee_effort,
                    persona: task.assignee_persona.clone(),
                    launch_mode: Some("managed".to_string()),
                    allow_edits: Some(allow_edits),
                    auto_mode: Some(false),
                    tier: Some(2),
                    parent_id: None,
                    recalled_session_id: None,
                })
                .await;
            agent_id = Some(spawned.id.clone());
            task.assignee_id = agent_id.clone();
            task.assignee_name = Some(spawned.name);
        }

        let resolved_agent_id = agent_id.clone().unwrap();
        {
            let mut g = self.inner.write().await;
            if let Some(t) = g.tasks.iter_mut().find(|t| t.id == task_id) {
                t.status = TaskStatus::InProgress;
                t.running = Some(true);
                t.run_error = None;
                t.assignee_id = agent_id.clone();
                t.assignee_name = task.assignee_name.clone();
                t.updated_at = now_iso();
            }
        }
        self.emit_snapshot().await;

        let revision_ctx = task
            .revision_notes
            .as_ref()
            .filter(|n| !n.is_empty())
            .map(|n| format!("\n\nRevision feedback:\n- {}", n.join("\n- ")))
            .unwrap_or_default();
        let prompt = format!(
            "[Sprint Task: {}]\n{}{}",
            task.title, task.description, revision_ctx
        );

        let res = self
            .dispatch_message(&DispatchRequest {
                agent_id: resolved_agent_id.clone(),
                message: prompt,
                dry_run: Some(dry_run),
                expect_reply: Some(true),
                wait_seconds: None,
            })
            .await;

        let updated_task = {
            let mut g = self.inner.write().await;
            let t = g.tasks.iter_mut().find(|t| t.id == task_id).unwrap();
            t.running = Some(false);
            t.updated_at = now_iso();
            if res.ok {
                t.status = TaskStatus::Review;
                t.result_summary = Some(truncate(
                    res.reply
                        .as_deref()
                        .unwrap_or("Completed and ready for review"),
                    800,
                ));
            } else {
                t.run_error = res.detail.clone();
            }
            t.clone()
        };
        self.save_state().await;
        self.emit_snapshot().await;

        Ok(TaskRunOutput {
            ok: res.ok,
            task: updated_task,
            agent_id,
            detail: res
                .detail
                .unwrap_or_else(|| "Task completed and moved to Review".to_string()),
        })
    }

    pub async fn revise_task(
        self: &Arc<Self>,
        task_id: &str,
        feedback: &str,
        allow_edits: bool,
        dry_run: bool,
    ) -> Result<TaskRunOutput, String> {
        let clean = feedback.trim();
        if clean.is_empty() {
            return Err("Revision feedback is required".to_string());
        }
        {
            let mut g = self.inner.write().await;
            let t = g
                .tasks
                .iter_mut()
                .find(|t| t.id == task_id)
                .ok_or_else(|| "Task not found".to_string())?;
            let notes = t.revision_notes.get_or_insert_with(Vec::new);
            notes.push(clean.to_string());
            t.revision_count = Some(t.revision_count.unwrap_or(0) + 1);
            t.updated_at = now_iso();
        }
        self.save_state().await;
        self.run_task(task_id, allow_edits, dry_run, None).await
    }

    pub async fn approve_task(&self, task_id: &str) -> Option<SprintTask> {
        let updated = {
            let mut g = self.inner.write().await;
            let t = g.tasks.iter_mut().find(|t| t.id == task_id)?;
            t.status = TaskStatus::Done;
            t.running = Some(false);
            t.run_error = None;
            t.updated_at = now_iso();
            t.clone()
        };
        self.save_state().await;
        self.emit_snapshot().await;
        Some(updated)
    }

    pub async fn delete_task(&self, task_id: &str) -> bool {
        let removed = {
            let mut g = self.inner.write().await;
            let before = g.tasks.len();
            g.tasks.retain(|t| t.id != task_id);
            g.tasks.len() < before
        };
        if removed {
            self.save_state().await;
            self.emit_snapshot().await;
        }
        removed
    }
}
