use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentProvider {
    Claude,
    Codex,
    Gemini,
}

impl AgentProvider {
    pub fn as_str(&self) -> &'static str {
        match self {
            AgentProvider::Claude => "claude",
            AgentProvider::Codex => "codex",
            AgentProvider::Gemini => "gemini",
        }
    }

    pub fn from_str_lossy(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "claude" => Some(AgentProvider::Claude),
            "codex" => Some(AgentProvider::Codex),
            "gemini" | "agy" | "antigravity" => Some(AgentProvider::Gemini),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SeniorSlot {
    ClaudeMain,
    AgyMain,
}

impl SeniorSlot {
    pub fn as_str(&self) -> &'static str {
        match self {
            SeniorSlot::ClaudeMain => "claude-main",
            SeniorSlot::AgyMain => "agy-main",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "claude-main" => Some(SeniorSlot::ClaudeMain),
            "agy-main" => Some(SeniorSlot::AgyMain),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    Low,
    Medium,
    High,
}

impl ReasoningEffort {
    pub fn as_str(&self) -> &'static str {
        match self {
            ReasoningEffort::Low => "low",
            ReasoningEffort::Medium => "medium",
            ReasoningEffort::High => "high",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    Working,
    Waiting,
    Idle,
    Offline,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentSource {
    Vscode,
    Terminal,
    ClaudeApp,
    CodexApp,
    AntigravityApp,
    Sdk,
    Managed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentZone {
    Desk,
    Meeting,
    Rest,
    Attention,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QuotaAccessMode {
    LocalReadOnly,
    ActiveAccountDispatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    User,
    Assistant,
    Tool,
    System,
    Meeting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolRunStatus {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub id: String,
    pub timestamp: String,
    pub kind: ActivityKind,
    pub label: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_input: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_status: Option<ToolRunStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_ext: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHierarchyMeta {
    pub tier: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub senior_slot: Option<SeniorSlot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_raw_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_senior_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assigned_senior_id: Option<String>,
    pub nesting_depth: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    pub resumable: bool,
    pub resume_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedSeniorBinding {
    pub slot: SeniorSlot,
    pub provider: AgentProvider,
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_session_id: Option<String>,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<ReasoningEffort>,
    pub pinned_at: String,
    pub auto_resume_on_boot: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DelegationStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationAssignment {
    pub id: String,
    pub from_tier: u8,
    pub from_agent_id: String,
    pub to_tier: u8,
    pub to_agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_session_raw_id: Option<String>,
    pub task_title: String,
    pub prompt: String,
    pub cwd: String,
    pub allow_edits: bool,
    pub status: DelegationStatus,
    pub dispatch_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAccountIdentity {
    pub provider: AgentProvider,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_tier: Option<String>,
    pub auth_source: String,
    pub dispatch_ready: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoricalConversationSummary {
    pub id: String,
    pub raw_id: String,
    pub provider: AgentProvider,
    pub title: String,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    pub cwd: String,
    pub repo_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_user_input_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_count: Option<u32>,
    pub nesting_depth: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_raw_id: Option<String>,
    pub subagent_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub match_snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub killed: Option<bool>,
    pub resumable: bool,
    pub quota_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoricalSubagentSummary {
    pub id: String,
    pub raw_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    pub summary: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoricalContextDigest {
    pub id: String,
    pub raw_id: String,
    pub provider: AgentProvider,
    pub title: String,
    pub cwd: String,
    pub updated_at: String,
    pub user_prompts: Vec<String>,
    pub assistant_outputs: Vec<String>,
    pub touched_files_or_tools: Vec<String>,
    pub subagents: Vec<HistoricalSubagentSummary>,
    pub digest_markdown: String,
    pub quota_mode: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQueryParams {
    pub q: Option<String>,
    pub provider: Option<String>,
    pub include_subagents: Option<bool>,
    pub include_killed: Option<bool>,
    pub parent_raw_id: Option<String>,
    pub cwd: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySourceStatus {
    pub available: bool,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuerySources {
    pub gemini: HistorySourceStatus,
    pub claude: HistorySourceStatus,
    pub codex: HistorySourceStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQueryResult {
    pub items: Vec<HistoricalConversationSummary>,
    pub total: usize,
    pub has_more: bool,
    pub sources: HistoryQuerySources,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPulse {
    pub id: String,
    pub from_agent_id: String,
    pub to_agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chain: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TracePlanStep {
    pub title: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallTraceItem {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_index: Option<u32>,
    pub timestamp: String,
    pub tool_name: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ToolRunStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_ext: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added_lines: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed_lines: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTraceDetails {
    pub agent_id: String,
    pub provider: AgentProvider,
    pub raw_id: String,
    pub title: String,
    pub status: AgentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_focus: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_steps: Option<Vec<TracePlanStep>>,
    pub tool_calls: Vec<ToolCallTraceItem>,
    pub transcript: Vec<ActivityEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub id: String,
    pub raw_id: String,
    pub provider: AgentProvider,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_edits: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_mode: Option<bool>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_name: Option<String>,
    pub role: String,
    pub status: AgentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_for: Option<String>,
    pub source: AgentSource,
    pub source_label: String,
    pub cwd: String,
    pub repo_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub current_task: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streaming_text: Option<String>,
    pub can_receive_messages: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messaging_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inbound_policy: Option<String>,
    pub is_live_process: bool,
    pub is_managed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_meeting_only: Option<bool>,
    pub in_meeting: bool,
    pub zone: AgentZone,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_target_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_label: Option<String>,
    pub inactive_hours: f64,
    #[serde(default)]
    pub recent_activity: Vec<ActivityEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hierarchy: Option<AgentHierarchyMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_pinned_senior: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_historical: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_subagent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_raw_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nesting_depth: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub squad_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recalled_from_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_mode: Option<QuotaAccessMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingRoleSpec {
    pub role: String,
    pub provider: AgentProvider,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<ReasoningEffort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persona: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MeetingMode {
    Scrum,
    Planning,
    Review,
    Broadcast,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingExecutionStepProgress {
    pub index: u32,
    pub total: u32,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingMessage {
    pub id: String,
    pub timestamp: String,
    pub sender_id: String,
    pub sender_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<AgentProvider>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_step: Option<MeetingExecutionStepProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingReplyInfo {
    pub agent_id: String,
    pub agent_name: String,
    pub provider: AgentProvider,
    pub status: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingExecutionStep {
    pub agent_id: String,
    pub agent_name: String,
    pub role: String,
    pub provider: AgentProvider,
    pub order: u32,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingPlannedAction {
    pub agent_id: String,
    pub agent_name: String,
    pub role: String,
    pub provider: AgentProvider,
    pub order: u32,
    pub summary: String,
    pub has_spoken: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingExecutionState {
    pub running: bool,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    pub current_step_index: i32,
    pub allow_edits: bool,
    pub steps: Vec<MeetingExecutionStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingParticipantSummary {
    pub name: String,
    pub role: String,
    pub provider: AgentProvider,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSession {
    pub id: String,
    pub active: bool,
    pub mode: MeetingMode,
    pub topic: String,
    pub agenda: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_name: Option<String>,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub participant_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_ids: Option<Vec<String>>,
    #[serde(default)]
    pub role_assignments: HashMap<String, String>,
    #[serde(default)]
    pub messages: Vec<MeetingMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub round_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub roundtable_running: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<MeetingExecutionState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_speaker_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_replies: Option<Vec<PendingReplyInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note_file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participant_summary: Option<Vec<MeetingParticipantSummary>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Backlog,
    InProgress,
    Review,
    Done,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintTask {
    pub id: String,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<AgentProvider>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_effort: Option<ReasoningEffort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_persona: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_notes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_error: Option<String>,
    pub priority: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDiscoveryHealth {
    pub ok: bool,
    pub count: usize,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryHealth {
    pub claude: ProviderDiscoveryHealth,
    pub codex: ProviderDiscoveryHealth,
    pub gemini: ProviderDiscoveryHealth,
    pub last_scan_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingOrchestrationApproval {
    pub id: String,
    pub senior_agent_id: String,
    pub senior_name: String,
    pub action: String,
    pub provider: AgentProvider,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_id: Option<String>,
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub allow_edits: bool,
    pub prompt: String,
    pub created_at: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSafetyStatus {
    pub provider: AgentProvider,
    pub auth_mode: String,
    pub max_concurrent: usize,
    pub active_count: usize,
    pub cooldown_ms: u64,
    pub cooldown_remaining_ms: u64,
    pub circuit_open: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub circuit_open_until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub circuit_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyProviderMap {
    pub claude: ProviderSafetyStatus,
    pub codex: ProviderSafetyStatus,
    pub gemini: ProviderSafetyStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyPolicySnapshot {
    pub human_approval_required: bool,
    pub providers: SafetyProviderMap,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAccountMap {
    pub claude: ActiveAccountIdentity,
    pub codex: ActiveAccountIdentity,
    pub gemini: ActiveAccountIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSnapshot {
    pub agents: Vec<AgentSession>,
    pub meeting: Option<MeetingSession>,
    pub meeting_history: Vec<MeetingSession>,
    pub tasks: Vec<SprintTask>,
    pub health: DiscoveryHealth,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub director_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dismissed_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_seniors: Option<HashMap<String, PinnedSeniorBinding>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignments: Option<Vec<DelegationAssignment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_approvals: Option<Vec<PendingOrchestrationApproval>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safety_policy: Option<SafetyPolicySnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_accounts: Option<ActiveAccountMap>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoffs: Option<Vec<HandoffPulse>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedImageAttachment {
    pub id: String,
    pub filename: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: usize,
    pub url: String,
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchRequest {
    pub agent_id: String,
    pub message: String,
    pub dry_run: Option<bool>,
    pub expect_reply: Option<bool>,
    pub wait_seconds: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchResult {
    pub ok: bool,
    pub agent_id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub msg_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_item: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inbound_policy: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnAgentRequest {
    pub provider: AgentProvider,
    pub name: String,
    pub role: String,
    pub cwd: String,
    pub prompt: String,
    pub model: Option<String>,
    pub effort: Option<ReasoningEffort>,
    pub persona: Option<String>,
    pub launch_mode: Option<String>,
    pub allow_edits: Option<bool>,
    pub auto_mode: Option<bool>,
    pub tier: Option<u8>,
    pub parent_id: Option<String>,
    pub recalled_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeMiddleRequest {
    pub provider: AgentProvider,
    pub raw_id: String,
    pub prompt: Option<String>,
    pub cwd: Option<String>,
    pub assigned_senior_id: Option<String>,
    pub transport: Option<String>,
    pub allow_edits: Option<bool>,
    pub auto_mode: Option<bool>,
    pub model: Option<String>,
    pub effort: Option<ReasoningEffort>,
    pub target_tier: Option<u8>,
    pub parent_agent_id: Option<String>,
    pub dry_run: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateTaskRequest {
    pub from_agent_id: Option<String>,
    pub to_agent_id: String,
    pub title: Option<String>,
    pub prompt: String,
    pub cwd: Option<String>,
    pub attach_history_ids: Option<Vec<String>>,
    pub allow_edits: Option<bool>,
    pub auto_mode: Option<bool>,
    pub expect_reply: Option<bool>,
    pub wait_seconds: Option<f64>,
    pub dry_run: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelOption {
    pub id: String,
    pub label: String,
    pub supports_effort: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCliStatus {
    pub provider: AgentProvider,
    pub label: String,
    pub installed: bool,
    pub runnable: bool,
    pub ready: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub status: String,
    pub detail: String,
    pub install_hint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCliStatusMap {
    pub claude: ProviderCliStatus,
    pub codex: ProviderCliStatus,
    pub gemini: ProviderCliStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSourceMap {
    pub claude: String,
    pub codex: String,
    pub gemini: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHealthReport {
    pub ok: bool,
    pub all_ready: bool,
    pub ready_count: usize,
    pub installed_count: usize,
    pub total_count: usize,
    pub providers: ProviderCliStatusMap,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelCatalog {
    pub claude: Vec<ProviderModelOption>,
    pub codex: Vec<ProviderModelOption>,
    pub gemini: Vec<ProviderModelOption>,
    pub cli_status: ProviderCliStatusMap,
    pub sources: ProviderSourceMap,
    pub refreshed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum ServerWsEvent {
    #[serde(rename = "snapshot")]
    Snapshot(Box<RoomSnapshot>),
    #[serde(rename = "meeting:message")]
    MeetingMessage(MeetingMessage),
    #[serde(rename = "agent:output")]
    AgentOutput {
        #[serde(rename = "agentId")]
        agent_id: String,
        entry: ActivityEntry,
    },
    #[serde(rename = "assignment:updated")]
    AssignmentUpdated(DelegationAssignment),
    #[serde(rename = "toast")]
    Toast { level: String, text: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumedMiddleEntry {
    pub provider: AgentProvider,
    pub raw_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_agent_id: Option<String>,
    pub cwd: String,
    pub resumed_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    #[serde(default)]
    pub version: Option<u32>,
    #[serde(default)]
    pub director_name: Option<String>,
    #[serde(default)]
    pub meeting: Option<MeetingSession>,
    #[serde(default)]
    pub meeting_history: Vec<MeetingSession>,
    #[serde(default)]
    pub tasks: Vec<SprintTask>,
    #[serde(default)]
    pub custom_roles: HashMap<String, String>,
    #[serde(default)]
    pub custom_names: HashMap<String, String>,
    #[serde(default)]
    pub dismissed_agents: HashMap<String, String>,
    #[serde(default)]
    pub pinned_seniors: HashMap<String, PinnedSeniorBinding>,
    #[serde(default)]
    pub unpinned_seniors: HashMap<String, bool>,
    #[serde(default)]
    pub assignments: Vec<DelegationAssignment>,
    #[serde(default)]
    pub agent_senior_overrides: HashMap<String, String>,
    #[serde(default)]
    pub resumed_middle_sessions: HashMap<String, ResumedMiddleEntry>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_state_roundtrip_matches_ts_v2_schema() {
        let json = r#"{
            "version": 2,
            "meeting": null,
            "meetingHistory": [],
            "tasks": [],
            "customRoles": {},
            "customNames": {},
            "pinnedSeniors": {
                "claude-main": {
                    "slot": "claude-main",
                    "provider": "claude",
                    "agentId": "managed:claude:senior-claude-main",
                    "cliSessionId": "7785ab42-d833-466a-b52d-82a46685326b",
                    "cwd": "C:\\repos\\sensa-app",
                    "pinnedAt": "2026-12-07T07:00:00.000Z",
                    "autoResumeOnBoot": true
                }
            }
        }"#;
        let parsed: PersistedState = serde_json::from_str(json).expect("valid persisted state");
        assert_eq!(parsed.version, Some(2));
        let binding = parsed
            .pinned_seniors
            .get("claude-main")
            .expect("claude-main binding");
        assert_eq!(binding.slot, SeniorSlot::ClaudeMain);
        assert_eq!(binding.provider, AgentProvider::Claude);
        let reserialized = serde_json::to_string(&parsed).expect("serialize back");
        assert!(reserialized.contains("\"autoResumeOnBoot\":true"));
    }
}
