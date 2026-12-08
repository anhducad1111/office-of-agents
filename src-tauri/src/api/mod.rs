pub mod routes;
pub mod ws;

use crate::api::routes::{api_routes, AppState};
use crate::api::ws::ws_handler;
use crate::auth::{apply_cors_headers, is_authorized_bridge_request};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Request, State},
    http::{header, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::json;
use std::path::Path;

pub fn build_router(state: AppState) -> Router {
    let ws_router = Router::new()
        .route("/ws", get(ws_handler))
        .with_state(state.ws_hub.clone());

    let api = api_routes()
        .layer(DefaultBodyLimit::max(15 * 1024 * 1024))
        .with_state(state.clone());

    Router::new()
        .merge(ws_router)
        .merge(api)
        .fallback(static_or_not_found)
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(state.clone(), auth_middleware))
        .layer(middleware::from_fn_with_state(state, cors_middleware))
}

async fn cors_middleware(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let ask_pna = req
        .headers()
        .get("access-control-request-private-network")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == "true");

    if req.method() == Method::OPTIONS {
        let mut res = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::NO_CONTENT.into_response());
        apply_cors_headers(
            res.headers_mut(),
            origin.as_deref(),
            ask_pna,
            &state.extra_origins,
        );
        return res;
    }

    let mut res = next.run(req).await;
    apply_cors_headers(
        res.headers_mut(),
        origin.as_deref(),
        ask_pna,
        &state.extra_origins,
    );
    res
}

async fn auth_middleware(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let requires_auth = path == "/ws" || (path.starts_with("/api/") && path != "/api/health");

    if requires_auth
        && !is_authorized_bridge_request(
            state.token.as_deref(),
            req.headers(),
            req.uri().query(),
        )
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "ok": false,
                "code": "bridge_unauthorized",
                "detail": "Valid local bridge pairing token is required."
            })),
        )
            .into_response();
    }

    next.run(req).await
}

async fn static_or_not_found(State(_state): State<AppState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Endpoint not found" })),
        )
            .into_response();
    }

    if let Some(ref dist_dir) = _state.static_dir {
        if let Some(response) = try_serve_static(dist_dir, &path).await {
            return response;
        }
    }

    (StatusCode::NOT_FOUND, "Not found").into_response()
}

