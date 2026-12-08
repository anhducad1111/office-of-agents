use crate::api::ws::WsHubState;
use crate::auth::is_authorized_bridge_request;
use crate::discovery::helpers::{expand_home, normalize_workspace_path};
use crate::discovery::model_catalog::{check_all_providers_health, discover_provider_models};
use crate::discovery::trace_inspector::{load_agent_trace_details, TraceLoadOptions};
use crate::models::{
    AgentProvider, DelegateTaskRequest, DelegationStatus, DispatchRequest, HistoryQueryParams,
    MeetingMode, MeetingRoleSpec, ReasoningEffort, ResumeMiddleRequest, RoomSnapshot, SeniorSlot,
    ServerWsEvent, SpawnAgentRequest, UploadedImageAttachment,
};
use crate::orchestrator::agy_service::{get_ls_connection_info, AgyConversationService};
use crate::state::hierarchy::PinSeniorParams;
use crate::state::meetings::{
    BroadcastParams, ExecuteMeetingParams, MeetingError, RoundtableParams, StartMeetingParams,
};
use crate::state::room_store::RoomStore;
use crate::state::tasks::{CreateTaskParams, UpdateTaskParams};
use crate::uploads::{resolve_safe_upload_path, save_uploaded_image};
use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub uploads_dir: PathBuf,
    pub token: Option<String>,
    pub extra_origins: Vec<String>,
    pub static_dir: Option<PathBuf>,
    pub ws_hub: WsHubState,
    pub store: Arc<RoomStore>,
}

impl AppState {
    pub async fn create(
        data_dir: PathBuf,
        uploads_dir: PathBuf,
        token: Option<String>,
        extra_origins: Vec<String>,
        static_dir: Option<PathBuf>,
        default_director_name: String,
    ) -> Self {
        let (tx, _) = broadcast::channel::<ServerWsEvent>(256);
        let latest_snapshot = Arc::new(RwLock::new(None::<RoomSnapshot>));
        let ws_hub = WsHubState::new(tx, latest_snapshot);
        let store = RoomStore::create(
            data_dir.clone(),
            uploads_dir.clone(),
            ws_hub.clone(),
            default_director_name,
        )
        .await;
        Self {
            data_dir,
            uploads_dir,
            token,
            extra_origins,
            static_dir,
            ws_hub,
            store,
        }
    }
}

pub fn api_routes() -> Router<AppState> {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/snapshot", get(get_snapshot))
        .route("/api/refresh", post(refresh_discovery))
        .route("/api/system/ensure-folder", post(ensure_folder))
        .route("/api/system/pick-folder", post(pick_folder_http))
        .route("/api/settings/director", patch(set_director_name))
        .route("/api/providers/models", get(provider_models))
        .route("/api/providers/health", get(provider_health))
        .route("/api/agents/dispatch", post(dispatch_agent))
        .route("/api/agents/spawn", post(spawn_agent))
        .route("/api/agents/restore-dismissed", post(restore_dismissed))
        .route("/api/agents/dismiss-resting", post(dismiss_resting))
        .route("/api/agents/{id}", patch(rename_agent).delete(delete_agent))
        .route("/api/agents/{id}/allow-edits", post(set_agent_allow_edits))
        .route("/api/agents/{id}/auto-mode", post(set_agent_auto_mode))
        .route("/api/agents/{id}/stop", post(stop_agent))
        .route("/api/agents/{id}/parent", patch(reassign_agent_parent))
        .route("/api/agents/{id}/cwd", patch(set_agent_cwd))
        .route("/api/agents/{id}/trace", get(get_agent_trace))
        .route("/api/meeting/start", post(start_meeting))
        .route("/api/meeting/resume", post(resume_meeting))
        .route("/api/meeting/conclusion-draft", get(conclusion_draft))
        .route("/api/meeting/participants", patch(update_participants))
        .route("/api/meeting/broadcast", post(broadcast_meeting))
        .route("/api/meeting/roundtable", post(start_roundtable))
        .route("/api/meeting/mute/{id}", post(toggle_mute_participant))
        .route("/api/meeting/roundtable/stop", post(stop_roundtable))
        .route("/api/meeting/execute", post(start_execution))
        .route("/api/meeting/execute/stop", post(stop_execution))
        .route("/api/meeting/execute/step/{agentId}/retry", post(retry_execution_step))
        .route("/api/meeting/execute/step/{agentId}/skip", post(skip_execution_step))
        .route("/api/meeting/end", post(end_meeting))
        .route("/api/meeting/history/{id}", delete(delete_meeting_history))
        .route("/api/tasks", post(create_task))
        .route("/api/tasks/{id}", patch(update_task).delete(delete_task))
        .route("/api/tasks/{id}/run", post(run_task))
        .route("/api/tasks/{id}/revise", post(revise_task))
        .route("/api/tasks/{id}/approve", post(approve_task))
        .route("/api/hierarchy", get(get_hierarchy))
        .route("/api/accounts/status", get(get_accounts_status))
        .route("/api/seniors/pin", post(pin_senior))
        .route("/api/seniors/{slot}", delete(unpin_senior))
        .route("/api/safety/status", get(get_safety_status))
        .route("/api/approvals/{id}/approve", post(approve_approval))
        .route("/api/approvals/{id}/reject", post(reject_approval))
        .route("/api/safety/reset/{provider}", post(reset_safety_breaker))
        .route("/api/history/conversations", get(query_history_conversations))
        .route(
            "/api/history/conversations/{provider}/{rawId}/summary",
            get(summarize_history_conversation),
        )
        .route(
            "/api/history/conversations/{provider}/{rawId}/trace",
            get(get_history_trace),
        )
        .route("/api/agy/ls/conversations", get(list_ls_conversations).post(create_ls_conversation))
        .route("/api/middle/resume", post(resume_middle_session))
        .route("/api/delegate", post(delegate_task))
        .route("/api/assignments", get(list_assignments))
        .route("/api/assignments/{id}/cancel", post(cancel_assignment))
        .route("/api/uploads/image", post(upload_image))
        .route("/api/uploads/{filename}", get(serve_upload))
}

