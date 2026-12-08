use crate::discovery::helpers::truncate;
use crate::models::{
    AgentProvider, AgentSession, HistoricalConversationSummary,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum SeniorOrchestrationAction {
    SpawnMiddle {
        provider: AgentProvider,
        name: Option<String>,
        role: Option<String>,
        cwd: Option<String>,
        #[serde(rename = "allowEdits", default)]
        allow_edits: Option<bool>,
        prompt: String,
        model: Option<String>,
    },
    ResumeMiddle {
        provider: AgentProvider,
        #[serde(rename = "rawId")]
        raw_id: String,
        prompt: String,
        cwd: Option<String>,
        #[serde(rename = "allowEdits", default)]
        allow_edits: Option<bool>,
    },
    Delegate {
        #[serde(rename = "toAgentId")]
        to_agent_id: String,
        title: Option<String>,
        prompt: String,
        #[serde(rename = "allowEdits", default)]
        allow_edits: Option<bool>,
    },
}

#[derive(Debug, Clone)]
pub struct ParsedSeniorReply {
    pub actions: Vec<SeniorOrchestrationAction>,
    pub cleaned_text: String,
}

fn orchestrate_block_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)```orchestrate\s*(.*?)\s*```").unwrap())
}

pub fn parse_senior_orchestration_actions(reply: &str) -> ParsedSeniorReply {
    let mut actions = Vec::new();
    for caps in orchestrate_block_re().captures_iter(reply) {
        if let Some(m) = caps.get(1) {
            if let Ok(action) = serde_json::from_str::<SeniorOrchestrationAction>(m.as_str().trim())
            {
                actions.push(action);
            }
        }
    }
    let cleaned_text = orchestrate_block_re()
        .replace_all(reply, "")
        .trim()
        .to_string();
    ParsedSeniorReply {
        actions,
        cleaned_text,
    }
}

pub struct SeniorPromptContext<'a> {
    pub senior: &'a AgentSession,
    pub user_message: &'a str,
    pub director_name: &'a str,
    pub workspaces: &'a [String],
    pub active_agents: &'a [AgentSession],
    pub recent_history: &'a [HistoricalConversationSummary],
}