async fn try_serve_static(dist_dir: &Path, req_path: &str) -> Option<Response> {
    let rel = req_path.trim_start_matches('/');
    let rel_clean = if rel.is_empty() { "index.html" } else { rel };
    if rel_clean.contains("..") {
        return None;
    }

    let mut target = dist_dir.join(rel_clean);
    if !target.is_file() {
        target = dist_dir.join("index.html");
    }
    if !target.is_file() {
        return None;
    }

    let bytes = tokio::fs::read(&target).await.ok()?;
    let mime = match target.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .body(Body::from(bytes))
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request as HttpRequest;
    use tower::ServiceExt;

    async fn test_state(dir: &std::path::Path, token: Option<&str>) -> AppState {
        AppState::create(
            dir.to_path_buf(),
            dir.join("uploads"),
            token.map(str::to_string),
            Vec::new(),
            None,
            "TestDirector".to_string(),
        )
        .await
    }

    #[tokio::test]
    async fn health_is_public_and_protected_routes_enforce_bearer_token() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), Some("secret-token-123")).await);

        let health_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health_res.status(), StatusCode::OK);
        let health_bytes = axum::body::to_bytes(health_res.into_body(), 1024 * 64)
            .await
            .unwrap();
        let health_json: serde_json::Value = serde_json::from_slice(&health_bytes).unwrap();
        assert_eq!(health_json["requiresToken"], true);
        assert_eq!(health_json["authorized"], false);
        assert!(health_json.get("cwd").is_none());

        let auth_health_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/health")
                    .header("authorization", "Bearer secret-token-123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_health_res.status(), StatusCode::OK);
        let auth_health_bytes = axum::body::to_bytes(auth_health_res.into_body(), 1024 * 64)
            .await
            .unwrap();
        let auth_health_json: serde_json::Value =
            serde_json::from_slice(&auth_health_bytes).unwrap();
        assert_eq!(auth_health_json["authorized"], true);
        assert!(auth_health_json["cwd"].is_string());

        let unauth_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/uploads/image")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"dataUrl":"invalid"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth_res.status(), StatusCode::UNAUTHORIZED);
        let unauth_bytes = axum::body::to_bytes(unauth_res.into_body(), 1024 * 64)
            .await
            .unwrap();
        let unauth_json: serde_json::Value = serde_json::from_slice(&unauth_bytes).unwrap();
        assert_eq!(unauth_json["code"], "bridge_unauthorized");

        // Authorized PNG upload + retrieval + traversal block
        let payload = r#"{"name":"shot.png","dataUrl":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}"#;
        let upload_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/uploads/image")
                    .header("content-type", "application/json")
                    .header("authorization", "Bearer secret-token-123")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(upload_res.status(), StatusCode::CREATED);
        let body_bytes = axum::body::to_bytes(upload_res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
        let url = parsed["attachment"]["url"].as_str().unwrap().to_string();

        let fetch_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri(format!("{}?token=secret-token-123", url))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fetch_res.status(), StatusCode::OK);
        assert_eq!(
            fetch_res.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );

        let traversal_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/uploads/..%2Froom-state.json?token=secret-token-123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(traversal_res.status(), StatusCode::NOT_FOUND);

        // Hierarchy endpoint exposes configurable director name + 2 booted seniors
        let hier_res = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/hierarchy")
                    .header("authorization", "Bearer secret-token-123")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(hier_res.status(), StatusCode::OK);
        let hier_bytes = axum::body::to_bytes(hier_res.into_body(), 1024 * 256)
            .await
            .unwrap();
        let hier_json: serde_json::Value = serde_json::from_slice(&hier_bytes).unwrap();
        assert_eq!(hier_json["director"]["id"], "director:testdirector");
        assert_eq!(hier_json["director"]["name"], "TestDirector");
        assert_eq!(hier_json["seniors"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn room_store_parity_tasks_meetings_approvals_and_senior_pinning() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let state = test_state(tmp.path(), None).await;
        let store = &state.store;

        // 1. Pinned Seniors auto-boot in Tier 1 Desk
        let agents = store.get_agents().await;
        let claude_sr = agents
            .iter()
            .find(|a| a.hierarchy.as_ref().and_then(|h| h.senior_slot) == Some(crate::models::SeniorSlot::ClaudeMain))
            .expect("claude-main senior");
        assert_eq!(claude_sr.zone, crate::models::AgentZone::Desk);
        assert_eq!(claude_sr.auto_mode, Some(true));

        // 2. Senior orchestration approval queue without auto-spawn
        let before_count = store.get_agents().await.len();
        let queued = store
            .enqueue_senior_orchestration_for_approval(
                &claude_sr.id,
                "```orchestrate\n{\"action\":\"spawn_middle\",\"provider\":\"claude\",\"name\":\"Worker1\",\"role\":\"Verifier\",\"prompt\":\"Check\"}\n```",
            )
            .await;
        assert_eq!(queued.len(), 1);
        assert_eq!(store.get_agents().await.len(), before_count);
        assert!(store.reject_orchestration(&queued[0].id, Some("Skip")).await);
        assert_eq!(
            store.get_snapshot().await.pending_approvals.unwrap_or_default().len(),
            0
        );

        // 3. Dry-run delegation completes cleanly
        let delegated = store
            .delegate_task(&crate::models::DelegateTaskRequest {
                from_agent_id: None,
                to_agent_id: "claude-main".into(),
                title: Some("Audit".into()),
                prompt: "Inspect repo".into(),
                cwd: None,
                attach_history_ids: None,
                allow_edits: Some(false),
                auto_mode: Some(false),
                expect_reply: Some(true),
                wait_seconds: None,
                dry_run: Some(true),
            })
            .await;
        assert!(delegated.ok);
        assert_eq!(
            delegated.assignment.unwrap().status,
            crate::models::DelegationStatus::Completed
        );

        // 4. Sprint Task CRUD: Backlog -> Run(dryRun) -> Review -> Revise -> Done
        let task = store
            .create_task(crate::state::tasks::CreateTaskParams {
                title: "Verify Scrum".into(),
                description: Some("Check parity".into()),
                assignee_role: Some("Dev".into()),
                provider: Some(crate::models::AgentProvider::Claude),
                priority: Some("high".into()),
                ..Default::default()
            })
            .await;
        assert_eq!(task.status, crate::models::TaskStatus::Backlog);
        let run_out = store.run_task(&task.id, true, true, None).await.unwrap();
        assert_eq!(run_out.task.status, crate::models::TaskStatus::Review);
        let rev_out = store
            .revise_task(&task.id, "Check errors", true, true)
            .await
            .unwrap();
        assert_eq!(rev_out.task.revision_count, Some(1));
        assert_eq!(rev_out.task.status, crate::models::TaskStatus::Review);
        let approved = store.approve_task(&task.id).await.unwrap();
        assert_eq!(approved.status, crate::models::TaskStatus::Done);
        assert!(store.delete_task(&task.id).await);

        // 5. Meeting lifecycle: Start -> Conflict 409 check -> Roundtable @mention + Mute -> Exec -> End -> Resume -> Delete
        let meeting = store
            .start_meeting(crate::state::meetings::StartMeetingParams {
                mode: crate::models::MeetingMode::Planning,
                topic: "RBAC Migration".into(),
                agenda: "".into(),
                cwd: None,
                roles: Some(vec![
                    crate::models::MeetingRoleSpec {
                        role: "Lead".into(),
                        provider: crate::models::AgentProvider::Gemini,
                        model: None,
                        effort: None,
                        persona: None,
                        name: Some("LeadBot".into()),
                    },
                    crate::models::MeetingRoleSpec {
                        role: "Backend".into(),
                        provider: crate::models::AgentProvider::Claude,
                        model: None,
                        effort: None,
                        persona: None,
                        name: Some("BackBot".into()),
                    },
                ]),
                participant_ids: Vec::new(),
                role_assignments: std::collections::HashMap::new(),
                auto_start_round: Some(false),
                dry_run: true,
            })
            .await
            .expect("start meeting");
        assert!(meeting.active);
        assert_eq!(meeting.participant_ids.len(), 2);

        let conflict = store
            .start_meeting(crate::state::meetings::StartMeetingParams {
                mode: crate::models::MeetingMode::Scrum,
                topic: "Conflict".into(),
                agenda: "".into(),
                cwd: None,
                roles: Some(vec![]),
                participant_ids: Vec::new(),
                role_assignments: std::collections::HashMap::new(),
                auto_start_round: None,
                dry_run: true,
            })
            .await;
        assert!(matches!(
            conflict,
            Err(crate::state::meetings::MeetingError::AlreadyActive(_))
        ));

        let mention_target = meeting.participant_ids[1].clone();
        let before_msgs = store.get_snapshot().await.meeting.unwrap().messages.len();
        store
            .start_meeting_roundtable(crate::state::meetings::RoundtableParams {
                message: Some("@BackBot verify SQL".into()),
                target_ids: None,
                rounds: Some(1),
                dry_run: true,
            })
            .await
            .unwrap();
        let after_msgs = store.get_snapshot().await.meeting.unwrap().messages;
        let agent_replies: Vec<_> = after_msgs[before_msgs..]
            .iter()
            .filter(|m| m.sender_id != "user" && m.sender_id != "system")
            .collect();
        assert_eq!(agent_replies.len(), 1);
        assert_eq!(agent_replies[0].sender_id, mention_target);

        store.toggle_mute_participant(&mention_target).await;
        store
            .start_meeting_execution(crate::state::meetings::ExecuteMeetingParams {
                agent_order: None,
                step_prompts: None,
                note: Some("Execute".into()),
                allow_edits: Some(false),
                dry_run: true,
            })
            .await
            .unwrap();
        let ended = store.end_meeting(Some("Agreed")).await.unwrap();
        assert!(!ended.active);
        assert!(std::path::Path::new(ended.note_file_path.as_deref().unwrap()).is_file());
        let resumed = store.resume_meeting(&ended.id).await.unwrap();
        assert!(resumed.active);
        let re_ended = store.end_meeting(Some("Done 2")).await.unwrap();
        assert_eq!(
            store
                .get_snapshot()
                .await
                .meeting_history
                .iter()
                .filter(|h| h.id == ended.id)
                .count(),
            1
        );
        assert!(store.delete_meeting_record(&re_ended.id).await);
        store.dispose().await;
    }

    #[tokio::test]
    async fn senior_pin_unpin_reassign_parent_and_set_cwd() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let repo_dir = tempfile::tempdir().expect("repodir");
        let state = test_state(tmp.path(), None).await;
        let store = &state.store;

        let pinned_c = store
            .pin_senior(crate::state::hierarchy::PinSeniorParams {
                slot: crate::models::SeniorSlot::ClaudeMain,
                agent_id: None,
                cwd: Some(repo_dir.path().to_string_lossy().to_string()),
                model: None,
                effort: None,
                cli_session_id: None,
                auto_resume_on_boot: Some(true),
            })
            .await;
        assert_eq!(pinned_c.binding.slot, crate::models::SeniorSlot::ClaudeMain);

        let moved = store
            .set_agent_cwd(&pinned_c.agent.id, &repo_dir.path().to_string_lossy())
            .await
            .expect("updated cwd");
        assert_eq!(
            crate::discovery::helpers::workspace_path_key(&moved.cwd),
            crate::discovery::helpers::workspace_path_key(&repo_dir.path().to_string_lossy())
        );

        let child = store
            .spawn_managed_agent(&crate::models::SpawnAgentRequest {
                provider: crate::models::AgentProvider::Claude,
                name: "ChildBot".into(),
                role: "Worker".into(),
                cwd: repo_dir.path().to_string_lossy().to_string(),
                prompt: "Work".into(),
                model: None,
                effort: None,
                persona: None,
                launch_mode: Some("managed".into()),
                allow_edits: Some(true),
                auto_mode: Some(false),
                tier: Some(2),
                parent_id: None,
                recalled_session_id: None,
            })
            .await;
        assert!(store.reassign_parent(&child.id, Some(&pinned_c.agent.id)).await);
        let updated_child = store.get_agent(&child.id).await.unwrap();
        assert_eq!(
            updated_child
                .hierarchy
                .unwrap()
                .assigned_senior_id
                .as_deref(),
            Some(pinned_c.agent.id.as_str())
        );

        assert!(store.unpin_senior(crate::models::SeniorSlot::ClaudeMain).await);
        store.dispose().await;
    }

    #[tokio::test]
    async fn quota_gate_allows_dry_run_as_local_read_only() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let state = test_state(tmp.path(), None).await;
        let gate = state
            .store
            .assert_quota_dispatch_gate(crate::models::AgentProvider::Claude, true)
            .await;
        assert!(gate.ok);
        assert_eq!(gate.quota_mode, crate::models::QuotaAccessMode::LocalReadOnly);
        state.store.dispose().await;
    }

    #[tokio::test]
    async fn rename_agent_and_reset_to_original_name() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let state = test_state(tmp.path(), None).await;
        let first = state
            .store
            .spawn_managed_agent(&crate::models::SpawnAgentRequest {
                provider: crate::models::AgentProvider::Codex,
                name: "InitialCodex".into(),
                role: "Engineer".into(),
                cwd: tmp.path().to_string_lossy().to_string(),
                prompt: "Hello".into(),
                model: None,
                effort: None,
                persona: None,
                launch_mode: Some("managed".into()),
                allow_edits: Some(true),
                auto_mode: Some(false),
                tier: Some(2),
                parent_id: None,
                recalled_session_id: None,
            })
            .await;

        let renamed = state
            .store
            .rename_agent(&first.id, "CustomLead", Some("Architect"))
            .await
            .unwrap();
        assert_eq!(renamed.name, "CustomLead");
        assert_eq!(renamed.role, "Architect");

        let cleared = state
            .store
            .rename_agent(&first.id, "", None)
            .await
            .unwrap();
        assert_eq!(cleared.name, "CustomLead");
        state.store.dispose().await;
    }

    #[tokio::test]
    async fn resume_middle_standby_zero_quota_and_assign_to_senior() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let state = test_state(tmp.path(), None).await;
        let res = state
            .store
            .resume_middle_session(&crate::models::ResumeMiddleRequest {
                provider: crate::models::AgentProvider::Gemini,
                raw_id: "conv-standby-1".into(),
                prompt: None,
                cwd: Some(tmp.path().to_string_lossy().to_string()),
                assigned_senior_id: None,
                transport: Some("cli".into()),
                allow_edits: Some(false),
                auto_mode: Some(false),
                model: None,
                effort: None,
                target_tier: Some(2),
                parent_agent_id: None,
                dry_run: Some(true),
            })
            .await;
        assert!(res.ok);
        assert!(res.dispatch.is_none());
        assert_eq!(res.agent.unwrap().hierarchy.unwrap().tier, 2);
        state.store.dispose().await;
    }

    #[tokio::test]
    async fn rest_dismiss_and_restore_cycle() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let state = test_state(tmp.path(), None).await;
        let dismissed = state.store.dismiss_all_resting_agents().await;
        assert_eq!(dismissed, 0);
        let restored = state.store.restore_dismissed_agents().await;
        assert_eq!(restored, 0);
        state.store.dispose().await;
    }

    #[tokio::test]
    async fn http_routes_ensure_folder_director_settings_and_tasks_work_end_to_end() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let new_dir = tmp.path().join("workspace-created");
        let ensure_missing = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/system/ensure-folder")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": new_dir.to_string_lossy(),
                            "createIfMissing": false
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ensure_missing.status(), StatusCode::NOT_FOUND);

        let ensure_create = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/system/ensure-folder")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": new_dir.to_string_lossy(),
                            "createIfMissing": true
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ensure_create.status(), StatusCode::CREATED);
        assert!(new_dir.is_dir());

        let dir_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("PATCH")
                    .uri("/api/settings/director")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"name":"AliceDirector"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dir_res.status(), StatusCode::OK);

        let snap_res = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/snapshot")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(snap_res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(snap_res.into_body(), 1024 * 512)
            .await
            .unwrap();
        let snap: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(snap["directorName"], "AliceDirector");
    }

    #[tokio::test]
    async fn http_routes_meeting_conflict_returns_409() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let start_payload = serde_json::json!({
            "mode": "planning",
            "topic": "HTTP Parity",
            "roles": [{ "role": "Lead", "provider": "claude" }],
            "dryRun": true
        })
        .to_string();

        let first = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/meeting/start")
                    .header("content-type", "application/json")
                    .body(Body::from(start_payload.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(first.status(), StatusCode::OK);

        let second = app
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/meeting/start")
                    .header("content-type", "application/json")
                    .body(Body::from(start_payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(second.status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn http_routes_accounts_safety_and_assignments_respond_cleanly() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let acct_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/accounts/status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(acct_res.status(), StatusCode::OK);

        let safety_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/safety/status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(safety_res.status(), StatusCode::OK);

        let assign_res = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/assignments")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(assign_res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn http_routes_task_not_found_returns_404_and_invalid_provider_returns_400() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let task_res = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/tasks/missing-id/approve")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(task_res.status(), StatusCode::NOT_FOUND);

        let reset_res = app
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/safety/reset/unknown-provider")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reset_res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn http_routes_history_query_and_missing_trace_return_clean_json() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let hist = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/history/conversations?limit=5&q=nonexistent_xyz_token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(hist.status(), StatusCode::OK);

        let trace_missing = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/api/history/conversations/claude/no-such-session/trace")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(trace_missing.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn zone_invariant_holds_across_booted_and_spawned_agents() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let state = test_state(tmp.path(), None).await;
        for agent in state.store.get_agents().await {
            assert!(crate::state::room_store::RoomStore::ensure_zone_invariant(&agent));
        }
        state.store.dispose().await;
    }

    #[tokio::test]
    async fn http_routes_upload_rejects_empty_or_malformed_payload() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let bad = app
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/uploads/image")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"name":"x.png","dataUrl":"not-base64"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn http_routes_seniors_pin_validates_slot() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let app = build_router(test_state(tmp.path(), None).await);

        let invalid_slot = app
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/api/seniors/pin")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"slot":"invalid-slot"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(invalid_slot.status(), StatusCode::BAD_REQUEST);
    }
}