async fn health(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: Uri,
) -> Json<serde_json::Value> {
    let requires_token = state.token.as_ref().is_some_and(|t| !t.is_empty());
    let authorized =
        is_authorized_bridge_request(state.token.as_deref(), &headers, uri.query());
    if requires_token && !authorized {
        return Json(json!({
            "ok": true,
            "bridgeMode": false,
            "requiresToken": true,
            "authorized": false
        }));
    }

    let cwd = std::env::current_dir()
        .map(|p| normalize_workspace_path(&p.to_string_lossy()))
        .unwrap_or_else(|_| ".".to_string());
    let snap = state.store.get_snapshot().await;
    let live_watch = state.store.is_live_watch_active().await;

    Json(json!({
        "ok": true,
        "bridgeMode": false,
        "requiresToken": requires_token,
        "authorized": true,
        "liveWatch": live_watch,
        "cwd": cwd,
        "agents": snap.agents.len(),
        "health": snap.health
    }))
}

async fn get_snapshot(State(state): State<AppState>) -> Json<RoomSnapshot> {
    Json(state.store.get_snapshot().await)
}

async fn refresh_discovery(State(state): State<AppState>) -> Json<RoomSnapshot> {
    Json(state.store.refresh_discovery().await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnsureFolderBody {
    path: Option<String>,
    create_if_missing: Option<bool>,
}

async fn ensure_folder(Json(body): Json<EnsureFolderBody>) -> Response {
    let raw = body.path.unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "Folder path is required" })),
        )
            .into_response();
    }
    let expanded = expand_home(trimmed);
    let candidate = PathBuf::from(&expanded);
    let abs = if candidate.is_absolute() {
        candidate
    } else {
        std::env::current_dir().unwrap_or_default().join(candidate)
    };
    let resolved = normalize_workspace_path(&abs.to_string_lossy());
    let resolved_path = Path::new(&resolved);

    if resolved_path.exists() {
        if !resolved_path.is_dir() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "ok": false,
                    "detail": format!("Path exists but is not a directory: {}", resolved)
                })),
            )
                .into_response();
        }
        return Json(json!({ "ok": true, "path": resolved, "created": false })).into_response();
    }

    if !body.create_if_missing.unwrap_or(false) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "ok": false,
                "code": "folder_not_found",
                "detail": format!("Folder does not exist yet: {}. Enable \"Create if new\" to create it.", resolved)
            })),
        )
            .into_response();
    }

    match std::fs::create_dir_all(resolved_path) {
        Ok(()) => (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "path": resolved, "created": true })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": e.to_string() })),
        )
            .into_response(),
    }
}

async fn pick_folder_http() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "ok": false,
            "detail": "Use native desktop IPC pick_folder or enter a folder path directly."
        })),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetDirectorNameBody {
    name: Option<String>,
}

async fn set_director_name(
    State(state): State<AppState>,
    Json(body): Json<SetDirectorNameBody>,
) -> Json<serde_json::Value> {
    let updated = state
        .store
        .set_director_name(&body.name.unwrap_or_default())
        .await;
    Json(json!({ "ok": true, "directorName": updated }))
}