pub fn build_senior_coordinator_prompt(ctx: &SeniorPromptContext<'_>) -> String {
    let director = if ctx.director_name.trim().is_empty() {
        "Director"
    } else {
        ctx.director_name.trim()
    };

    let mut lines = vec![
        format!("[SENIOR COORDINATOR CONTEXT: {}]", ctx.senior.name),
        format!("Active repository (cwd): {}", ctx.senior.cwd),
    ];

    if !ctx.workspaces.is_empty() {
        lines.push(format!("Known workspaces: {}", ctx.workspaces.join(", ")));
    }

    if !ctx.active_agents.is_empty() {
        lines.push("\nActive office agents:".to_string());
        for a in ctx.active_agents {
            let task = if a.current_task.trim().is_empty() {
                "idle"
            } else {
                a.current_task.as_str()
            };
            lines.push(format!(
                "- {} [{}] provider={} status={:?} cwd={} currentTask=\"{}\"",
                a.name,
                a.id,
                a.provider.as_str(),
                a.status,
                a.cwd,
                truncate(task, 120)
            ));
        }
    }

    if !ctx.recent_history.is_empty() {
        lines.push("\nRecent historical conversations (reusable with resume_middle):".to_string());
        for h in ctx.recent_history.iter().take(12) {
            lines.push(format!(
                "- rawId=\"{}\" provider={} title=\"{}\" cwd={}",
                h.raw_id,
                h.provider.as_str(),
                truncate(&h.title, 80),
                h.cwd
            ));
        }
    }

    lines.push(format!("\nDirector {}'s message:\n{}", director, ctx.user_message));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AgentSource, AgentStatus, AgentZone};

    #[test]
    fn parse_senior_orchestration_actions_extracts_valid_blocks() {
        let reply = [
            "Delegating backend audit and resuming historical parser investigation.",
            "```orchestrate",
            r#"{"action":"spawn_middle","provider":"claude","name":"Backend Auditor","role":"API Engineer","cwd":"c:\\repos\\personal\\office-of-agents","allowEdits":true,"prompt":"Check Express route error handling."}"#,
            "```",
            "```orchestrate",
            "{ malformed json here }",
            "```",
            "```orchestrate",
            r#"{"action":"resume_middle","provider":"gemini","rawId":"conv-1234-5678","prompt":"Finish Step 3 tests."}"#,
            "```",
        ]
        .join("\n");

        let parsed = parse_senior_orchestration_actions(&reply);
        assert_eq!(parsed.actions.len(), 2);
        match &parsed.actions[0] {
            SeniorOrchestrationAction::SpawnMiddle { name, .. } => {
                assert_eq!(name.as_deref(), Some("Backend Auditor"));
            }
            _ => panic!("expected spawn_middle"),
        }
        match &parsed.actions[1] {
            SeniorOrchestrationAction::ResumeMiddle { raw_id, .. } => {
                assert_eq!(raw_id, "conv-1234-5678");
            }
            _ => panic!("expected resume_middle"),
        }
        assert!(parsed.cleaned_text.contains("Delegating backend audit"));
    }

    #[test]
    fn build_senior_coordinator_prompt_includes_current_task_and_director_name() {
        let senior = AgentSession {
            id: "managed:claude:senior-claude-main".into(),
            raw_id: "senior-claude-main".into(),
            provider: AgentProvider::Claude,
            allow_edits: Some(true),
            auto_mode: Some(true),
            name: "Claude Main".into(),
            original_name: None,
            role: "Senior Coordinator".into(),
            status: AgentStatus::Idle,
            waiting_for: None,
            source: AgentSource::Managed,
            source_label: "Pinned Senior Lead".into(),
            cwd: r"c:\repos\sensa-app".into(),
            repo_name: "sensa-app".into(),
            model: None,
            pid: None,
            updated_at: "2026-12-07T08:00:00Z".into(),
            started_at: None,
            current_task: "Coordinate sprints".into(),
            last_message: None,
            streaming_text: None,
            can_receive_messages: true,
            messaging_note: None,
            inbound_policy: None,
            is_live_process: true,
            is_managed: true,
            is_meeting_only: None,
            in_meeting: false,
            zone: AgentZone::Desk,
            handoff_target_id: None,
            handoff_label: None,
            inactive_hours: 0.0,
            recent_activity: Vec::new(),
            hierarchy: None,
            is_pinned_senior: Some(true),
            is_historical: None,
            is_subagent: None,
            parent_agent_id: None,
            parent_raw_id: None,
            nesting_depth: None,
            subagent_type: None,
            squad_color: None,
            git_branch: None,
            step_count: None,
            recalled_from_session_id: None,
            quota_mode: None,
            current_action: None,
            tool_call_count: None,
            total_tokens: None,
            duration_ms: None,
        };
        let worker = AgentSession {
            id: "claude:worker-1".into(),
            raw_id: "worker-1".into(),
            name: "Owen".into(),
            current_task: "Migrating Axum routes".into(),
            ..senior.clone()
        };
        let history = [HistoricalConversationSummary {
            id: "claude:abc-123".into(),
            raw_id: "abc-123".into(),
            provider: AgentProvider::Claude,
            title: "LoRaWAN decoder investigation".into(),
            preview: "Checked Tektelic codecs".into(),
            agent_name: None,
            cwd: r"c:\repos\sensa-app".into(),
            repo_name: "sensa-app".into(),
            project_id: None,
            status: None,
            source: None,
            updated_at: "2026-12-07T08:00:00Z".into(),
            last_user_input_at: None,
            step_count: None,
            nesting_depth: 0,
            parent_raw_id: None,
            subagent_count: 1,
            match_snippet: None,
            model: None,
            killed: None,
            resumable: true,
            quota_mode: "local-read-only".into(),
        }];

        let prompt = build_senior_coordinator_prompt(&SeniorPromptContext {
            senior: &senior,
            user_message: "Ask Owen about route progress",
            director_name: "Alice",
            workspaces: &[r"c:\repos\sensa-app".into()],
            active_agents: &[worker],
            recent_history: &history,
        });

        assert!(prompt.contains("Active repository (cwd): c:\\repos\\sensa-app"));
        assert!(prompt.contains("rawId=\"abc-123\""));
        assert!(prompt.contains("currentTask=\"Migrating Axum routes\""));
        assert!(prompt.contains("Director Alice's message:"));
    }
}
