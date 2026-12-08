export type AgentProvider = 'claude' | 'codex' | 'gemini';

export type AgentTier = 0 | 1 | 2 | 3; // 0: Director, 1: Senior, 2: Middle, 3: Junior

export type SeniorSlot = 'claude-main' | 'agy-main';

export type QuotaAccessMode = 'local-read-only' | 'active-account-dispatch';

export type DelegationStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface AgentHierarchyMeta {
  tier: AgentTier;
  seniorSlot?: SeniorSlot;
  parentAgentId?: string;
  parentRawId?: string;
  rootAgentId?: string;
  rootSeniorId?: string;
  assignedSeniorId?: string;
  nestingDepth: number;
  subagentIds?: string[];
  subagentCount?: number;
  subagentType?: string;
  resumable: boolean;
  resumeKind:
    | 'claude-resume'
    | 'agy-conversation'
    | 'agy-ls-service'
    | 'codex-resume'
    | 'managed-turn'
    | 'none';
}

export interface PinnedSeniorBinding {
  slot: SeniorSlot;
  provider: 'claude' | 'gemini';
  agentId: string;
  cliSessionId?: string;
  cwd: string;
  model?: string;
  effort?: ReasoningEffort;
  pinnedAt: string;
  autoResumeOnBoot: boolean;
}