async fn provider_models(Query(q): Query<HashMap<String, String>>) -> Json<serde_json::Value> {
    let refresh = q.get("refresh").is_some_and(|v| v == "1" || v == "true");
    let catalog = tokio::task::spawn_blocking(move || discover_provider_models(refresh))
        .await
        .unwrap_or_else(|_| discover_provider_models(false));
    Json(serde_json::to_value(catalog).unwrap_or_default())
}

async fn provider_health(Query(q): Query<HashMap<String, String>>) -> Json<serde_json::Value> {
    let refresh = q
        .get("refresh")
        .map(|v| v != "0" && v != "false")
        .unwrap_or(true);
    let report = tokio::task::spawn_blocking(move || check_all_providers_health(refresh))
        .await
        .unwrap_or_else(|_| check_all_providers_health(false));
    Json(serde_json::to_value(report).unwrap_or_default())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchBody {
    agent_id: Option<String>,
    message: Option<String>,
    dry_run: Option<bool>,
    expect_reply: Option<bool>,
    wait_seconds: Option<f64>,
}

async fn dispatch_agent(
    State(state): State<AppState>,
    Json(body): Json<DispatchBody>,
) -> Response {
    let Some(agent_id) = body.agent_id.filter(|s| !s.trim().is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "agentId and message are required" })),
        )
            .into_response();
    };
    let message = body.message.unwrap_or_default();
    if message.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "agentId and message are required" })),
        )
            .into_response();
    }
    let res = state
        .store
        .dispatch_message(&DispatchRequest {
            agent_id,
            message: message.trim().to_string(),
            dry_run: body.dry_run,
            expect_reply: body.expect_reply,
            wait_seconds: body.wait_seconds,
        })
        .await;
    Json(res).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnBody {
    provider: Option<AgentProvider>,
    name: Option<String>,
    role: Option<String>,
    cwd: Option<String>,
    prompt: Option<String>,
    model: Option<String>,
    effort: Option<ReasoningEffort>,
    persona: Option<String>,
    launch_mode: Option<String>,
    allow_edits: Option<bool>,
    auto_mode: Option<bool>,
    tier: Option<u8>,
    parent_id: Option<String>,
    recalled_session_id: Option<String>,
}

async fn spawn_agent(State(state): State<AppState>, Json(body): Json<SpawnBody>) -> Response {
    let Some(provider) = body.provider else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "provider is required" })),
        )
            .into_response();
    };
    let cwd = body.cwd.unwrap_or_else(|| {
        std::env::current_dir()
            .map(|p| normalize_workspace_path(&p.to_string_lossy()))
            .unwrap_or_else(|_| ".".to_string())
    });
    let prompt = body.prompt.unwrap_or_default();
    if body.launch_mode.as_deref() == Some("terminal") {
        let out = state
            .store
            .launch_terminal_session(
                provider,
                body.name.as_deref().unwrap_or(""),
                body.role.as_deref().unwrap_or("Engineer"),
                &cwd,
                prompt.trim(),
                body.model.as_deref(),
            )
            .await;
        return (StatusCode::CREATED, Json(out)).into_response();
    }
    if prompt.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "prompt is required for managed sessions" })),
        )
            .into_response();
    }
    let agent = state
        .store
        .spawn_managed_agent(&SpawnAgentRequest {
            provider,
            name: body.name.unwrap_or_default().trim().to_string(),
            role: body.role.unwrap_or_else(|| "Specialist".to_string()),
            cwd,
            prompt: prompt.trim().to_string(),
            model: body.model,
            effort: body.effort,
            persona: body.persona,
            launch_mode: Some("managed".to_string()),
            allow_edits: body.allow_edits,
            auto_mode: body.auto_mode,
            tier: body.tier,
            parent_id: body.parent_id,
            recalled_session_id: body.recalled_session_id,
        })
        .await;
    (StatusCode::CREATED, Json(json!({ "ok": true, "agent": agent }))).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameAgentBody {
    name: Option<String>,
    role: Option<String>,
}

async fn rename_agent(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<RenameAgentBody>,
) -> Json<serde_json::Value> {
    let agent = state
        .store
        .rename_agent(&id, body.name.as_deref().unwrap_or(""), body.role.as_deref())
        .await;
    Json(json!({ "ok": true, "agent": agent }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AllowEditsBody {
    allow_edits: Option<bool>,
}

async fn set_agent_allow_edits(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<AllowEditsBody>,
) -> Response {
    let allow = body.allow_edits.unwrap_or(false);
    let ok = state.store.set_agent_allow_edits(&id, allow).await;
    let status = if ok { StatusCode::OK } else { StatusCode::NOT_FOUND };
    (status, Json(json!({ "ok": ok, "allowEdits": allow }))).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoModeBody {
    auto_mode: Option<bool>,
}

async fn set_agent_auto_mode(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<AutoModeBody>,
) -> Response {
    let auto = body.auto_mode.unwrap_or(false);
    let ok = state.store.set_agent_auto_mode(&id, auto).await;
    let status = if ok { StatusCode::OK } else { StatusCode::NOT_FOUND };
    (status, Json(json!({ "ok": ok, "autoMode": auto }))).into_response()
}

async fn stop_agent(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<serde_json::Value> {
    let ok = state.store.stop_managed_agent(&id).await;
    Json(json!({ "ok": ok }))
}

async fn restore_dismissed(State(state): State<AppState>) -> Json<serde_json::Value> {
    let restored = state.store.restore_dismissed_agents().await;
    Json(json!({ "ok": true, "restored": restored }))
}

async fn dismiss_resting(State(state): State<AppState>) -> Json<serde_json::Value> {
    let dismissed = state.store.dismiss_all_resting_agents().await;
    Json(json!({ "ok": true, "dismissed": dismissed }))
}

async fn delete_agent(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<serde_json::Value> {
    let ok = state.store.remove_managed_agent(&id).await;
    Json(json!({ "ok": ok }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartMeetingBody {
    mode: Option<MeetingMode>,
    topic: Option<String>,
    agenda: Option<String>,
    cwd: Option<String>,
    roles: Option<Vec<MeetingRoleSpec>>,
    participant_ids: Option<Vec<String>>,
    role_assignments: Option<HashMap<String, String>>,
    auto_start_round: Option<bool>,
    dry_run: Option<bool>,
}

async fn start_meeting(
    State(state): State<AppState>,
    Json(body): Json<StartMeetingBody>,
) -> Response {
    match state
        .store
        .start_meeting(StartMeetingParams {
            mode: body.mode.unwrap_or(MeetingMode::Planning),
            topic: body
                .topic
                .unwrap_or_else(|| "Engineering Solution Meeting".to_string()),
            agenda: body.agenda.unwrap_or_default(),
            cwd: body.cwd,
            roles: body.roles,
            participant_ids: body.participant_ids.unwrap_or_default(),
            role_assignments: body.role_assignments.unwrap_or_default(),
            auto_start_round: body.auto_start_round,
            dry_run: body.dry_run.unwrap_or(false),
        })
        .await
    {
        Ok(meeting) => Json(json!({ "ok": true, "meeting": meeting })).into_response(),
        Err(MeetingError::AlreadyActive(msg)) => (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "code": "meeting_already_active", "detail": msg })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeMeetingBody {
    meeting_id: Option<String>,
}

async fn resume_meeting(
    State(state): State<AppState>,
    Json(body): Json<ResumeMeetingBody>,
) -> Response {
    let mid = body.meeting_id.unwrap_or_default();
    if mid.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "meetingId is required" })),
        )
            .into_response();
    }
    match state.store.resume_meeting(mid.trim()).await {
        Ok(meeting) => Json(json!({ "ok": true, "meeting": meeting })).into_response(),
        Err(MeetingError::AlreadyActive(msg)) => (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "code": "meeting_already_active", "detail": msg })),
        )
            .into_response(),
        Err(MeetingError::NotFound(msg)) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": msg })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

async fn conclusion_draft(State(state): State<AppState>) -> Json<serde_json::Value> {
    let draft = state.store.generate_meeting_conclusion_draft().await;
    let planned_actions = state.store.generate_meeting_planned_actions().await;
    Json(json!({
        "ok": true,
        "draft": draft,
        "plannedActions": planned_actions
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParticipantsBody {
    participant_ids: Option<Vec<String>>,
}

async fn update_participants(
    State(state): State<AppState>,
    Json(body): Json<ParticipantsBody>,
) -> Response {
    match state
        .store
        .update_meeting_participants(body.participant_ids.unwrap_or_default())
        .await
    {
        Some(meeting) => Json(json!({ "ok": true, "meeting": meeting })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "No active meeting" })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BroadcastBody {
    message: Option<String>,
    target_ids: Option<Vec<String>>,
    dry_run: Option<bool>,
    expect_reply: Option<bool>,
}

async fn broadcast_meeting(
    State(state): State<AppState>,
    Json(body): Json<BroadcastBody>,
) -> Response {
    let msg = body.message.unwrap_or_default();
    if msg.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "message is required" })),
        )
            .into_response();
    }
    match state
        .store
        .broadcast_to_meeting(BroadcastParams {
            message: msg.trim().to_string(),
            target_ids: body.target_ids,
            dry_run: body.dry_run.unwrap_or(false),
            expect_reply: body.expect_reply.unwrap_or(false),
        })
        .await
    {
        Ok(val) => Json(json!({ "ok": true, "dispatches": val["dispatches"] })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoundtableBody {
    message: Option<String>,
    target_ids: Option<Vec<String>>,
    rounds: Option<u32>,
    dry_run: Option<bool>,
}

async fn start_roundtable(
    State(state): State<AppState>,
    Json(body): Json<RoundtableBody>,
) -> Response {
    match state
        .store
        .start_meeting_roundtable(RoundtableParams {
            message: body.message,
            target_ids: body.target_ids,
            rounds: body.rounds,
            dry_run: body.dry_run.unwrap_or(false),
        })
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

async fn toggle_mute_participant(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.store.toggle_mute_participant(&id).await {
        Some(meeting) => Json(json!({ "ok": true, "meeting": meeting })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "No active meeting" })),
        )
            .into_response(),
    }
}

async fn stop_roundtable(State(state): State<AppState>) -> Json<serde_json::Value> {
    let stopped = state.store.stop_meeting_roundtable().await;
    Json(json!({ "ok": true, "stopped": stopped }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecuteBody {
    agent_order: Option<Vec<String>>,
    step_prompts: Option<HashMap<String, String>>,
    note: Option<String>,
    allow_edits: Option<bool>,
    dry_run: Option<bool>,
}

async fn start_execution(
    State(state): State<AppState>,
    Json(body): Json<ExecuteBody>,
) -> Response {
    match state
        .store
        .start_meeting_execution(ExecuteMeetingParams {
            agent_order: body.agent_order,
            step_prompts: body.step_prompts,
            note: body.note,
            allow_edits: body.allow_edits,
            dry_run: body.dry_run.unwrap_or(false),
        })
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

async fn stop_execution(State(state): State<AppState>) -> Json<serde_json::Value> {
    let stopped = state.store.stop_meeting_execution().await;
    Json(json!({ "ok": true, "stopped": stopped }))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RetryStepBody {
    custom_prompt: Option<String>,
    allow_edits: Option<bool>,
    dry_run: Option<bool>,
}

async fn retry_execution_step(
    State(state): State<AppState>,
    AxumPath(agent_id): AxumPath<String>,
    body: Option<Json<RetryStepBody>>,
) -> Response {
    let b = body.map(|j| j.0).unwrap_or_default();
    match state
        .store
        .retry_execution_step(&agent_id, b.custom_prompt, b.allow_edits, b.dry_run.unwrap_or(false))
        .await
    {
        Ok(val) => Json(val).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

async fn skip_execution_step(
    State(state): State<AppState>,
    AxumPath(agent_id): AxumPath<String>,
) -> Response {
    match state.store.skip_execution_step(&agent_id).await {
        Ok(val) => Json(val).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct EndMeetingBody {
    conclusion: Option<String>,
}

async fn end_meeting(
    State(state): State<AppState>,
    body: Option<Json<EndMeetingBody>>,
) -> Json<serde_json::Value> {
    let conc = body.and_then(|j| j.0.conclusion);
    let ended = state.store.end_meeting(conc.as_deref()).await;
    Json(json!({ "ok": true, "meeting": ended }))
}

async fn delete_meeting_history(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<serde_json::Value> {
    let ok = state.store.delete_meeting_record(&id).await;
    Json(json!({ "ok": ok }))
}

async fn create_task(
    State(state): State<AppState>,
    Json(body): Json<CreateTaskParams>,
) -> Response {
    if body.title.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "title is required" })),
        )
            .into_response();
    }
    let task = state.store.create_task(body).await;
    (StatusCode::CREATED, Json(json!({ "ok": true, "task": task }))).into_response()
}

async fn update_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<UpdateTaskParams>,
) -> Response {
    match state.store.update_task(&id, body).await {
        Some(task) => Json(json!({ "ok": true, "task": task })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Task not found" })),
        )
            .into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RunTaskBody {
    allow_edits: Option<bool>,
    dry_run: Option<bool>,
    cwd: Option<String>,
}

async fn run_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<RunTaskBody>>,
) -> Response {
    let b = body.map(|j| j.0).unwrap_or_default();
    match state
        .store
        .run_task(
            &id,
            b.allow_edits.unwrap_or(false),
            b.dry_run.unwrap_or(false),
            b.cwd,
        )
        .await
    {
        Ok(out) => Json(out).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviseTaskBody {
    feedback: Option<String>,
    allow_edits: Option<bool>,
    dry_run: Option<bool>,
}

async fn revise_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<ReviseTaskBody>,
) -> Response {
    let fb = body.feedback.unwrap_or_default();
    if fb.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "feedback is required" })),
        )
            .into_response();
    }
    match state
        .store
        .revise_task(
            &id,
            &fb,
            body.allow_edits.unwrap_or(false),
            body.dry_run.unwrap_or(false),
        )
        .await
    {
        Ok(out) => Json(out).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": err })),
        )
            .into_response(),
    }
}

async fn approve_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.store.approve_task(&id).await {
        Some(task) => Json(json!({ "ok": true, "task": task })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Task not found" })),
        )
            .into_response(),
    }
}

async fn delete_task(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Json<serde_json::Value> {
    let ok = state.store.delete_task(&id).await;
    Json(json!({ "ok": ok }))
}

async fn get_hierarchy(State(state): State<AppState>) -> Json<serde_json::Value> {
    let tree = state.store.get_hierarchy_tree().await;
    let mut val = serde_json::to_value(tree).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("ok".to_string(), json!(true));
    }
    Json(val)
}

async fn get_accounts_status(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<serde_json::Value> {
    let refresh = q.get("refresh").is_some_and(|v| v == "1" || v == "true");
    let accounts = state.store.get_active_accounts(refresh).await;
    let ls = get_ls_connection_info();
    Json(json!({
        "ok": true,
        "accounts": accounts,
        "ls": ls
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinSeniorBody {
    slot: Option<String>,
    agent_id: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    effort: Option<ReasoningEffort>,
    cli_session_id: Option<String>,
    auto_resume_on_boot: Option<bool>,
}

async fn pin_senior(
    State(state): State<AppState>,
    Json(body): Json<PinSeniorBody>,
) -> Response {
    let Some(slot) = body.slot.as_deref().and_then(SeniorSlot::parse) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "slot must be \"claude-main\" or \"agy-main\"" })),
        )
            .into_response();
    };
    let out = state
        .store
        .pin_senior(PinSeniorParams {
            slot,
            agent_id: body.agent_id,
            cwd: body.cwd,
            model: body.model,
            effort: body.effort,
            cli_session_id: body.cli_session_id,
            auto_resume_on_boot: body.auto_resume_on_boot,
        })
        .await;
    let snapshot = state.store.get_snapshot().await;
    Json(json!({
        "ok": true,
        "binding": out.binding,
        "agent": out.agent,
        "snapshot": snapshot
    }))
    .into_response()
}

async fn unpin_senior(
    State(state): State<AppState>,
    AxumPath(slot_raw): AxumPath<String>,
) -> Response {
    let Some(slot) = SeniorSlot::parse(&slot_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "slot must be \"claude-main\" or \"agy-main\"" })),
        )
            .into_response();
    };
    let ok = state.store.unpin_senior(slot).await;
    let snapshot = state.store.get_snapshot().await;
    Json(json!({ "ok": ok, "snapshot": snapshot })).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReassignParentBody {
    parent_id: Option<String>,
}

async fn reassign_agent_parent(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<ReassignParentBody>,
) -> Json<serde_json::Value> {
    let ok = state
        .store
        .reassign_parent(&id, body.parent_id.as_deref())
        .await;
    Json(json!({ "ok": ok }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetCwdBody {
    cwd: Option<String>,
}

async fn set_agent_cwd(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<SetCwdBody>,
) -> Response {
    let cwd_raw = body.cwd.unwrap_or_default();
    let trimmed = cwd_raw.trim();
    if trimmed.is_empty() || !Path::new(trimmed).exists() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "Valid existing directory path is required in cwd" })),
        )
            .into_response();
    }
    match state.store.set_agent_cwd(&id, trimmed).await {
        Some(agent) => {
            let snapshot = state.store.get_snapshot().await;
            Json(json!({ "ok": true, "agent": agent, "snapshot": snapshot })).into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Agent not found" })),
        )
            .into_response(),
    }
}