export interface DelegationAssignment {
  id: string;
  fromTier: AgentTier;
  fromAgentId: string;
  toTier: AgentTier;
  toAgentId: string;
  targetSessionRawId?: string;
  taskTitle: string;
  prompt: string;
  cwd: string;
  allowEdits: boolean;
  status: DelegationStatus;
  dispatchMode: 'new-session' | 'resume-middle' | 'live-inbox' | 'ls-conversation';
  resultSummary?: string;
  errorDetail?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ActiveAccountIdentity {
  provider: AgentProvider;
  accountId?: string;
  email?: string;
  orgName?: string;
  rateLimitTier?: string;
  authSource: 'oauth' | 'api_key' | 'cli_session' | 'ls_daemon' | 'none';
  dispatchReady: boolean;
  detail: string;
}

export interface HistoricalConversationSummary {
  id: string;
  rawId: string;
  provider: AgentProvider;
  title: string;
  preview: string;
  agentName?: string;
  cwd: string;
  repoName: string;
  projectId?: string;
  status?: string;
  source?: string;
  updatedAt: string;
  lastUserInputAt?: string;
  stepCount?: number;
  nestingDepth: number;
  parentRawId?: string;
  subagentCount: number;
  matchSnippet?: string;
  model?: string;
  killed?: boolean;
  resumable: boolean;
  quotaMode: 'local-read-only';
}

export interface HistoricalContextDigest {
  id: string;
  rawId: string;
  provider: AgentProvider;
  title: string;
  cwd: string;
  updatedAt: string;
  userPrompts: string[];
  assistantOutputs: string[];
  touchedFilesOrTools: string[];
  subagents: Array<{
    id: string;
    rawId: string;
    agentType?: string;
    summary: string;
    updatedAt: string;
  }>;
  digestMarkdown: string;
  quotaMode: 'local-read-only';
}

export interface HistoryQueryParams {
  q?: string;
  provider?: AgentProvider | 'all';
  includeSubagents?: boolean;
  includeKilled?: boolean;
  parentRawId?: string;
  cwd?: string;
  limit?: number;
  offset?: number;
}

export interface HistoryQueryResult {
  items: HistoricalConversationSummary[];
  total: number;
  hasMore: boolean;
  sources: {
    gemini: { available: boolean; total: number; detail?: string };
    claude: { available: boolean; total: number; detail?: string };
    codex: { available: boolean; total: number; detail?: string };
  };
}

export interface ResumeMiddleRequest {
  provider: AgentProvider;
  rawId: string;
  prompt?: string;
  cwd?: string;
  assignedSeniorId?: string;
  transport?: 'cli' | 'ls-service' | 'live-inbox';
  allowEdits?: boolean;
  autoMode?: boolean;
  model?: string;
  effort?: ReasoningEffort;
  targetTier?: 2 | 3;
  parentAgentId?: string;
  dryRun?: boolean;
}

export interface DelegateTaskRequest {
  fromAgentId?: string;
  toAgentId: string;
  title?: string;
  prompt: string;
  cwd?: string;
  attachHistoryIds?: string[];
  allowEdits?: boolean;
  autoMode?: boolean;
  expectReply?: boolean;
  waitSeconds?: number;
  dryRun?: boolean;
}

export interface HandoffPulse {
  id: string;
  fromAgentId: string;
  toAgentId: string;
  chain?: string[];
  label?: string;
  startedAt: string;
}

export type AgentStatus =
  | 'working'
  | 'waiting'
  | 'idle'
  | 'offline'
  | 'error';

export type AgentSource =
  | 'vscode'
  | 'terminal'
  | 'claude-app'
  | 'codex-app'
  | 'antigravity-app'
  | 'sdk'
  | 'managed';

export interface ActivityEntry {
  id: string;
  timestamp: string;
  kind: 'user' | 'assistant' | 'tool' | 'system' | 'meeting';
  label: string;
  text: string;
  toolCallId?: string;
  toolInput?: string;
  toolOutput?: string;
  toolStatus?: 'running' | 'done' | 'error';
  fileExt?: string;
}

export interface TracePlanStep {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface ToolCallTraceItem {
  id: string;
  stepIndex?: number;
  timestamp: string;
  toolName: string;
  summary: string;
  detail?: string;
  status?: 'running' | 'done' | 'error';
  category?:
    | 'analyze'
    | 'edit'
    | 'create'
    | 'command'
    | 'search'
    | 'web'
    | 'subagent'
    | 'plan'
    | 'other';
  verb?: string;
  target?: string;
  fileExt?: string;
  addedLines?: number;
  removedLines?: number;
  output?: string;
}

export interface AgentTraceDetails {
  agentId: string;
  provider: AgentProvider;
  rawId: string;
  title: string;
  status: AgentStatus;
  model?: string;
  subagentType?: string;
  parentAgentId?: string;
  startedAt?: string;
  updatedAt: string;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  initialPrompt?: string;
  currentAction?: string;
  currentFocus?: string;
  planSteps?: TracePlanStep[];
  toolCalls: ToolCallTraceItem[];
  transcript: ActivityEntry[];
  transcriptPath?: string;
}

export interface AgentSession {
  /** Stable unified ID, e.g. "claude:<sessionId>", "codex:<threadId>", "gemini:<conversationId>" */
  id: string;
  rawId: string;
  provider: AgentProvider;
  /** Managed sessions only: whether this session may edit files without approval */
  allowEdits?: boolean;
  /** Managed sessions: auto permission mode (also runs commands without prompts) */
  autoMode?: boolean;
  name: string;
  originalName?: string;
  role: string;
  status: AgentStatus;
  waitingFor?: string;
  source: AgentSource;
  sourceLabel: string;
  cwd: string;
  repoName: string;
  model?: string;
  pid?: number;
  updatedAt: string;
  startedAt?: string;
  currentTask: string;
  lastMessage?: string;
  /** Partial live stdout/token preview while an agent turn is actively streaming */
  streamingText?: string;
  canReceiveMessages: boolean;
  messagingNote?: string;
  inboundPolicy?: string;
  isLiveProcess: boolean;
  isManaged: boolean;
  isMeetingOnly?: boolean;
  inMeeting: boolean;
  zone: 'desk' | 'meeting' | 'rest' | 'attention';
  handoffTargetId?: string;
  handoffLabel?: string;
  inactiveHours: number;
  recentActivity: ActivityEntry[];
  /** 4-tier hierarchy metadata (Director -> Senior -> Middle -> Junior) */
  hierarchy?: AgentHierarchyMeta;
  isPinnedSenior?: boolean;
  isHistorical?: boolean;
  isSubagent?: boolean;
  parentAgentId?: string;
  parentRawId?: string;
  nestingDepth?: number;
  subagentType?: string;
  squadColor?: string;
  gitBranch?: string;
  stepCount?: number;
  recalledFromSessionId?: string;
  quotaMode?: QuotaAccessMode;
  /** Concise live description of the latest tool call or action */
  currentAction?: string;
  toolCallCount?: number;
  totalTokens?: number;
  durationMs?: number;
}

export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface MeetingRoleSpec {
  role: string;
  provider: AgentProvider;
  model?: string;
  effort?: ReasoningEffort;
  persona?: string;
  name?: string;
}

export type MeetingMode = 'scrum' | 'planning' | 'review' | 'broadcast';

export interface MeetingMessage {
  id: string;
  timestamp: string;
  senderId: string; // 'user' | 'system' | AgentSession['id']
  senderName: string;
  provider?: AgentProvider;
  role?: string;
  content: string;
  mentions?: string[];
  kind?: 'chat' | 'proposal' | 'critique' | 'pass' | 'execution' | 'system';
  round?: number;
  executionStep?: {
    index: number;
    total: number;
    status: ExecutionStepStatus;
  };
  deliveryStatus?:
    | 'local'
    | 'dry_run'
    | 'sent'
    | 'queued'
    | 'working'
    | 'replied'
    | 'policy_blocked'
    | 'not_observed'
    | 'error';
  detail?: string;
}

export interface PendingReplyInfo {
  agentId: string;
  agentName: string;
  provider: AgentProvider;
  status: string;
  startedAt: string;
}

export type ExecutionStepStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped';

export interface MeetingExecutionStep {
  agentId: string;
  agentName: string;
  role: string;
  provider: AgentProvider;
  order: number;
  status: ExecutionStepStatus;
  customPrompt?: string;
  startedAt?: string;
  completedAt?: string;
  summary?: string;
}

export interface MeetingPlannedAction {
  agentId: string;
  agentName: string;
  role: string;
  provider: AgentProvider;
  order: number;
  summary: string;
  hasSpoken: boolean;
}

export interface MeetingExecutionState {
  running: boolean;
  startedAt: string;
  completedAt?: string;
  currentStepIndex: number;
  allowEdits: boolean;
  steps: MeetingExecutionStep[];
}

export interface MeetingSession {
  id: string;
  active: boolean;
  mode: MeetingMode;
  topic: string;
  agenda: string;
  cwd?: string;
  repoName?: string;
  startedAt: string;
  endedAt?: string;
  participantIds: string[];
  mutedIds?: string[];
  roleAssignments: Record<string, string>;
  messages: MeetingMessage[];
  roundCount?: number;
  roundtableRunning?: boolean;
  execution?: MeetingExecutionState | null;
  activeSpeakerId?: string | null;
  pendingReplies?: PendingReplyInfo[];
  conclusion?: string;
  noteFilePath?: string;
  participantSummary?: Array<{ name: string; role: string; provider: AgentProvider }>;
}

export type TaskStatus = 'backlog' | 'in_progress' | 'review' | 'done';

export interface SprintTask {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  assigneeId?: string;
  assigneeName?: string;
  provider?: AgentProvider;
  assigneeRole?: string;
  assigneeModel?: string;
  assigneeEffort?: ReasoningEffort;
  assigneePersona?: string;
  cwd?: string;
  running?: boolean;
  resultSummary?: string;
  revisionNotes?: string[];
  revisionCount?: number;
  runError?: string;
  priority: 'low' | 'medium' | 'high';
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveryHealth {
  claude: { ok: boolean; count: number; detail: string };
  codex: { ok: boolean; count: number; detail: string };
  gemini: { ok: boolean; count: number; detail: string };
  lastScanAt: string;
}

export interface PendingOrchestrationApproval {
  id: string;
  seniorAgentId: string;
  seniorName: string;
  action: 'spawn_middle' | 'resume_middle';
  provider: AgentProvider;
  name?: string;
  role?: string;
  rawId?: string;
  cwd: string;
  model?: string;
  allowEdits: boolean;
  prompt: string;
  createdAt: string;
  status: 'pending' | 'approved' | 'rejected';
  decisionNote?: string;
}

export interface ProviderSafetyStatus {
  provider: AgentProvider;
  authMode: 'api_key' | 'oauth_consumer' | 'unknown';
  maxConcurrent: number;
  activeCount: number;
  cooldownMs: number;
  cooldownRemainingMs: number;
  circuitOpen: boolean;
  circuitOpenUntil?: string;
  circuitReason?: string;
}

export interface SafetyPolicySnapshot {
  humanApprovalRequired: boolean;
  providers: Record<AgentProvider, ProviderSafetyStatus>;
}

export interface RoomSnapshot {
  agents: AgentSession[];
  meeting: MeetingSession | null;
  meetingHistory: MeetingSession[];
  tasks: SprintTask[];
  health: DiscoveryHealth;
  directorName?: string;
  dismissedCount?: number;
  pinnedSeniors?: Partial<Record<SeniorSlot, PinnedSeniorBinding>>;
  assignments?: DelegationAssignment[];
  pendingApprovals?: PendingOrchestrationApproval[];
  safetyPolicy?: SafetyPolicySnapshot;
  activeAccounts?: Record<AgentProvider, ActiveAccountIdentity>;
  handoffs?: HandoffPulse[];
}

export interface UploadedImageAttachment {
  id: string;
  filename: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  filePath: string;
}

export interface DispatchRequest {
  agentId: string;
  message: string;
  dryRun?: boolean;
  expectReply?: boolean;
  waitSeconds?: number;
}

export interface DispatchResult {
  ok: boolean;
  agentId: string;
  status:
    | 'dry_run'
    | 'sent'
    | 'queued'
    | 'working'
    | 'replied'
    | 'policy_blocked'
    | 'not_observed'
    | 'error';
  reply?: string;
  msgId?: string;
  queuedItem?: string;
  detail?: string;
  inboundPolicy?: unknown;
}

export interface SpawnAgentRequest {
  provider: AgentProvider;
  name: string;
  role: string;
  cwd: string;
  prompt: string;
  model?: string;
  effort?: ReasoningEffort;
  persona?: string;
  launchMode?: 'managed' | 'terminal';
  /** Let this session edit files without approval prompts (default off) */
  allowEdits?: boolean;
  /** Auto permission mode (Claude auto / Codex --approve-for-me / Agy --dangerously-skip-permissions): also runs commands */
  autoMode?: boolean;
  tier?: AgentTier;
  parentId?: string;
  recalledSessionId?: string;
}

export interface ProviderModelOption {
  /** Exact CLI model ID/slug passed to --model / -m */
  id: string;
  /** Human-friendly display name from the provider catalog */
  label: string;
  /** Whether the CLI accepts --effort / model_reasoning_effort for this model */
  supportsEffort: boolean;
  /** Optional group marker ('main' | 'more') */
  section?: 'main' | 'more';
}

export type ProviderCliHealthState = 'ready' | 'needs_auth' | 'broken' | 'not_installed';

export interface ProviderCliStatus {
  provider: AgentProvider;
  label: string;
  installed: boolean;
  runnable: boolean;
  ready: boolean;
  binaryPath: string | null;
  version: string | null;
  status: ProviderCliHealthState;
  detail: string;
  installHint: string;
}

export interface ProviderHealthReport {
  ok: boolean;
  allReady: boolean;
  readyCount: number;
  installedCount: number;
  totalCount: number;
  providers: Record<AgentProvider, ProviderCliStatus>;
  checkedAt: string;
}

export interface ProviderModelCatalog {
  claude: ProviderModelOption[];
  codex: ProviderModelOption[];
  gemini: ProviderModelOption[];
  cliStatus: Record<AgentProvider, ProviderCliStatus>;
  sources: Record<AgentProvider, string>;
  refreshedAt: string;
}

export type ServerWsEvent =
  | { type: 'snapshot'; payload: RoomSnapshot }
  | { type: 'meeting:message'; payload: MeetingMessage }
  | { type: 'agent:output'; payload: { agentId: string; entry: ActivityEntry } }
  | { type: 'assignment:updated'; payload: DelegationAssignment }
  | { type: 'toast'; payload: { level: 'info' | 'success' | 'warn' | 'error'; text: string } };