async fn get_safety_status(State(state): State<AppState>) -> Json<serde_json::Value> {
    let safety_policy = state.store.get_safety_policy_snapshot();
    let snap = state.store.get_snapshot().await;
    Json(json!({
        "ok": true,
        "safetyPolicy": safety_policy,
        "pendingApprovals": snap.pending_approvals.unwrap_or_default()
    }))
}

async fn approve_approval(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let res = state.store.approve_orchestration(&id).await;
    let snapshot = state.store.get_snapshot().await;
    if !res.ok {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": res.detail, "snapshot": snapshot })),
        )
            .into_response();
    }
    Json(json!({
        "ok": true,
        "agent": res.agent,
        "detail": res.detail,
        "snapshot": snapshot
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RejectBody {
    note: Option<String>,
}

async fn reject_approval(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<RejectBody>>,
) -> Response {
    let note = body.and_then(|j| j.0.note);
    let ok = state
        .store
        .reject_orchestration(&id, note.as_deref())
        .await;
    if !ok {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Pending approval not found" })),
        )
            .into_response();
    }
    let snapshot = state.store.get_snapshot().await;
    Json(json!({ "ok": true, "snapshot": snapshot })).into_response()
}

async fn reset_safety_breaker(
    State(state): State<AppState>,
    AxumPath(provider_raw): AxumPath<String>,
) -> Response {
    let Some(provider) = AgentProvider::from_str_lossy(&provider_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "provider must be claude, codex, or gemini" })),
        )
            .into_response();
    };
    let safety_policy = state.store.reset_provider_safety_breaker(provider).await;
    let snapshot = state.store.get_snapshot().await;
    Json(json!({ "ok": true, "safetyPolicy": safety_policy, "snapshot": snapshot }))
        .into_response()
}

async fn query_history_conversations(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<serde_json::Value> {
    let params = HistoryQueryParams {
        q: q.get("q").cloned(),
        provider: q.get("provider").cloned(),
        include_subagents: q
            .get("includeSubagents")
            .map(|v| v == "1" || v == "true"),
        include_killed: q
            .get("includeKilled")
            .map(|v| v == "1" || v == "true"),
        parent_raw_id: q.get("parentRawId").cloned(),
        cwd: q.get("cwd").cloned(),
        limit: q.get("limit").and_then(|v| v.parse().ok()),
        offset: q.get("offset").and_then(|v| v.parse().ok()),
    };
    let result = state.store.query_history(params).await;
    let mut val = serde_json::to_value(result).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("ok".to_string(), json!(true));
    }
    Json(val)
}

async fn get_agent_trace(
    State(state): State<AppState>,
    AxumPath(agent_id): AxumPath<String>,
) -> Response {
    let existing = state.store.get_agent(&agent_id).await;
    let (provider, raw_id) = if let Some(ref ag) = existing {
        (Some(ag.provider), Some(ag.raw_id.clone()))
    } else if let Some((p_str, rest)) = agent_id.split_once(':') {
        let p = AgentProvider::from_str_lossy(p_str);
        let r = if rest.contains(":subagent:") {
            rest.replace(":subagent:", ":")
        } else {
            rest.to_string()
        };
        (p, Some(r))
    } else {
        (None, None)
    };

    let (Some(prov), Some(rid)) = (provider, raw_id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Agent trace not found" })),
        )
            .into_response();
    };

    let trace = tokio::task::spawn_blocking(move || {
        load_agent_trace_details(TraceLoadOptions {
            provider: prov,
            raw_id: &rid,
            agent_id: Some(&agent_id),
            agy_data_dir: None,
            claude_home: None,
            codex_home: None,
            fallback_session: existing.as_ref(),
        })
    })
    .await
    .ok()
    .flatten();

    match trace {
        Some(tr) => Json(json!({ "ok": true, "trace": tr })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Transcript not available locally" })),
        )
            .into_response(),
    }
}

async fn summarize_history_conversation(
    State(state): State<AppState>,
    AxumPath((provider_raw, raw_id)): AxumPath<(String, String)>,
) -> Response {
    let Some(provider) = AgentProvider::from_str_lossy(&provider_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "Invalid provider" })),
        )
            .into_response();
    };
    match state.store.summarize_history(provider, &raw_id) {
        Some(digest) => Json(json!({ "ok": true, "digest": digest })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Historical conversation not found locally" })),
        )
            .into_response(),
    }
}

async fn get_history_trace(
    AxumPath((provider_raw, raw_id)): AxumPath<(String, String)>,
) -> Response {
    let Some(provider) = AgentProvider::from_str_lossy(&provider_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "Invalid provider" })),
        )
            .into_response();
    };
    let trace = tokio::task::spawn_blocking(move || {
        load_agent_trace_details(TraceLoadOptions {
            provider,
            raw_id: &raw_id,
            agent_id: None,
            agy_data_dir: None,
            claude_home: None,
            codex_home: None,
            fallback_session: None,
        })
    })
    .await
    .ok()
    .flatten();

    match trace {
        Some(tr) => Json(json!({ "ok": true, "trace": tr })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Historical trace not available locally" })),
        )
            .into_response(),
    }
}

async fn list_ls_conversations() -> Response {
    let svc = AgyConversationService::new();
    match svc.list_conversations().await {
        Ok(data) => Json(json!({ "ok": true, "conversations": data })).into_response(),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "detail": err })),
        )
            .into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CreateLsConversationBody {
    prompt_text: Option<String>,
    dry_run: Option<bool>,
}

async fn create_ls_conversation(
    State(state): State<AppState>,
    Json(body): Json<CreateLsConversationBody>,
) -> Response {
    let has_prompt = body
        .prompt_text
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let dry_run = body.dry_run.unwrap_or(false);
    let gate = state
        .store
        .assert_quota_dispatch_gate(AgentProvider::Gemini, dry_run || !has_prompt)
        .await;
    if has_prompt && !dry_run && !gate.ok {
        return (
            StatusCode::PRECONDITION_FAILED,
            Json(json!({ "ok": false, "code": "provider_auth_required", "detail": gate.detail })),
        )
            .into_response();
    }
    if dry_run {
        return Json(json!({
            "ok": true,
            "dryRun": true,
            "detail": "Dry-run validated ConversationService/CreateConversation"
        }))
        .into_response();
    }
    let svc = AgyConversationService::new();
    match svc.call_rpc("StartCascade", json!({})).await {
        Ok(data) => (StatusCode::CREATED, Json(json!({ "ok": true, "result": data })))
            .into_response(),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "detail": err })),
        )
            .into_response(),
    }
}

async fn resume_middle_session(
    State(state): State<AppState>,
    Json(body): Json<ResumeMiddleRequest>,
) -> Response {
    if body.raw_id.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "provider and rawId are required" })),
        )
            .into_response();
    }
    let out = state.store.resume_middle_session(&body).await;
    let status = if out.ok {
        StatusCode::OK
    } else {
        StatusCode::BAD_REQUEST
    };
    (status, Json(out)).into_response()
}

async fn delegate_task(
    State(state): State<AppState>,
    Json(body): Json<DelegateTaskRequest>,
) -> Response {
    if body.to_agent_id.trim().is_empty() || body.prompt.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "detail": "toAgentId and prompt are required" })),
        )
            .into_response();
    }
    let out = state.store.delegate_task(&body).await;
    let status = if out.ok {
        StatusCode::CREATED
    } else {
        StatusCode::BAD_REQUEST
    };
    (status, Json(out)).into_response()
}

async fn list_assignments(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<serde_json::Value> {
    let status_filter = q.get("status").and_then(|s| match s.as_str() {
        "queued" => Some(DelegationStatus::Queued),
        "running" => Some(DelegationStatus::Running),
        "completed" => Some(DelegationStatus::Completed),
        "failed" => Some(DelegationStatus::Failed),
        "cancelled" => Some(DelegationStatus::Cancelled),
        _ => None,
    });
    let to_agent_id = q.get("toAgentId").map(String::as_str);
    let assignments = state
        .store
        .list_assignments(status_filter, to_agent_id)
        .await;
    Json(json!({ "ok": true, "assignments": assignments }))
}

async fn cancel_assignment(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.store.cancel_assignment(&id).await {
        Some(assignment) => Json(json!({ "ok": true, "assignment": assignment })).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "detail": "Assignment not found" })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadImageRequest {
    name: Option<String>,
    data_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadImageResponse {
    ok: bool,
    attachment: UploadedImageAttachment,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

async fn upload_image(
    State(state): State<AppState>,
    Json(body): Json<UploadImageRequest>,
) -> Response {
    let data_url = body.data_url.unwrap_or_default();
    if data_url.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "dataUrl is required".to_string(),
            }),
        )
            .into_response();
    }

    match save_uploaded_image(body.name.as_deref(), &data_url, &state.uploads_dir) {
        Ok(attachment) => (
            StatusCode::CREATED,
            Json(UploadImageResponse {
                ok: true,
                attachment,
            }),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse { error: err }),
        )
            .into_response(),
    }
}

async fn serve_upload(
    State(state): State<AppState>,
    AxumPath(filename): AxumPath<String>,
) -> Response {
    let Some((file_path, mime)) = resolve_safe_upload_path(&filename, &state.uploads_dir) else {
        return (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: "Image not found".to_string(),
            }),
        )
            .into_response();
    };

    match tokio::fs::read(&file_path).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, "private, max-age=86400")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(_) => (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: "Image not found".to_string(),
            }),
        )
            .into_response(),
    }
}
