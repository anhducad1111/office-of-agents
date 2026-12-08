import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActiveAccountIdentity,
  AgentHierarchyMeta,
  AgentProvider,
  AgentSession,
  AgentTier,
  DelegateTaskRequest,
  DelegationAssignment,
  DiscoveryHealth,
  DispatchRequest,
  DispatchResult,
  HandoffPulse,
  HistoricalContextDigest,
  HistoryQueryParams,
  HistoryQueryResult,
  MeetingExecutionStep,
  MeetingMessage,
  MeetingMode,
  MeetingPlannedAction,
  MeetingRoleSpec,
  MeetingSession,
  PendingOrchestrationApproval,
  PinnedSeniorBinding,
  ReasoningEffort,
  ResumeMiddleRequest,
  RoomSnapshot,
  SafetyPolicySnapshot,
  SeniorSlot,
  SpawnAgentRequest,
  SprintTask,
  TaskStatus,
} from '../../shared/types.js';
import { discoverAllExternalSessions } from '../discovery/index.js';
import { probeActiveAccounts } from '../discovery/accountProbe.js';
import {
  searchHistoricalConversations,
  summarizeHistoricalConversation,
} from '../discovery/historyRecall.js';
import {
  dispatchToExternalAgent,
  dispatchViaClaudeResume,
  waitForExternalReply,
} from '../orchestrator/dispatcher.js';
import {
  buildSeniorCoordinatorPrompt,
  parseSeniorOrchestrationActions,
} from '../orchestrator/seniorOrchestrator.js';
import { SafetyPolicyGuard } from '../orchestrator/safetyPolicy.js';
import { ManagedAgentPool, sanitizeCliModelArg } from '../orchestrator/managedAgents.js';
import { claudeSessionExistsForCwd } from '../orchestrator/cliCommandBuilder.js';
import { dedupeWorkspacePaths, normalizeWorkspacePath } from '../../shared/pathUtils.js';
import { execFileAsync, execFileCrossPlatform, repoNameFromPath, truncate } from '../discovery/helpers.js';
import { getClaudeBin } from '../discovery/claudeAdapter.js';
import { getCodexCliBin } from '../discovery/codexAdapter.js';
import { getAgyBin } from '../discovery/geminiAdapter.js';

interface PersistedState {
  version?: number;
  meeting: MeetingSession | null;
  meetingHistory: MeetingSession[];
  tasks: SprintTask[];
  customRoles: Record<string, string>;
  customNames: Record<string, string>;
  dismissedAgents?: Record<string, string>;
  pinnedSeniors?: Partial<Record<SeniorSlot, PinnedSeniorBinding>>;
  unpinnedSeniors?: Partial<Record<SeniorSlot, boolean>>;
  assignments?: DelegationAssignment[];
  agentSeniorOverrides?: Record<string, string>;
  resumedMiddleSessions?: Record<
    string,
    {
      provider: AgentProvider;
      rawId: string;
      managedAgentId?: string;
      cwd: string;
      resumedAt: string;
    }
  >;
}

const DATA_DIR = process.env.OFFICE_OF_AGENTS_DATA_DIR
  ? path.resolve(process.env.OFFICE_OF_AGENTS_DATA_DIR)
  : path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'room-state.json');
const STATE_TMP_FILE = `${STATE_FILE}.tmp`;
const STATE_BAK_FILE = `${STATE_FILE}.bak`;
/** Minimum gap between snapshot broadcasts (~16 fps is plenty for a status UI). */
const SNAPSHOT_COALESCE_MS = 60;
/** Debounce for persisting state; mutations often come in bursts. */
const SAVE_DEBOUNCE_MS = 400;
const NOTES_DIR = path.join(DATA_DIR, 'meeting-notes');

export class MeetingAlreadyActiveError extends Error {
  constructor(topic: string) {
    super(
      `Meeting "${topic}" is still active. Mark the current meeting as ended before starting a new one.`
    );
    this.name = 'MeetingAlreadyActiveError';
  }
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'meeting'
  );
}

// Multi-agent silence / pass token detection so agents don't flood with empty echoes
const PASS_EXACT_MARKERS = new Set(['[PASS]', 'PASS', '[SILENT]', 'SILENT', 'NO_REPLY', 'NO REPLY', 'AGREE']);
const SILENT_DIRECTIVE_RE = /(?:no[-_ ]?reply|silent)(?![A-Za-z0-9_])/i;

function isPassOrSilentReply(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return true;
  if (cleaned.length <= 48 && PASS_EXACT_MARKERS.has(cleaned.replace(/[.!]+$/, '').toUpperCase())) {
    return true;
  }
  if (cleaned.length <= 32 && SILENT_DIRECTIVE_RE.test(cleaned)) {
    return true;
  }
  return false;
}

function extractMentionedAgents(text: string, agents: AgentSession[]): AgentSession[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const matched: AgentSession[] = [];
  for (const a of agents) {
    const token = `@${a.name.toLowerCase()}`;
    if (lower.includes(token)) {
      matched.push(a);
    }
  }
  return matched;
}

const PRESET_NAMES = [
  'Cory',
  'Ben',
  'Maya',
  'Luke',
  'Aria',
  'Noah',
  'Chloe',
  'Leo',
  'Zoe',
  'Sam',
  'Nora',
  'Kai',
  'Mina',
  'Evan',
  'Sora',
  'Toby',
  'Liam',
  'Iris',
  'Owen',
  'Ruby',
  'Max',
  'Jules',
  'Eli',
  'Hana',
];

const PRESET_ROLES = [
  'Backend Engineer',
  'Full-Stack Engineer',
  'Systems Engineer',
  'Frontend Engineer',
  'Platform Engineer',
  'API Architect',
  'Code Reviewer',
  'DevOps Engineer',
];

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pickPresetName(agentId: string, usedNames: Set<string>): string {
  const start = stableHash(agentId) % PRESET_NAMES.length;
  for (let offset = 0; offset < PRESET_NAMES.length; offset++) {
    const candidate = PRESET_NAMES[(start + offset) % PRESET_NAMES.length];
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
  }
  const fallback = `${PRESET_NAMES[start]}-${(stableHash(agentId) % 90) + 10}`;
  usedNames.add(fallback);
  return fallback;
}

function pickPresetRole(agent: AgentSession): string {
  if (agent.role && !['Software Engineer', 'Codex Engineer', 'Antigravity / Gemini Agent'].includes(agent.role)) {
    return agent.role;
  }
  return PRESET_ROLES[stableHash(agent.id + ':role') % PRESET_ROLES.length];
}

export class RoomStore {
  private externalAgents: AgentSession[] = [];
  private health: DiscoveryHealth = {
    claude: { ok: true, count: 0, detail: 'Initializing…' },
    codex: { ok: true, count: 0, detail: 'Initializing…' },
    gemini: { ok: true, count: 0, detail: 'Initializing…' },
    lastScanAt: new Date().toISOString(),
  };

  private meeting: MeetingSession | null = null;
  private meetingHistory: MeetingSession[] = [];
  private tasks: SprintTask[] = [];
  private customRoles: Record<string, string> = {};
  private customNames: Record<string, string> = {};
  private dismissedAgents: Record<string, string> = {};
  private pinnedSeniors: Partial<Record<SeniorSlot, PinnedSeniorBinding>> = {};
  private unpinnedSeniors: Partial<Record<SeniorSlot, boolean>> = {};
  private assignments: DelegationAssignment[] = [];
  private agentSeniorOverrides: Record<string, string> = {};
  private resumedMiddleSessions: Record<
    string,
    {
      provider: AgentProvider;
      rawId: string;
      managedAgentId?: string;
      cwd: string;
      resumedAt: string;
    }
  > = {};
  private activeAccounts: Record<AgentProvider, ActiveAccountIdentity> = probeActiveAccounts();
  private handoffs: HandoffPulse[] = [];
  private pendingApprovals: PendingOrchestrationApproval[] = [];
  private safetyGuard = new SafetyPolicyGuard();
  private pool: ManagedAgentPool;
  private listeners = new Set<(snapshot: RoomSnapshot) => void>();
  private messageListeners = new Set<(msg: MeetingMessage) => void>();
  private assignmentListeners = new Set<(assignment: DelegationAssignment) => void>();
  private scanning = false;
  private meetingAbort: AbortController | null = null;
  private roundtableAbort: AbortController | null = null;
  private executionAbort: AbortController | null = null;
  private executingAgentId: string | null = null;
  private scheduledDeskAgentIds = new Set<string>();
  private postExecutionRestIds = new Set<string>();
  private activeHandoff: { fromAgentId: string; toAgentId: string; label: string } | null = null;

  constructor() {
    this.loadState();
    // Last-chance synchronous flush so debounced writes are never lost on exit.
    process.on('exit', () => this.flushState());
    this.pool = new ManagedAgentPool({
      onChange: () => this.emitSnapshot(),
      onTurnComplete: (agentId, replyText, ok, errorDetail) => {
        this.handleManagedTurnComplete(agentId, replyText, ok, errorDetail).catch((err) => {
          console.error('[room] managed turn follow-up failed:', err);
        });
      },
    });
    this.rehydratePinnedSeniors();
  }

  subscribe(listener: (snapshot: RoomSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeMeetingMessages(listener: (msg: MeetingMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  subscribeAssignments(listener: (assignment: DelegationAssignment) => void): () => void {
    this.assignmentListeners.add(listener);
    return () => this.assignmentListeners.delete(listener);
  }

  private emitAssignmentUpdate(assignment: DelegationAssignment) {
    for (const fn of this.assignmentListeners) {
      try {
        fn(assignment);
      } catch {
        // ignore listener failure
      }
    }
  }

  /**
   * Coalesce bursts (streaming tokens, multi-step mutations) into one broadcast per tick:
   * building + serializing a full snapshot is the most expensive thing the server does.
   */
  private emitTimer: NodeJS.Timeout | null = null;
  private emitSnapshot() {
    if (this.emitTimer || this.listeners.size === 0) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      if (this.listeners.size === 0) return;
      const snap = this.getSnapshot();
      for (const fn of this.listeners) {
        try {
          fn(snap);
        } catch (err) {
          console.error('[room] snapshot listener failed:', err);
        }
      }
    }, SNAPSHOT_COALESCE_MS);
  }

  private emitMeetingMessage(msg: MeetingMessage) {
    for (const fn of this.messageListeners) {
      fn(msg);
    }
  }

  private loadState() {
    try {
      const parsed = this.readStateFile();
      if (parsed) {
        this.meeting = null;
        this.meetingHistory = Array.isArray(parsed.meetingHistory) ? parsed.meetingHistory : [];
        // If a meeting was active when the server stopped/restarted, preserve it in history
        // so the user never loses the chat thread and can Gather & Resume it immediately.
        if (parsed.meeting && parsed.meeting.id) {
          const archived: MeetingSession = {
            ...parsed.meeting,
            active: false,
            roundtableRunning: false,
            activeSpeakerId: null,
            pendingReplies: [],
            endedAt: parsed.meeting.endedAt || new Date().toISOString(),
          };
          this.meetingHistory = [
            archived,
            ...this.meetingHistory.filter((m) => m.id !== archived.id),
          ].slice(0, 30);
        }
        this.tasks = Array.isArray(parsed.tasks)
          ? parsed.tasks.map((t) => ({ ...t, running: false }))
          : [];
        this.customRoles = parsed.customRoles ?? {};
        this.customNames = parsed.customNames ?? {};
        this.dismissedAgents = parsed.dismissedAgents ?? {};
        this.pinnedSeniors = parsed.pinnedSeniors ?? {};
        this.unpinnedSeniors = parsed.unpinnedSeniors ?? {};
        this.assignments = Array.isArray(parsed.assignments)
          ? parsed.assignments.slice(0, 100).map((a) =>
              a.status === 'running'
                ? {
                    ...a,
                    status: 'failed',
                    errorDetail: 'Server restarted mid-execution',
                    updatedAt: new Date().toISOString(),
                  }
                : a
            )
          : [];
        this.agentSeniorOverrides = parsed.agentSeniorOverrides ?? {};
        this.resumedMiddleSessions = parsed.resumedMiddleSessions ?? {};
      }
    } catch (err) {
      console.error('[room] state restore failed, starting fresh:', err);
    }
  }

  private rehydratePinnedSeniors() {
    const fallbackCwd = normalizeWorkspacePath(process.cwd());
    for (const slot of ['claude-main', 'agy-main'] as const) {
      if (this.unpinnedSeniors[slot]) continue;
      let binding = this.pinnedSeniors[slot];
      const expectedProvider: 'claude' | 'gemini' = slot === 'claude-main' ? 'claude' : 'gemini';
      if (!binding) {
        binding = {
          slot,
          provider: expectedProvider,
          agentId: `managed:${expectedProvider}:senior-${slot}`,
          cwd: fallbackCwd,
          pinnedAt: new Date().toISOString(),
          autoResumeOnBoot: true,
        };
        this.pinnedSeniors[slot] = binding;
      } else if (!binding.autoResumeOnBoot) {
        continue;
      }
      if (binding.agentId.startsWith('managed:')) {
        const targetCwd = binding.cwd || fallbackCwd;
        binding.model = sanitizeCliModelArg(binding.model);
        if (
          binding.provider === 'claude' &&
          binding.cliSessionId &&
          !claudeSessionExistsForCwd(binding.cliSessionId, targetCwd)
        ) {
          binding.cliSessionId = undefined;
          this.saveState();
        }
        this.pool.attachResumableSession({
          id: binding.agentId,
          provider: binding.provider,
          cliSessionId: binding.cliSessionId,
          name: slot === 'claude-main' ? 'Claude Main' : 'AGY Main',
          role: 'Senior Coordinator',
          cwd: targetCwd,
          model: binding.model,
          effort: binding.effort,
          allowEdits: true,
          autoMode: true,
          tier: 1,
          seniorSlot: slot,
        });
      }
    }
  }

  /** Read the state file; if it is corrupt, keep a copy for inspection and fall back to .bak. */
  private readStateFile(): Partial<PersistedState> | null {
    for (const file of [STATE_FILE, STATE_BAK_FILE]) {
      if (!fs.existsSync(file)) continue;
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PersistedState>;
      } catch (err) {
        console.error(`[room] ${path.basename(file)} is corrupt:`, err);
        try {
          fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`);
        } catch {
          // best effort
        }
      }
    }
    return null;
  }

  private saveTimer: NodeJS.Timeout | null = null;
  private stateDirty = false;
  private lastBackupMs = 0;

  /** Schedule a debounced, atomic write of the persisted state. */
  private saveState() {
    this.stateDirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushState();
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref();
  }

  /** Write pending state now (tmp file + rename so a crash can never leave a half-written file). */
  flushState() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.stateDirty) return;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const payload: PersistedState = {
        version: 2,
        meeting: this.meeting,
        meetingHistory: this.meetingHistory.slice(0, 20),
        tasks: this.tasks,
        customRoles: this.customRoles,
        customNames: this.customNames,
        dismissedAgents: this.dismissedAgents,
        pinnedSeniors: this.pinnedSeniors,
        unpinnedSeniors: this.unpinnedSeniors,
        assignments: this.assignments.slice(0, 100),
        agentSeniorOverrides: this.agentSeniorOverrides,
        resumedMiddleSessions: this.resumedMiddleSessions,
      };
      const nowMs = Date.now();
      if (nowMs - this.lastBackupMs > 60_000 && fs.existsSync(STATE_FILE)) {
        this.lastBackupMs = nowMs;
        fs.copyFileSync(STATE_FILE, STATE_BAK_FILE);
      }
      fs.writeFileSync(STATE_TMP_FILE, JSON.stringify(payload), 'utf8');
      fs.renameSync(STATE_TMP_FILE, STATE_FILE);
      this.stateDirty = false;
    } catch (err) {
      console.error('[room] failed to persist state:', err);
    }
  }

  /** Graceful shutdown: persist state, stop CLI children, cancel timers. */
  dispose() {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.pool.dispose();
    this.flushState();
  }

  async refreshDiscovery(): Promise<RoomSnapshot> {
    if (this.scanning) return this.getSnapshot();
    this.scanning = true;
    try {
      const { sessions, health } = await discoverAllExternalSessions();
      this.externalAgents = sessions;
      this.health = health;
      this.activeAccounts = probeActiveAccounts();
      this.emitSnapshot();
      return this.getSnapshot();
    } finally {
      this.scanning = false;
    }
  }

  private getSquadColor(provider: AgentProvider): string {
    if (provider === 'claude') return '#d97757';
    if (provider === 'gemini') return '#6b95e8';
    return '#3fa896';
  }

  getAgents(): AgentSession[] {
    const activeParticipantSet = new Set(
      this.meeting?.active ? this.meeting.participantIds : []
    );
    const now = Date.now();
    const MAX_IDLE_HOURS = 4;
    const merged = [...this.pool.list(), ...this.externalAgents];
    const visible: AgentSession[] = [];
    const usedNames = new Set<string>(Object.values(this.customNames));

    const pinnedSlotByAgentId = new Map<string, SeniorSlot>();
    for (const slot of ['claude-main', 'agy-main'] as const) {
      const binding = this.pinnedSeniors[slot];
      if (binding) pinnedSlotByAgentId.set(binding.agentId, slot);
    }
    const activeAssignedAgentIds = new Set(
      this.assignments
        .filter((x) => x.status === 'running' || x.status === 'queued')
        .map((x) => x.toAgentId)
    );

    for (const a of merged) {
      const updatedMs = new Date(a.updatedAt).getTime();
      const inactiveHours =
        Number.isFinite(updatedMs) && updatedMs > 0
          ? Math.max(0, (now - updatedMs) / (1000 * 60 * 60))
          : 999;
      const inMeeting = activeParticipantSet.has(a.id);
      const isActivelyWorking = a.status === 'working' || a.status === 'waiting';
      const pinnedSlot = pinnedSlotByAgentId.get(a.id) ?? a.hierarchy?.seniorSlot;
      const isPinnedSenior = Boolean(pinnedSlot) || Boolean(a.isPinnedSenior);
      const isAssignedMiddle = activeAssignedAgentIds.has(a.id) || Boolean(this.resumedMiddleSessions[a.id]);

      // Respect user "Say Bye" dismissals for resting external sessions unless they actively resume work later
      const dismissedAt = this.dismissedAgents[a.id];
      if (dismissedAt && !inMeeting && !isPinnedSenior) {
        const dismissedMs = Date.parse(dismissedAt) || 0;
        if (isActivelyWorking && updatedMs > dismissedMs) {
          delete this.dismissedAgents[a.id];
        } else {
          continue;
        }
      }

      // Exempt pinned Seniors and active assigned Middle sessions from 4h expiration
      if (!isActivelyWorking && !inMeeting && !isPinnedSenior && !isAssignedMiddle && inactiveHours > MAX_IDLE_HOURS) {
        continue;
      }

      const isScheduledAtDesk =
        this.executingAgentId === a.id || this.scheduledDeskAgentIds.has(a.id);
      const isRestingAfterSchedule = this.postExecutionRestIds.has(a.id);
      const effectiveInMeeting = inMeeting && !isScheduledAtDesk && !isRestingAfterSchedule;
      const zone: AgentSession['zone'] = isScheduledAtDesk
        ? 'desk'
        : isRestingAfterSchedule
          ? 'rest'
          : effectiveInMeeting
            ? 'meeting'
            : isPinnedSenior
              ? 'desk'
              : a.status === 'waiting'
                ? 'attention'
                : a.status === 'working'
                  ? 'desk'
                  : 'rest';
      const handoff =
        this.activeHandoff && this.activeHandoff.fromAgentId === a.id
          ? this.activeHandoff
          : null;

      const customName = this.customNames[a.id];
      const defaultSeniorName =
        pinnedSlot === 'claude-main' ? 'Claude Main' : pinnedSlot === 'agy-main' ? 'AGY Main' : undefined;
      const displayName = customName
        ? customName
        : defaultSeniorName
          ? defaultSeniorName
          : a.isManaged || a.isSubagent
            ? a.name
            : pickPresetName(a.id, usedNames);

      const parentId = this.agentSeniorOverrides[a.id] ?? a.parentAgentId ?? a.hierarchy?.parentAgentId;
      const isJunior =
        Boolean(a.isSubagent) ||
        (a.nestingDepth ?? 0) >= 1 ||
        a.hierarchy?.tier === 3;
      const tier: AgentTier = isPinnedSenior ? 1 : isJunior ? 3 : 2;
      const matchingSeniorSlot: SeniorSlot | undefined =
        a.provider === 'claude' ? 'claude-main' : a.provider === 'gemini' ? 'agy-main' : undefined;
      const assignedSeniorId =
        this.agentSeniorOverrides[a.id] ||
        a.hierarchy?.assignedSeniorId ||
        (matchingSeniorSlot ? this.pinnedSeniors[matchingSeniorSlot]?.agentId : undefined);
      const rootSeniorId = isPinnedSenior
        ? a.id
        : assignedSeniorId || (matchingSeniorSlot ? `senior-${matchingSeniorSlot}` : undefined);

      const hierarchy: AgentHierarchyMeta = {
        tier,
        seniorSlot: pinnedSlot,
        parentAgentId: isPinnedSenior ? undefined : parentId || assignedSeniorId,
        parentRawId: a.parentRawId ?? a.hierarchy?.parentRawId,
        rootAgentId: a.hierarchy?.rootAgentId || a.id,
        rootSeniorId,
        assignedSeniorId,
        nestingDepth: tier === 1 ? 0 : tier === 3 ? Math.max(1, a.nestingDepth ?? 1) : 0,
        subagentType: a.subagentType ?? a.hierarchy?.subagentType,
        resumable: a.hierarchy?.resumable ?? (tier !== 3),
        resumeKind:
          a.hierarchy?.resumeKind ??
          (a.isManaged
            ? 'managed-turn'
            : a.provider === 'claude'
              ? 'claude-resume'
              : a.provider === 'gemini'
                ? 'agy-conversation'
                : 'codex-resume'),
      };

      visible.push({
        ...a,
        name: displayName,
        originalName: displayName !== a.name ? a.name : undefined,
        role:
          this.customRoles[a.id] ||
          this.meeting?.roleAssignments?.[a.id] ||
          (isPinnedSenior ? 'Senior Coordinator' : pickPresetRole(a)),
        inMeeting: effectiveInMeeting,
        zone,
        isPinnedSenior,
        parentAgentId: hierarchy.parentAgentId,
        squadColor: a.squadColor || this.getSquadColor(a.provider),
        hierarchy,
        handoffTargetId: handoff?.toAgentId,
        handoffLabel: handoff?.label,
        inactiveHours: Math.round(inactiveHours * 100) / 100,
      });
    }

    // Backfill child subagent counts onto parents
    const childrenByParent = new Map<string, string[]>();
    for (const v of visible) {
      if (v.hierarchy?.tier === 3 && v.parentAgentId) {
        const list = childrenByParent.get(v.parentAgentId) || [];
        list.push(v.id);
        childrenByParent.set(v.parentAgentId, list);
      }
    }
    for (const v of visible) {
      const childIds = childrenByParent.get(v.id);
      if (childIds && childIds.length > 0 && v.hierarchy) {
        v.hierarchy.subagentIds = childIds;
        v.hierarchy.subagentCount = childIds.length;
      }
    }

    return visible;
  }

  getAgent(agentId: string): AgentSession | undefined {
    return this.getAgents().find((a) => a.id === agentId);
  }

  getSnapshot(): RoomSnapshot {
    const agents = this.getAgents();
    const claudeCount = agents.filter((a) => a.provider === 'claude').length;
    const codexCount = agents.filter((a) => a.provider === 'codex').length;
    const geminiCount = agents.filter((a) => a.provider === 'gemini').length;
    const now = Date.now();
    this.handoffs = this.handoffs.filter((h) => now - Date.parse(h.startedAt) < 12_000);
    const allHandoffs: HandoffPulse[] = [...this.handoffs];
    if (this.activeHandoff) {
      allHandoffs.push({
        id: `active-${this.activeHandoff.fromAgentId}-${this.activeHandoff.toAgentId}`,
        fromAgentId: this.activeHandoff.fromAgentId,
        toAgentId: this.activeHandoff.toAgentId,
        label: this.activeHandoff.label,
        startedAt: new Date().toISOString(),
      });
    }
    return {
      agents,
      meeting: this.meeting,
      meetingHistory: this.meetingHistory,
      tasks: this.tasks,
      health: {
        ...this.health,
        claude: { ...this.health.claude, count: claudeCount },
        codex: { ...this.health.codex, count: codexCount },
        gemini: { ...this.health.gemini, count: geminiCount },
      },
      dismissedCount: Object.keys(this.dismissedAgents).length,
      pinnedSeniors: this.pinnedSeniors,
      assignments: this.assignments.slice(0, 50),
      pendingApprovals: this.pendingApprovals.filter((p) => p.status === 'pending'),
      safetyPolicy: this.safetyGuard.getSnapshot(this.activeAccounts, agents),
      activeAccounts: this.activeAccounts,
      handoffs: allHandoffs,
    };
  }

  getSafetyPolicySnapshot(): SafetyPolicySnapshot {
    return this.safetyGuard.getSnapshot(this.activeAccounts, this.getAgents());
  }

  resetProviderSafetyBreaker(provider: AgentProvider): SafetyPolicySnapshot {
    this.safetyGuard.resetCircuitBreaker(provider);
    const snap = this.getSafetyPolicySnapshot();
    this.emitSnapshot();
    return snap;
  }

  async dispatchMessage(req: DispatchRequest): Promise<DispatchResult> {
    const agent = this.getAgent(req.agentId);
    if (!agent) {
      return { ok: false, agentId: req.agentId, status: 'error', detail: 'Agent not found' };
    }
    if (!req.dryRun) {
      const authMode = this.safetyGuard.resolveAuthMode(this.activeAccounts[agent.provider]);
      const activeWorkingCount = this.getAgents().filter(
        (a) => a.provider === agent.provider && a.isManaged && a.status === 'working'
      ).length;
      const check = this.safetyGuard.checkDispatchAllowed({
        provider: agent.provider,
        authMode,
        activeWorkingCount,
      });
      if (!check.allowed) {
        return {
          ok: false,
          agentId: agent.id,
          status: 'error',
          detail: check.detail || 'Blocked by safety policy guard',
        };
      }
      this.safetyGuard.recordDispatchStart(agent.provider);
    }
    if (agent.isManaged) {
      if (agent.hierarchy?.tier === 1 && !req.dryRun) {
        const cleanQuery = req.message.trim().slice(0, 120);
        const [kwHist, recentHist] = await Promise.all([
          cleanQuery
            ? this.queryHistory({ q: cleanQuery, provider: 'all', limit: 6 }).catch(() => ({
                items: [],
                total: 0,
              }))
            : Promise.resolve({ items: [], total: 0 }),
          this.queryHistory({ provider: agent.provider, limit: 6 }).catch(() => ({
            items: [],
            total: 0,
          })),
        ]);
        const mergedMap = new Map<string, (typeof recentHist.items)[number]>();
        for (const item of [...kwHist.items, ...recentHist.items]) {
          if (!mergedMap.has(item.id)) mergedMap.set(item.id, item);
        }
        const allAgents = this.getAgents();
        const workspaces = dedupeWorkspacePaths([agent.cwd, ...allAgents.map((a) => a.cwd)]);
        const enrichedPrompt = buildSeniorCoordinatorPrompt({
          senior: agent,
          userMessage: req.message,
          workspaces,
          activeAgents: allAgents,
          recentHistory: Array.from(mergedMap.values()).slice(0, 10),
        });
        return this.pool.sendMessage(agent.id, enrichedPrompt, req.dryRun, {
          allowEdits: agent.allowEdits,
          displayText: req.message,
        });
      }
      return this.pool.sendMessage(agent.id, req.message, req.dryRun);
    }
    const result = await dispatchToExternalAgent(agent, req);
    if (!result.ok && result.detail) {
      this.safetyGuard.inspectOutputForAbuseOrRateLimit(agent.provider, result.detail, 1);
    }
    this.refreshDiscovery().catch(() => {});
    return result;
  }

  setAgentCwd(agentId: string, cwd: string): AgentSession | null {
    const normalized = normalizeWorkspacePath(cwd);
    const agent = this.getAgent(agentId);
    if (!agent) return null;
    if (agent.isManaged) {
      this.pool.setCwd(agentId, normalized);
    }
    const slot = agent.hierarchy?.seniorSlot;
    if (slot && this.pinnedSeniors[slot]) {
      this.pinnedSeniors[slot]!.cwd = normalized;
      if (this.pinnedSeniors[slot]!.provider === 'claude') {
        const updated = this.pool.get(agentId);
        this.pinnedSeniors[slot]!.cliSessionId =
          updated && claudeSessionExistsForCwd(updated.rawId, normalized)
            ? updated.rawId
            : undefined;
      }
    }
    this.saveState();
    this.emitSnapshot();
    return this.getAgent(agentId) || null;
  }

  enqueueSeniorOrchestrationForApproval(
    seniorId: string,
    replyText: string
  ): PendingOrchestrationApproval[] {
    const senior = this.getAgent(seniorId);
    if (!senior || senior.hierarchy?.tier !== 1 || !replyText.trim()) return [];
    const { actions } = parseSeniorOrchestrationActions(replyText);
    if (actions.length === 0) return [];

    const now = new Date().toISOString();
    const added: PendingOrchestrationApproval[] = [];
    for (const act of actions.slice(0, 4)) {
      const provider = act.action === 'spawn_middle' ? act.provider || senior.provider : act.provider;
      const targetCwd =
        act.cwd && fs.existsSync(act.cwd) ? normalizeWorkspacePath(act.cwd) : senior.cwd;
      const item: PendingOrchestrationApproval = {
        id: crypto.randomUUID(),
        seniorAgentId: senior.id,
        seniorName: senior.name,
        action: act.action,
        provider,
        name: act.action === 'spawn_middle' ? act.name : undefined,
        role: act.action === 'spawn_middle' ? act.role : undefined,
        rawId: act.action === 'resume_middle' ? act.rawId : undefined,
        cwd: targetCwd,
        model: act.model,
        allowEdits: act.allowEdits ?? true,
        prompt: act.prompt || '',
        createdAt: now,
        status: 'pending',
      };
      added.push(item);
    }

    this.pendingApprovals = [...added, ...this.pendingApprovals].slice(0, 40);
    if (senior.isManaged) {
      this.pool.appendActivity(senior.id, {
        id: crypto.randomUUID(),
        timestamp: now,
        kind: 'system',
        label: 'Approval Needed',
        text: `${added.length} proposed delegation(s) awaiting Duke's approval.`,
      });
    }
    this.emitSnapshot();
    return added;
  }

  async approveOrchestration(approvalId: string): Promise<{
    ok: boolean;
    agent?: AgentSession;
    detail: string;
  }> {
    const item = this.pendingApprovals.find((p) => p.id === approvalId && p.status === 'pending');
    if (!item) {
      return { ok: false, detail: 'Pending approval not found or already resolved' };
    }

    const authMode = this.safetyGuard.resolveAuthMode(this.activeAccounts[item.provider]);
    const activeWorkingCount = this.getAgents().filter(
      (a) => a.provider === item.provider && a.isManaged && a.status === 'working'
    ).length;
    const check = this.safetyGuard.checkDispatchAllowed({
      provider: item.provider,
      authMode,
      activeWorkingCount,
      isNewSpawn: true,
    });
    if (!check.allowed) {
      return { ok: false, detail: check.detail || 'Blocked by safety policy guard' };
    }

    this.safetyGuard.recordDispatchStart(item.provider);
    item.status = 'approved';

    let launchedAgent: AgentSession | undefined;
    if (item.action === 'spawn_middle') {
      launchedAgent = this.spawnManagedAgent({
        provider: item.provider,
        name: item.name || '',
        role: item.role || 'Middle Specialist',
        cwd: item.cwd,
        model: item.model,
        allowEdits: item.allowEdits,
        autoMode: item.provider === 'claude' || item.provider === 'gemini',
        prompt: item.prompt,
        tier: 2,
        parentId: item.seniorAgentId,
      });
      this.handoffs.push({
        id: crypto.randomUUID(),
        fromAgentId: item.seniorAgentId,
        toAgentId: launchedAgent.id,
        chain: [item.seniorAgentId, launchedAgent.id],
        label: `Approved: ${launchedAgent.name}`,
        startedAt: new Date().toISOString(),
      });
    } else if (item.rawId) {
      const resumed = await this.resumeMiddleSession({
        provider: item.provider,
        rawId: item.rawId,
        prompt: item.prompt || undefined,
        cwd: item.cwd,
        model: item.model,
        allowEdits: item.allowEdits,
        autoMode: item.provider === 'claude' || item.provider === 'gemini',
        assignedSeniorId: item.seniorAgentId,
        parentAgentId: item.seniorAgentId,
        targetTier: 2,
      });
      if (!resumed.ok || !resumed.agent) {
        item.status = 'pending';
        this.emitSnapshot();
        return { ok: false, detail: resumed.detail || 'Could not resume recalled session' };
      }
      launchedAgent = resumed.agent;
    }

    this.pool.appendActivity(item.seniorAgentId, {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      kind: 'system',
      label: 'Approved',
      text: launchedAgent
        ? `Approved & launched ${launchedAgent.name} (${item.provider})`
        : `Approved ${item.action}`,
    });
    this.saveState();
    this.emitSnapshot();
    return {
      ok: true,
      agent: launchedAgent,
      detail: launchedAgent
        ? `Approved & launched ${launchedAgent.name}`
        : 'Approved orchestration',
    };
  }

  rejectOrchestration(approvalId: string, note?: string): boolean {
    const item = this.pendingApprovals.find((p) => p.id === approvalId && p.status === 'pending');
    if (!item) return false;
    item.status = 'rejected';
    item.decisionNote = note?.trim() || 'Rejected by Director';
    this.pool.appendActivity(item.seniorAgentId, {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      kind: 'system',
      label: 'Rejected',
      text: `Rejected proposed ${item.action} (${item.provider})`,
    });
    this.emitSnapshot();
    return true;
  }

  private async handleManagedTurnComplete(
    agentId: string,
    replyText: string,
    ok: boolean,
    errorDetail?: string
  ): Promise<void> {
    const agent = this.getAgent(agentId);
    if (!agent) return;

    if (!ok) {
      if (errorDetail) {
        const trip = this.safetyGuard.inspectOutputForAbuseOrRateLimit(
          agent.provider,
          errorDetail,
          1
        );
        if (trip.tripped) {
          this.pool.appendActivity(agent.id, {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            kind: 'system',
            label: 'Safety Breaker',
            text: `Paused ${agent.provider} dispatches for 5m (${trip.reason})`,
          });
          this.emitSnapshot();
        }
      }
      return;
    }

    const slot = agent.hierarchy?.seniorSlot;
    if (slot && this.pinnedSeniors[slot]) {
      const binding = this.pinnedSeniors[slot]!;
      const validSessionId =
        agent.provider === 'claude'
          ? claudeSessionExistsForCwd(agent.rawId, agent.cwd)
            ? agent.rawId
            : undefined
          : agent.rawId || undefined;
      if (binding.cliSessionId !== validSessionId) {
        binding.cliSessionId = validSessionId;
        this.saveState();
      }
    }

    if (agent.hierarchy?.tier === 1) {
      this.enqueueSeniorOrchestrationForApproval(agentId, replyText);
    }
  }

  setAgentAllowEdits(agentId: string, allow: boolean): boolean {
    return this.pool.setAllowEdits(agentId, allow);
  }

  setAgentAutoMode(agentId: string, auto: boolean): boolean {
    return this.pool.setAutoMode(agentId, auto);
  }

  spawnManagedAgent(req: SpawnAgentRequest): AgentSession {
    const usedNames = new Set(this.getAgents().map((a) => a.name));
    const chosenName =
      req.name?.trim() || pickPresetName(`spawn:${req.provider}:${Date.now()}:${Math.random()}`, usedNames);
    const agent = this.pool.spawnAgent({ ...req, name: chosenName });
    this.customNames[agent.id] = chosenName;
    this.saveState();
    this.emitSnapshot();
    return agent;
  }

  async launchTerminalSession(req: SpawnAgentRequest): Promise<{ ok: boolean; detail: string }> {
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : process.cwd();
    const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const prompt = (req.prompt || '').trim();
    const name = (req.name || '').trim();

    let cmd = '';
    if (req.provider === 'claude') {
      const bin = getClaudeBin();
      const parts = [shQuote(bin)];
      if (name) parts.push('--name', shQuote(name));
      if (prompt) parts.push(shQuote(prompt));
      cmd = `cd ${shQuote(cwd)} && ${parts.join(' ')}`;
    } else if (req.provider === 'codex') {
      const bin = getCodexCliBin();
      const parts = [shQuote(bin), '-C', shQuote(cwd)];
      if (prompt) parts.push(shQuote(prompt));
      cmd = `cd ${shQuote(cwd)} && ${parts.join(' ')}`;
    } else {
      const bin = getAgyBin();
      if (!bin) {
        return { ok: false, detail: 'Antigravity CLI (`agy`) not found on this machine.' };
      }
      const parts = [shQuote(bin)];
      if (prompt) parts.push('-i', shQuote(prompt));
      cmd = `cd ${shQuote(cwd)} && ${parts.join(' ')}`;
    }

    if (process.platform === 'win32') {
      try {
        const cmdArgs =
          req.provider === 'claude'
            ? [getClaudeBin(), ...(name ? ['--name', name] : []), ...(prompt ? [prompt] : [])]
            : req.provider === 'codex'
              ? [getCodexCliBin(), '-C', cwd, ...(prompt ? [prompt] : [])]
              : (() => {
                  const bin = getAgyBin();
                  if (!bin) throw new Error('Antigravity CLI (`agy`) not found on this machine.');
                  return [bin, ...(prompt ? ['-i', prompt] : [])];
                })();
        const psCmd = `Set-Location -LiteralPath '${cwd.replace(/'/g, "''")}'; & ${cmdArgs
          .map((part) => `'${part.replace(/'/g, "''")}'`)
          .join(' ')}`;
        await execFileCrossPlatform(
          'cmd.exe',
          ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', psCmd],
          { timeout: 6000 }
        );
        setTimeout(() => {
          this.refreshDiscovery().catch(() => {});
        }, 2500);
        return {
          ok: true,
          detail: `Opened interactive ${req.provider.toUpperCase()} terminal (${path.basename(cwd)})`,
        };
      } catch (err) {
        return {
          ok: false,
          detail: err instanceof Error ? truncate(err.message, 180) : 'Failed to open Windows terminal',
        };
      }
    }

    if (process.platform !== 'darwin') {
      return { ok: false, detail: 'Interactive Terminal launch is supported on macOS and Windows.' };
    }

    // Open a clean new Terminal.app window running the interactive session
    const appleScript = `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(cmd)}\nend tell`;
    try {
      await execFileAsync('osascript', ['-e', appleScript], { timeout: 8000 });
      // Schedule quick refresh so the new live session appears in the 3D room
      setTimeout(() => {
        this.refreshDiscovery().catch(() => {});
      }, 2500);
      return {
        ok: true,
        detail: `Opened interactive ${req.provider.toUpperCase()} session in Terminal (${path.basename(cwd)})`,
      };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? truncate(err.message, 180) : 'Failed to open Terminal',
      };
    }
  }

  renameAgent(agentId: string, name: string, role?: string): AgentSession | null {
    const trimmedName = name.trim();
    if (trimmedName) {
      this.customNames[agentId] = trimmedName;
    } else {
      delete this.customNames[agentId];
    }
    if (role !== undefined) {
      const trimmedRole = role.trim();
      if (trimmedRole) {
        this.customRoles[agentId] = trimmedRole;
      } else {
        delete this.customRoles[agentId];
      }
    }
    this.pool.renameAgent(agentId, trimmedName, role);
    this.saveState();
    this.emitSnapshot();
    return this.getAgent(agentId) ?? null;
  }

  stopManagedAgent(agentId: string): boolean {
    return this.pool.stopAgent(agentId);
  }

  removeManagedAgent(agentId: string): boolean {
    this.scheduledDeskAgentIds.delete(agentId);
    this.postExecutionRestIds.delete(agentId);
    if (this.activeHandoff?.fromAgentId === agentId || this.activeHandoff?.toAgentId === agentId) {
      this.activeHandoff = null;
    }

    if (this.pool.removeAgent(agentId)) {
      this.saveState();
      this.emitSnapshot();
      return true;
    }

    // External discovered resting session: dismiss cleanly so they say bye & walk out of the office
    const ext = this.externalAgents.find((a) => a.id === agentId);
    if (ext) {
      this.dismissedAgents[agentId] = ext.updatedAt || new Date().toISOString();
      this.saveState();
      this.emitSnapshot();
      return true;
    }

    return false;
  }

  restoreDismissedAgents(): number {
    const count = Object.keys(this.dismissedAgents).length;
    if (count === 0) return 0;
    this.dismissedAgents = {};
    this.saveState();
    this.emitSnapshot();
    return count;
  }

  dismissAllRestingAgents(): number {
    const resting = this.getAgents().filter((a) => a.zone === 'rest' && !a.inMeeting);
    if (resting.length === 0) return 0;
    let count = 0;
    for (const a of resting) {
      this.scheduledDeskAgentIds.delete(a.id);
      this.postExecutionRestIds.delete(a.id);
      if (this.pool.removeAgent(a.id)) {
        count += 1;
      } else {
        const ext = this.externalAgents.find((e) => e.id === a.id);
        if (ext) {
          this.dismissedAgents[a.id] = ext.updatedAt || new Date().toISOString();
          count += 1;
        }
      }
    }
    if (count > 0) {
      this.saveState();
      this.emitSnapshot();
    }
    return count;
  }

  // --- Meeting Room & Scrum Engine ---

  startMeeting(params: {
    mode: MeetingMode;
    topic: string;
    agenda?: string;
    cwd?: string;
    roles?: MeetingRoleSpec[];
    participantIds?: string[];
    roleAssignments?: Record<string, string>;
    autoStartRound?: boolean;
    dryRun?: boolean;
  }): MeetingSession {
    // Strictly allow only ONE active meeting at a time until the GM explicitly marks it ended
    if (this.meeting?.active) {
      throw new MeetingAlreadyActiveError(this.meeting.topic);
    }

    const now = new Date().toISOString();
    const roleAssignments = { ...(params.roleAssignments || {}) };
    const workdir = params.cwd && fs.existsSync(params.cwd) ? params.cwd : process.cwd();
    const repoName = repoNameFromPath(workdir);
    let validParticipants: string[] = [];

    if (Array.isArray(params.roles) && params.roles.length > 0) {
      // Spawn brand-new dedicated meeting specialist sessions for each selected role
      // so none of the user's active working sessions at PC desks are disturbed!
      const usedNames = new Set<string>(this.getAgents().map((a) => a.name));

      for (const spec of params.roles) {
        const cleanRole = (spec.role || 'Specialist').trim();
        const chosenName =
          spec.name?.trim() ||
          pickPresetName(`meeting:${spec.provider}:${cleanRole}:${crypto.randomUUID()}`, usedNames);
        usedNames.add(chosenName);

        const created = this.pool.createStandbyAgent({
          provider: spec.provider,
          name: chosenName,
          role: cleanRole,
          cwd: workdir,
          model: spec.model,
          effort: spec.effort,
          persona: spec.persona,
          isMeetingOnly: true,
        });
        validParticipants.push(created.id);
        roleAssignments[created.id] = cleanRole;
      }
    } else {
      const agents = this.getAgents();
      validParticipants = (params.participantIds || []).filter((id) =>
        agents.some((a) => a.id === id)
      );
      for (const [aid, r] of Object.entries(roleAssignments)) {
        if (r.trim()) this.customRoles[aid] = r.trim();
      }
    }

    const modeTitle: Record<MeetingMode, string> = {
      scrum: 'Daily Scrum Standup',
      planning: 'Solution & Sprint Planning',
      review: 'Architecture & Design Review',
      broadcast: 'Team Discussion',
    };

    const spawnedAgents = this.getAgents().filter((a) => validParticipants.includes(a.id));
    const squadSummary = spawnedAgents
      .map((a) => `${a.name} (${roleAssignments[a.id] || a.role} · ${a.provider.toUpperCase()})`)
      .join(', ');

    const openingMsg: MeetingMessage = {
      id: crypto.randomUUID(),
      timestamp: now,
      senderId: 'system',
      senderName: 'Meeting Room',
      content: `${modeTitle[params.mode]} started with fresh specialist sessions: ${
        squadSummary || 'none'
      }.\nWorking Directory: ${workdir} (repo: ${repoName})\nTopic / Task: "${params.topic}"${
        params.agenda ? `\nContext: ${params.agenda}` : ''
      }`,
      deliveryStatus: 'local',
    };

    const participantSummary = spawnedAgents.map((a) => ({
      name: a.name,
      role: roleAssignments[a.id] || a.role,
      provider: a.provider,
    }));

    this.scheduledDeskAgentIds.clear();
    this.postExecutionRestIds.clear();
    this.activeHandoff = null;
    this.meetingAbort = new AbortController();
    this.meeting = {
      id: crypto.randomUUID(),
      active: true,
      mode: params.mode,
      topic: params.topic.trim() || 'Team Solution Meeting',
      agenda: (params.agenda || '').trim(),
      cwd: workdir,
      repoName,
      startedAt: now,
      participantIds: validParticipants,
      mutedIds: [],
      roleAssignments,
      participantSummary,
      messages: [openingMsg],
      roundCount: 0,
      roundtableRunning: false,
      activeSpeakerId: null,
      pendingReplies: [],
    };

    this.saveState();
    this.emitSnapshot();

    // If role-based squad meeting with autoStartRound enabled, kick off a 2-phase multi-agent
    // Roundtable (Round 1: Proposals -> Round 2: Cross-Critique & Corrections)
    if (
      Array.isArray(params.roles) &&
      params.roles.length > 0 &&
      params.autoStartRound !== false &&
      validParticipants.length > 0
    ) {
      const initialDirective = [
        `Task / Problem: ${this.meeting.topic}`,
        this.meeting.agenda ? `Requirements / Context: ${this.meeting.agenda}` : '',
        'Share your initial solution from your role. Be specific (schemas, APIs, UX flows, edge cases) and @mention teammates when your piece connects to theirs.',
      ]
        .filter(Boolean)
        .join('\n');

      void this.startMeetingRoundtable({
        message: initialDirective,
        targetIds: validParticipants,
        rounds: params.dryRun ? 1 : 2,
        dryRun: Boolean(params.dryRun),
      }).catch(() => {});
    }

    return this.meeting;
  }

  toggleMuteParticipant(agentId: string): MeetingSession | null {
    if (!this.meeting || !this.meeting.active) return null;
    const current = new Set(this.meeting.mutedIds || []);
    if (current.has(agentId)) {
      current.delete(agentId);
    } else {
      current.add(agentId);
    }
    this.meeting.mutedIds = Array.from(current);
    this.saveState();
    this.emitSnapshot();
    return this.meeting;
  }

  updateMeetingParticipants(participantIds: string[]): MeetingSession | null {
    if (!this.meeting || !this.meeting.active) return null;
    const agents = this.getAgents();
    const valid = Array.from(new Set(participantIds)).filter((id) =>
      agents.some((a) => a.id === id)
    );
    this.meeting.participantIds = valid;
    this.saveState();
    this.emitSnapshot();
    return this.meeting;
  }

  private buildSharedMeetingPrompt(
    target: AgentSession,
    directive: string,
    allAgents: AgentSession[],
    roundNumber?: number
  ): string {
    if (!this.meeting) return directive;

    const participantRoster = this.meeting.participantIds
      .map((pid) => {
        const a = allAgents.find((x) => x.id === pid);
        if (!a) return null;
        const r = this.meeting?.roleAssignments?.[pid] || a.role;
        const marker = pid === target.id ? ' [YOU]' : '';
        return `- ${a.name} (${a.provider.toUpperCase()} · ${r} · repo: ${a.repoName})${marker}`;
      })
      .filter(Boolean);

    // Include up to the last 12 substantive shared messages so every agent stays on the same page
    const recentThread: string[] = [];
    let charBudget = 5500;
    const candidates = this.meeting.messages.filter(
      (m) =>
        m.senderId !== 'system' &&
        m.deliveryStatus !== 'dry_run' &&
        m.deliveryStatus !== 'error' &&
        !m.content.startsWith('Directive delivered (') &&
        !m.content.startsWith('Preview prepared for ')
    );

    for (let i = candidates.length - 1; i >= 0 && recentThread.length < 12; i--) {
      const m = candidates[i];
      const tag =
        m.senderId === 'user'
          ? 'GM (User)'
          : `${m.senderName}${m.provider ? ` (${m.provider.toUpperCase()})` : ''}`;
      const line = `[${tag}]: ${truncate(m.content, 650)}`;
      if (charBudget - line.length < 0 && recentThread.length > 0) break;
      charBudget -= line.length;
      recentThread.unshift(line);
    }

    const assignedRole = this.meeting.roleAssignments?.[target.id] || target.role;
    const meetingCwd = this.meeting.cwd || target.cwd || process.cwd();
    const meetingRepo = this.meeting.repoName || repoNameFromPath(meetingCwd);
    const sections = [
      `[Group Meeting Chat — ${this.meeting.mode.toUpperCase()}${
        roundNumber ? ` · Round ${roundNumber}` : ''
      }]`,
      `Working Directory: ${meetingCwd} (repo: ${meetingRepo})`,
      `Topic: ${this.meeting.topic}`,
      this.meeting.agenda ? `Context: ${this.meeting.agenda}` : '',
      `You are @${target.name} (${assignedRole}).`,
      '',
      'People in this room:',
      '- @GM (Project Owner / Host)',
      ...participantRoster,
    ].filter((s) => s !== '');

    if (recentThread.length > 0) {
      sections.push('', 'Group Chat History:', ...recentThread);
    }

    sections.push(
      '',
      `Current Prompt for @${target.name}:`,
      directive,
      '',
      'Group Chat Rules (follow strictly):',
      '1. Talk naturally to teammates using @Name (e.g. @Cory, @Maya) when building on an idea, asking a question, or directly correcting a flaw/risk in what they proposed.',
      '2. Do NOT repeat what another teammate already said. Add new value from your role, challenge weak assumptions, or propose a concrete fix.',
      '3. Format cleanly for easy reading: short paragraphs or crisp bullet points, **bold** key decisions, and `code` for files/endpoints/tables. Keep it concise (under ~180 words unless giving a schema/plan).',
      '4. If you fully agree with the latest consensus and have nothing new to add or correct, reply with exactly: [PASS]'
    );

    return sections.join('\n');
  }

  private addPendingReply(agent: AgentSession, status: string) {
    if (!this.meeting) return;
    const list = this.meeting.pendingReplies ?? [];
    const filtered = list.filter((p) => p.agentId !== agent.id);
    filtered.push({
      agentId: agent.id,
      agentName: agent.name,
      provider: agent.provider,
      status,
      startedAt: new Date().toISOString(),
    });
    this.meeting.pendingReplies = filtered;
    this.emitSnapshot();
  }

  private removePendingReply(agentId: string) {
    if (!this.meeting || !this.meeting.pendingReplies) return;
    this.meeting.pendingReplies = this.meeting.pendingReplies.filter((p) => p.agentId !== agentId);
    this.emitSnapshot();
  }

  private watchBackgroundReply(
    meetingId: string,
    agent: AgentSession,
    assignedRole: string,
    msgId?: string,
    queuedItem?: string
  ) {
    if (!msgId || !this.meeting || this.meeting.id !== meetingId) return;
    const signal = this.meetingAbort?.signal;
    this.addPendingReply(agent, 'waiting for reply');

    waitForExternalReply(agent, {
      msgId,
      queuedItem,
      timeoutMs: 180_000,
      signal,
    })
      .then((res) => {
        if (!this.meeting || this.meeting.id !== meetingId) return;
        this.removePendingReply(agent.id);
        if (res.status === 'replied' && res.reply) {
          const replyMsg: MeetingMessage = {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            senderId: agent.id,
            senderName: agent.name,
            provider: agent.provider,
            role: assignedRole,
            content: res.reply,
            deliveryStatus: 'replied',
            detail: res.detail,
          };
          this.meeting.messages.push(replyMsg);
          this.emitMeetingMessage(replyMsg);
          this.saveState();
          this.emitSnapshot();
        }
      })
      .catch(() => {
        if (this.meeting?.id === meetingId) {
          this.removePendingReply(agent.id);
        }
      });
  }

  async broadcastToMeeting(params: {
    message: string;
    targetIds?: string[];
    dryRun?: boolean;
    expectReply?: boolean;
    createTasks?: boolean;
  }): Promise<{ message: MeetingMessage; dispatches: DispatchResult[] }> {
    if (!this.meeting || !this.meeting.active) {
      throw new Error('No active meeting in the conference room');
    }

    const meetingId = this.meeting.id;
    const targets =
      params.targetIds && params.targetIds.length > 0
        ? params.targetIds
        : this.meeting.participantIds;

    const userMsg: MeetingMessage = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      senderId: 'user',
      senderName: 'GM (You)',
      content: params.message,
      deliveryStatus: params.dryRun ? 'dry_run' : 'sent',
      detail: `${params.dryRun ? 'Dry-run preview' : 'Shared broadcast'} to ${targets.length} agent${
        targets.length === 1 ? '' : 's'
      }`,
    };
    this.meeting.messages.push(userMsg);
    this.emitMeetingMessage(userMsg);

    const agents = this.getAgents();

    const dispatches = await Promise.all(
      targets.map(async (targetId) => {
        const agent = agents.find((a) => a.id === targetId);
        if (!agent) {
          return {
            ok: false,
            agentId: targetId,
            status: 'error',
            detail: 'Agent not found',
          } satisfies DispatchResult;
        }
        const assignedRole = this.meeting?.roleAssignments?.[targetId] || agent.role;
        const composed = this.buildSharedMeetingPrompt(agent, params.message, agents);

        // For managed agents when watching replies, start the turn and collect reply asynchronously in background
        let res: DispatchResult;
        if (agent.isManaged && !params.dryRun && (params.expectReply ?? true)) {
          this.addPendingReply(agent, 'working');
          res = {
            ok: true,
            agentId: agent.id,
            status: 'working',
            detail: `Dispatched to managed ${agent.provider} session — watching for reply`,
          };
          void this.pool
            .sendMessageAndWait(agent.id, composed, {
              timeoutMs: 120_000,
              signal: this.meetingAbort?.signal,
            })
            .then((replyRes) => {
              if (!this.meeting || this.meeting.id !== meetingId) return;
              this.removePendingReply(agent.id);
              if (replyRes.reply) {
                const replyMsg: MeetingMessage = {
                  id: crypto.randomUUID(),
                  timestamp: new Date().toISOString(),
                  senderId: agent.id,
                  senderName: agent.name,
                  provider: agent.provider,
                  role: assignedRole,
                  content: replyRes.reply,
                  deliveryStatus: replyRes.status,
                  detail: replyRes.detail,
                };
                this.meeting.messages.push(replyMsg);
                this.emitMeetingMessage(replyMsg);
                this.saveState();
                this.emitSnapshot();
              }
            })
            .catch(() => {
              if (this.meeting?.id === meetingId) this.removePendingReply(agent.id);
            });
        } else {
          res = await this.dispatchMessage({
            agentId: targetId,
            message: composed,
            dryRun: params.dryRun,
            expectReply: params.expectReply ?? true,
            waitSeconds: params.expectReply && !params.dryRun ? 6 : 0,
          });
        }

        const needsBackgroundWatch =
          !params.dryRun &&
          (params.expectReply ?? true) &&
          !agent.isManaged &&
          res.ok &&
          res.status !== 'replied' &&
          Boolean(res.msgId);

        const statusMsg: MeetingMessage = {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          senderId: agent.id,
          senderName: agent.name,
          provider: agent.provider,
          role: assignedRole,
          content: res.reply
            ? res.reply
            : params.dryRun
              ? `Shared-context preview prepared for ${agent.name} (${agent.sourceLabel}). ${res.detail || ''}`
              : res.ok
                ? needsBackgroundWatch
                  ? `Delivered (${res.status}) with shared meeting context — watching live for reply…`
                  : `Directive delivered (${res.status}). ${res.detail || ''}`
                : `Delivery issue (${res.status}): ${res.detail || 'Unknown error'}`,
          deliveryStatus: res.status,
          detail: res.detail,
        };

        this.meeting?.messages.push(statusMsg);
        this.emitMeetingMessage(statusMsg);

        if (needsBackgroundWatch) {
          this.watchBackgroundReply(meetingId, agent, assignedRole, res.msgId, res.queuedItem);
        }

        if (params.createTasks && !params.dryRun && res.ok) {
          this.createTask({
            title: `${this.meeting?.topic || 'Meeting'}: ${truncate(params.message, 60)}`,
            description: params.message,
            assigneeId: agent.id,
            priority: 'medium',
            status: 'in_progress',
          });
        }

        return res;
      })
    );

    this.saveState();
    this.emitSnapshot();
    return { message: userMsg, dispatches };
  }

  /**
   * Turn-by-turn Roundtable: agents speak one after another, each receiving the updated
   * shared thread containing what previous agents just replied!
   */
  async startMeetingRoundtable(params: {
    message?: string;
    targetIds?: string[];
    rounds?: number;
    dryRun?: boolean;
    createTasks?: boolean;
    perSpeakerTimeoutSec?: number;
  }): Promise<{ ok: boolean; started: boolean; round: number; detail: string }> {
    if (!this.meeting || !this.meeting.active) {
      throw new Error('No active meeting in the conference room');
    }
    if (this.meeting.roundtableRunning) {
      return {
        ok: false,
        started: false,
        round: this.meeting.roundCount || 0,
        detail: 'A live discussion round is already in progress.',
      };
    }

    const meetingId = this.meeting.id;
    const allAgents = this.getAgents();
    const mutedSet = new Set(this.meeting.mutedIds || []);
    const baseParticipants = (
      params.targetIds && params.targetIds.length > 0
        ? params.targetIds
        : this.meeting.participantIds
    ).filter((id) => !mutedSet.has(id));

    const seatedList = baseParticipants
      .map((id) => allAgents.find((a) => a.id === id))
      .filter((a): a is AgentSession => Boolean(a));

    if (seatedList.length === 0) {
      throw new Error('No unmuted participants seated in the meeting room');
    }

    const rawMessage = (params.message || '').trim();
    // @mention routing: if Director explicitly @mentions specific teammate(s), address them directly!
    const explicitlyMentioned = extractMentionedAgents(rawMessage, seatedList);
    const targets =
      explicitlyMentioned.length > 0
        ? explicitlyMentioned.map((a) => a.id)
        : baseParticipants;

    const totalRounds =
      explicitlyMentioned.length > 0
        ? 1
        : Math.max(1, Math.min(3, params.rounds ?? 1));

    const startRoundNumber = (this.meeting.roundCount || 0) + 1;
    this.meeting.roundCount = startRoundNumber;

    const directive =
      rawMessage ||
      (startRoundNumber === 1
        ? `Share your proposal for "${this.meeting.topic}" from your role.`
        : 'Review what your teammates just proposed above: @mention anyone to correct flaws, resolve trade-offs, or refine the plan — or reply [PASS] if aligned.');

    const gmMsg: MeetingMessage = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      senderId: 'user',
      senderName: 'GM (You)',
      content: directive,
      mentions: explicitlyMentioned.map((a) => a.name),
      kind: 'chat',
      round: startRoundNumber,
      deliveryStatus: params.dryRun ? 'dry_run' : 'sent',
      detail:
        explicitlyMentioned.length > 0
          ? `Direct @mention to ${explicitlyMentioned.map((a) => '@' + a.name).join(', ')}`
          : `Round #${startRoundNumber}${totalRounds > 1 ? `–#${startRoundNumber + totalRounds - 1} (Propose → Critique)` : ''}`,
    };
    this.meeting.messages.push(gmMsg);
    this.emitMeetingMessage(gmMsg);

    const perSpeakerMs = Math.min(180, Math.max(15, params.perSpeakerTimeoutSec ?? 75)) * 1000;

    // Dry-run executes immediately so the GM sees the turn-by-turn plan cleanly
    if (params.dryRun) {
      for (const targetId of targets) {
        const agent = allAgents.find((a) => a.id === targetId);
        if (!agent) continue;
        const assignedRole = this.meeting.roleAssignments?.[targetId] || agent.role;
        const composed = this.buildSharedMeetingPrompt(agent, directive, allAgents, startRoundNumber);
        const res = await this.dispatchMessage({
          agentId: targetId,
          message: composed,
          dryRun: true,
          expectReply: true,
        });
        const previewMsg: MeetingMessage = {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          senderId: agent.id,
          senderName: agent.name,
          provider: agent.provider,
          role: assignedRole,
          content: `@${agent.name} (${assignedRole}) would read the shared thread, propose ideas or @mention teammates to correct points, or reply [PASS].`,
          kind: 'proposal',
          round: startRoundNumber,
          deliveryStatus: 'dry_run',
          detail: res.detail,
        };
        this.meeting.messages.push(previewMsg);
        this.emitMeetingMessage(previewMsg);
      }
      this.saveState();
      this.emitSnapshot();
      return {
        ok: true,
        started: true,
        round: startRoundNumber,
        detail: `Dry-run round #${startRoundNumber} prepared for ${targets.length} speakers`,
      };
    }

    // Live multi-round structured discussion (Propose -> Critique & Correct -> Converge)
    this.roundtableAbort = new AbortController();
    const signal = this.roundtableAbort.signal;
    this.meeting.roundtableRunning = true;
    this.saveState();
    this.emitSnapshot();

    void (async () => {
      try {
        for (let r = 0; r < totalRounds; r++) {
          if (signal.aborted || !this.meeting || this.meeting.id !== meetingId) break;
          const currentRound = startRoundNumber + r;
          this.meeting.roundCount = currentRound;

          let passCountThisRound = 0;
          const roundTargets = [...targets];
          const extraFollowUps: string[] = [];
          const spokeInRound = new Set<string>();

          for (let idx = 0; idx < roundTargets.length; idx++) {
            if (signal.aborted || !this.meeting || this.meeting.id !== meetingId) break;
            const targetId = roundTargets[idx];
            const currentMuted = new Set(this.meeting.mutedIds || []);
            if (currentMuted.has(targetId)) continue;

            const agents = this.getAgents();
            const agent = agents.find((a) => a.id === targetId);
            if (!agent) continue;

            spokeInRound.add(agent.id);
            const assignedRole = this.meeting.roleAssignments?.[targetId] || agent.role;
            this.meeting.activeSpeakerId = agent.id;
            this.addPendingReply(agent, `typing (round ${currentRound})`);
            this.emitSnapshot();

            const turnDirective =
              r > 0
                ? 'Cross-review round: read every teammate’s proposal in Group Chat History above. Directly @mention teammates to correct mistakes, flag integration gaps, or refine the design — or reply [PASS] if you fully agree.'
                : idx === 0
                  ? directive
                  : `${directive}\n\nBuild on or directly @mention teammates who just spoke above if you see a better approach or flaw to correct.`;

            const composed = this.buildSharedMeetingPrompt(
              agent,
              turnDirective,
              agents,
              currentRound
            );

            let finalRes: DispatchResult;
            if (agent.isManaged) {
              finalRes = await this.pool.sendMessageAndWait(agent.id, composed, {
                timeoutMs: perSpeakerMs,
                signal,
              });
            } else {
              const sentRes = await dispatchToExternalAgent(agent, {
                agentId: agent.id,
                message: composed,
                dryRun: false,
                expectReply: true,
                waitSeconds: 8,
              });
              if (
                sentRes.ok &&
                sentRes.status !== 'replied' &&
                sentRes.msgId &&
                (agent.provider === 'claude' || agent.provider === 'codex')
              ) {
                finalRes = await waitForExternalReply(agent, {
                  msgId: sentRes.msgId,
                  queuedItem: sentRes.queuedItem,
                  timeoutMs: perSpeakerMs,
                  signal,
                });
              } else {
                finalRes = sentRes;
              }
            }

            if (!this.meeting || this.meeting.id !== meetingId) break;
            this.removePendingReply(agent.id);

            const replyRaw = (finalRes.reply || '').trim();
            const passed = finalRes.ok && Boolean(replyRaw) && isPassOrSilentReply(replyRaw);

            if (passed) {
              passCountThisRound += 1;
              const passMsg: MeetingMessage = {
                id: crypto.randomUUID(),
                timestamp: new Date().toISOString(),
                senderId: agent.id,
                senderName: agent.name,
                provider: agent.provider,
                role: assignedRole,
                content: 'Agrees with current consensus — nothing further to add.',
                kind: 'pass',
                round: currentRound,
                deliveryStatus: 'replied',
              };
              this.meeting.messages.push(passMsg);
              this.emitMeetingMessage(passMsg);
            } else {
              const mentionedPeers = extractMentionedAgents(
                replyRaw,
                agents.filter((a) => this.meeting?.participantIds.includes(a.id) && a.id !== agent.id)
              );
              const speakerMsg: MeetingMessage = {
                id: crypto.randomUUID(),
                timestamp: new Date().toISOString(),
                senderId: agent.id,
                senderName: agent.name,
                provider: agent.provider,
                role: assignedRole,
                content: replyRaw
                  ? replyRaw
                  : finalRes.ok
                    ? `Still processing in ${agent.sourceLabel} (${finalRes.status}). ${finalRes.detail || ''}`
                    : `Could not complete turn (${finalRes.status}): ${finalRes.detail || 'Error'}`,
                mentions: mentionedPeers.map((m) => m.name),
                kind: r > 0 || mentionedPeers.length > 0 ? 'critique' : 'proposal',
                round: currentRound,
                deliveryStatus: finalRes.status,
                detail: finalRes.detail,
              };
              this.meeting.messages.push(speakerMsg);
              this.emitMeetingMessage(speakerMsg);

              // If an agent directly @mentioned a teammate who already spoke earlier in this single round,
              // allow 1 targeted response so the mentioned teammate can answer/correct back!
              if (totalRounds === 1 && extraFollowUps.length < 2) {
                for (const peer of mentionedPeers) {
                  if (
                    spokeInRound.has(peer.id) &&
                    !extraFollowUps.includes(peer.id) &&
                    !currentMuted.has(peer.id)
                  ) {
                    extraFollowUps.push(peer.id);
                    roundTargets.push(peer.id);
                    break;
                  }
                }
              }

              if (params.createTasks && finalRes.ok && replyRaw) {
                this.createTask({
                  title: `${this.meeting.topic}: ${agent.name} (${assignedRole})`,
                  description: truncate(replyRaw, 260),
                  assigneeId: agent.id,
                  priority: 'medium',
                  status: 'in_progress',
                });
              }
            }

            this.saveState();
            this.emitSnapshot();
          }

          // Stop early if everyone passed (full consensus reached!)
          if (passCountThisRound >= targets.length) {
            break;
          }
        }
      } finally {
        if (this.meeting && this.meeting.id === meetingId) {
          this.meeting.roundtableRunning = false;
          this.meeting.activeSpeakerId = null;
          this.saveState();
          this.emitSnapshot();
        }
        this.roundtableAbort = null;
      }
    })();

    return {
      ok: true,
      started: true,
      round: startRoundNumber,
      detail: `Live discussion round #${startRoundNumber} started (${targets.length} speakers)`,
    };
  }

  stopMeetingRoundtable(): boolean {
    if (!this.roundtableAbort) return false;
    this.roundtableAbort.abort();
    this.roundtableAbort = null;
    if (this.meeting) {
      this.meeting.roundtableRunning = false;
      this.meeting.activeSpeakerId = null;
      this.meeting.pendingReplies = [];
      this.meeting.messages.push({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        senderId: 'system',
        senderName: 'Room Coordinator',
        content: 'Roundtable paused by GM.',
        deliveryStatus: 'local',
      });
      this.saveState();
      this.emitSnapshot();
    }
    return true;
  }

  private roleExecutionRank(role: string): number {
    const r = role.toLowerCase();
    if (r.includes('architect') || r.includes('lead') || r.includes('db') || r.includes('schema')) {
      return 1;
    }
    if (
      r === 'dev' ||
      r.includes('developer') ||
      r.includes('backend') ||
      r.includes('frontend') ||
      r.includes('fullstack') ||
      r.includes('engineer') && !r.includes('test') && !r.includes('qa') && !r.includes('devops')
    ) {
      return 2;
    }
    if (r.includes('tester') || r.includes('test')) return 3;
    if (r.includes('qa') || r.includes('quality') || r.includes('review')) return 4;
    if (r.includes('devops') || r.includes('infra') || r.includes('sre')) return 5;
    if (r.includes('security') || r.includes('cyber') || r.includes('sec')) return 6;
    return 3;
  }

  private buildExecutionStepPrompt(params: {
    target: AgentSession;
    assignedRole: string;
    stepIndex: number;
    totalSteps: number;
    allSteps: MeetingExecutionStep[];
    completedReports: Array<{ order: number; name: string; role: string; status: string; output: string }>;
    gmNote?: string;
    customStepPrompt?: string;
    allowEdits: boolean;
  }): string {
    if (!this.meeting) return '';
    const meetingCwd = this.meeting.cwd || params.target.cwd || process.cwd();
    const meetingRepo = this.meeting.repoName || repoNameFromPath(meetingCwd);

    // Recent substantive meeting discussion so this agent remembers everything agreed
    const discussion: string[] = [];
    let budget = 4200;
    const msgs = this.meeting.messages.filter(
      (m) =>
        m.senderId !== 'system' &&
        m.kind !== 'execution' &&
        m.deliveryStatus !== 'dry_run' &&
        m.deliveryStatus !== 'error'
    );
    for (let i = msgs.length - 1; i >= 0 && discussion.length < 10; i--) {
      const m = msgs[i];
      const who = m.senderId === 'user' ? 'GM (User)' : `${m.senderName}${m.role ? ` (${m.role})` : ''}`;
      const line = `[${who}]: ${truncate(m.content, 520)}`;
      if (budget - line.length < 0 && discussion.length > 0) break;
      budget -= line.length;
      discussion.unshift(line);
    }

    const scheduleOverview = params.allSteps
      .map(
        (s) =>
          `${s.order}. @${s.agentName} (${s.role} · ${s.provider.toUpperCase()})${
            s.agentId === params.target.id ? '  <-- YOUR TURN NOW' : ''
          }`
      )
      .join('\n');

    const handoffSection =
      params.completedReports.length > 0
        ? [
            '',
            'Completed Earlier Steps (evaluate & build on these):',
            ...params.completedReports.map(
              (r) => `--- Step ${r.order}: @${r.name} (${r.role}) [${r.status}] ---\n${truncate(r.output, 1400)}`
            ),
          ]
        : [];

    const nextStep = params.allSteps[params.stepIndex + 1];
    const isEvaluatorRole =
      /qa|test|security|cyber|review/i.test(params.assignedRole) && params.completedReports.length > 0;

    return [
      `[Scheduled Meeting Execution — Step ${params.stepIndex + 1}/${params.totalSteps}]`,
      `Working Directory: ${meetingCwd} (repo: ${meetingRepo})`,
      `Meeting Topic: ${this.meeting.topic}`,
      this.meeting.agenda ? `Context: ${this.meeting.agenda}` : '',
      params.gmNote ? `GM Execution Note: ${params.gmNote}` : '',
      params.customStepPrompt
        ? `Specific Action Assigned to @${params.target.name}: ${params.customStepPrompt}`
        : '',
      `You are @${params.target.name} (${params.assignedRole}).`,
      `Execution Mode: ${
        params.allowEdits
          ? 'WORKSPACE EDITS ENABLED — implement/fix/verify your part directly in the repo.'
          : 'READ-ONLY EVALUATION — inspect, run checks, and report exact findings without editing files.'
      }`,
      '',
      'Scheduled Agent Pipeline:',
      scheduleOverview,
      ...(discussion.length > 0 ? ['', 'Agreed Meeting Discussion:', ...discussion] : []),
      ...handoffSection,
      '',
      'Your Action Now:',
      isEvaluatorRole
        ? `1. Evaluate the changes and reports from earlier step(s) from your ${params.assignedRole} perspective. Run relevant checks/tests/audits and fix or clearly flag any defects.`
        : `1. Execute what you identified and agreed to in the meeting for your ${params.assignedRole} role.`,
      `2. Post a clear, traceable update for the Meeting Chat with:\n   - **Done**: concrete changes, fixes, or verification performed\n   - **Evaluation / Findings**: pass/fail results, issues caught, or remaining risks${
        nextStep
          ? `\n   - **Handoff to @${nextStep.agentName} (${nextStep.role})**: what they should verify or do next`
          : ''
      }`,
      '3. Keep the update concise and grounded in real files/commands you actually inspected or ran.',
    ]
      .filter((s) => s !== '')
      .join('\n');
  }

  /**
   * Run a sequential, role-scheduled execution pipeline after (or during) a meeting:
   * Agent 1 executes at a desk -> posts traceable report in Meeting Chat ->
   * Agent 2 evaluates & executes next with Agent 1's handoff -> ... -> Agent N.
   */
  async startMeetingExecution(params?: {
    agentOrder?: string[];
    stepPrompts?: Record<string, string>;
    note?: string;
    allowEdits?: boolean;
    dryRun?: boolean;
    perAgentTimeoutSec?: number;
  }): Promise<{ ok: boolean; started: boolean; steps: number; detail: string }> {
    if (!this.meeting || !this.meeting.active) {
      throw new Error('No active meeting. Start or resume a meeting first.');
    }
    if (this.meeting.execution?.running) {
      return {
        ok: true,
        started: false,
        steps: this.meeting.execution.steps.length,
        detail: 'Scheduled execution pipeline is already running.',
      };
    }

    // Pause any active discussion roundtable cleanly before executing
    if (this.roundtableAbort) {
      this.roundtableAbort.abort();
      this.roundtableAbort = null;
      this.meeting.roundtableRunning = false;
    }

    const allAgents = this.getAgents();
    const mutedSet = new Set(this.meeting.mutedIds || []);
    const activeIds = this.meeting.participantIds.filter(
      (id) => !mutedSet.has(id) && allAgents.some((a) => a.id === id)
    );

    let orderedIds: string[];
    if (Array.isArray(params?.agentOrder) && params.agentOrder.length > 0) {
      orderedIds = params.agentOrder.filter((id) => activeIds.includes(id));
    } else {
      orderedIds = [...activeIds].sort((aId, bId) => {
        const aRole = this.meeting?.roleAssignments?.[aId] || allAgents.find((x) => x.id === aId)?.role || '';
        const bRole = this.meeting?.roleAssignments?.[bId] || allAgents.find((x) => x.id === bId)?.role || '';
        return this.roleExecutionRank(aRole) - this.roleExecutionRank(bRole);
      });
    }

    if (orderedIds.length === 0) {
      throw new Error('No unmuted participants available to schedule for execution.');
    }

    const allowEdits = params?.allowEdits !== false;
    const dryRun = Boolean(params?.dryRun);
    const now = new Date().toISOString();
    const steps: MeetingExecutionStep[] = orderedIds.map((id, idx) => {
      const a = allAgents.find((x) => x.id === id)!;
      const customPrompt = params?.stepPrompts?.[a.id]?.trim() || undefined;
      return {
        agentId: a.id,
        agentName: a.name,
        role: this.meeting?.roleAssignments?.[a.id] || a.role,
        provider: a.provider,
        order: idx + 1,
        status: 'queued',
        customPrompt,
      };
    });

    this.meeting.execution = {
      running: true,
      startedAt: now,
      currentStepIndex: 0,
      allowEdits,
      steps,
    };

    const sequenceSummary = steps.map((s) => `${s.order}. ${s.agentName} (${s.role})`).join(' → ');
    const startSysMsg: MeetingMessage = {
      id: crypto.randomUUID(),
      timestamp: now,
      senderId: 'system',
      senderName: 'Execution Scheduler',
      content: `Scheduled execution started (${allowEdits ? 'edits enabled' : 'read-only check'}${
        dryRun ? ' · dry-run' : ''
      }): ${sequenceSummary}${params?.note?.trim() ? `\nDirective: ${params.note.trim()}` : ''}`,
      deliveryStatus: dryRun ? 'dry_run' : 'local',
    };
    this.meeting.messages.push(startSysMsg);
    this.emitMeetingMessage(startSysMsg);
    this.saveState();
    this.emitSnapshot();

    const perAgentMs = Math.min(300, Math.max(20, params?.perAgentTimeoutSec ?? 150)) * 1000;
    const meetingId = this.meeting.id;

    const abortableDelay = (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });

    // Dry-run executes immediately so unit tests stay fast, moving agents to rest after completion
    if (dryRun) {
      this.postExecutionRestIds.clear();
      this.scheduledDeskAgentIds = new Set(steps.map((s) => s.agentId));
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        step.startedAt = new Date().toISOString();
        step.status = 'done';
        step.completedAt = step.startedAt;
        const next = steps[i + 1];
        const preview = `Would move to a working desk (${
          allowEdits ? 'edits enabled' : 'read-only'
        }), execute agreed ${step.role} tasks${
          i > 0 ? ` while evaluating Step ${i} (${steps[i - 1].agentName})'s output` : ''
        }, and ${
          next
            ? `hand off trace to Step ${next.order}: @${next.agentName} (${next.role}).`
            : 'post final verification summary and return to the Rest Lounge.'
        }`;
        step.summary = truncate(preview, 220);
        const msg: MeetingMessage = {
          id: crypto.randomUUID(),
          timestamp: step.completedAt,
          senderId: step.agentId,
          senderName: step.agentName,
          provider: step.provider,
          role: step.role,
          content: preview,
          kind: 'execution',
          executionStep: { index: step.order, total: steps.length, status: 'done' },
          deliveryStatus: 'dry_run',
        };
        this.meeting.messages.push(msg);
        this.emitMeetingMessage(msg);
      }
      this.scheduledDeskAgentIds.clear();
      this.postExecutionRestIds = new Set(steps.map((s) => s.agentId));
      this.meeting.execution.running = false;
      this.meeting.execution.currentStepIndex = -1;
      this.meeting.execution.completedAt = new Date().toISOString();
      this.saveState();
      this.emitSnapshot();
      return {
        ok: true,
        started: true,
        steps: steps.length,
        detail: `Dry-run schedule previewed (${steps.length} steps).`,
      };
    }

    // Move ALL scheduled agents out of the Meeting Room to free PC desk chairs right away!
    this.postExecutionRestIds.clear();
    this.activeHandoff = null;
    this.scheduledDeskAgentIds = new Set(steps.map((s) => s.agentId));
    this.emitSnapshot();

    const abortController = new AbortController();
    this.executionAbort = abortController;

    void (async () => {
      const completedReports: Array<{
        order: number;
        name: string;
        role: string;
        status: string;
        output: string;
      }> = [];

      try {
        for (let i = 0; i < steps.length; i++) {
          if (abortController.signal.aborted || !this.meeting || this.meeting.id !== meetingId) {
            break;
          }
          const step = steps[i];
          const currentAgents = this.getAgents();
          const agent = currentAgents.find((a) => a.id === step.agentId);
          if (!agent) {
            step.status = 'skipped';
            continue;
          }

          // Mark this agent actively executing at their working PC desk
          this.meeting.execution!.currentStepIndex = i;
          step.status = 'running';
          step.startedAt = new Date().toISOString();
          this.executingAgentId = agent.id;
          this.meeting.activeSpeakerId = agent.id;
          this.addPendingReply(agent, `executing step ${step.order}/${steps.length} at desk`);
          this.emitSnapshot();

          const composedPrompt = this.buildExecutionStepPrompt({
            target: agent,
            assignedRole: step.role,
            stepIndex: i,
            totalSteps: steps.length,
            allSteps: steps,
            completedReports,
            gmNote: params?.note?.trim(),
            customStepPrompt: step.customPrompt,
            allowEdits,
          });

          let res: DispatchResult;
          if (agent.isManaged) {
            res = await this.pool.sendMessageAndWait(agent.id, composedPrompt, {
              timeoutMs: perAgentMs,
              signal: abortController.signal,
              allowEdits,
            });
          } else {
            res = await this.dispatchMessage({
              agentId: agent.id,
              message: composedPrompt,
              expectReply: true,
              waitSeconds: Math.round(perAgentMs / 1000),
            });
          }

          this.removePendingReply(agent.id);
          this.executingAgentId = null;

          if (abortController.signal.aborted || !this.meeting || this.meeting.id !== meetingId) {
            step.status = 'skipped';
            break;
          }

          const replyText = (res.reply || '').trim();
          const succeeded = Boolean(res.ok && (replyText || res.status === 'replied'));
          step.status = succeeded ? 'done' : 'failed';
          step.completedAt = new Date().toISOString();
          const finalBody = replyText
            ? replyText
            : succeeded
              ? `Completed step ${step.order}/${steps.length} (${res.detail || res.status}).`
              : `Step ${step.order}/${steps.length} could not complete (${res.status}): ${
                  res.detail || 'Error'
                }`;
          step.summary = truncate(finalBody, 240);

          completedReports.push({
            order: step.order,
            name: step.agentName,
            role: step.role,
            status: step.status,
            output: finalBody,
          });

          const traceMsg: MeetingMessage = {
            id: crypto.randomUUID(),
            timestamp: step.completedAt,
            senderId: agent.id,
            senderName: agent.name,
            provider: agent.provider,
            role: step.role,
            content: finalBody,
            kind: 'execution',
            executionStep: { index: step.order, total: steps.length, status: step.status },
            deliveryStatus: res.status,
            detail: res.detail,
          };
          this.meeting.messages.push(traceMsg);
          this.emitMeetingMessage(traceMsg);
          this.saveState();
          this.emitSnapshot();

          // Visual 3D Handoff Communication: walk over to the next agent's desk and brief them!
          const nextStep = steps[i + 1];
          if (nextStep && !abortController.signal.aborted) {
            this.activeHandoff = {
              fromAgentId: step.agentId,
              toAgentId: nextStep.agentId,
              label: `Handoff → @${nextStep.agentName}`,
            };
            this.emitSnapshot();
            await abortableDelay(2600, abortController.signal);
            this.activeHandoff = null;
            this.emitSnapshot();
          }
        }
      } finally {
        this.executingAgentId = null;
        this.activeHandoff = null;
        this.scheduledDeskAgentIds.clear();
        // Once the entire schedule finishes, all scheduled agents walk together to the Rest Lounge!
        this.postExecutionRestIds = new Set(steps.map((s) => s.agentId));
        if (this.meeting && this.meeting.id === meetingId && this.meeting.execution) {
          this.meeting.execution.running = false;
          this.meeting.execution.currentStepIndex = -1;
          this.meeting.execution.completedAt = new Date().toISOString();
          this.meeting.activeSpeakerId = null;
          this.meeting.pendingReplies = [];

          const doneCount = this.meeting.execution.steps.filter((s) => s.status === 'done').length;
          const finishMsg: MeetingMessage = {
            id: crypto.randomUUID(),
            timestamp: this.meeting.execution.completedAt,
            senderId: 'system',
            senderName: 'Execution Scheduler',
            content: abortController.signal.aborted
              ? `Scheduled execution stopped by GM (${doneCount}/${steps.length} steps completed). Agents returned to Rest Lounge.`
              : `Scheduled execution finished (${doneCount}/${steps.length} steps completed). Agents moved to the Rest Lounge — trace saved in Meeting Chat.`,
            deliveryStatus: 'local',
          };
          this.meeting.messages.push(finishMsg);
          this.emitMeetingMessage(finishMsg);
          this.saveState();
          this.emitSnapshot();
        }
        this.executionAbort = null;
      }
    })();

    return {
      ok: true,
      started: true,
      steps: steps.length,
      detail: `Scheduled execution started (${steps.length} steps): ${sequenceSummary}`,
    };
  }

  stopMeetingExecution(): boolean {
    if (!this.executionAbort) return false;
    this.executionAbort.abort();
    this.executionAbort = null;
    this.executingAgentId = null;
    this.activeHandoff = null;
    const prevScheduled = Array.from(this.scheduledDeskAgentIds);
    this.scheduledDeskAgentIds.clear();
    if (prevScheduled.length > 0) {
      this.postExecutionRestIds = new Set(prevScheduled);
    }
    if (this.meeting?.execution) {
      this.meeting.execution.running = false;
      this.meeting.execution.currentStepIndex = -1;
      for (const step of this.meeting.execution.steps) {
        if (step.status === 'queued' || step.status === 'running') {
          step.status = 'skipped';
        }
      }
      this.meeting.activeSpeakerId = null;
      this.meeting.pendingReplies = [];
      this.saveState();
      this.emitSnapshot();
    }
    return true;
  }

  skipExecutionStep(agentId: string): { ok: boolean; detail: string } {
    if (!this.meeting?.active || !this.meeting.execution) {
      throw new Error('No active meeting execution schedule found.');
    }
    if (this.meeting.execution.running) {
      throw new Error('Stop the currently running schedule before skipping a step.');
    }
    const step = this.meeting.execution.steps.find((s) => s.agentId === agentId);
    if (!step) {
      throw new Error('Execution step not found.');
    }
    step.status = 'skipped';
    step.completedAt = new Date().toISOString();
    const msg: MeetingMessage = {
      id: crypto.randomUUID(),
      timestamp: step.completedAt,
      senderId: 'system',
      senderName: 'Execution Scheduler',
      content: `Skipped Step ${step.order}/${this.meeting.execution.steps.length} (${step.agentName} · ${step.role}) by GM.`,
      deliveryStatus: 'local',
    };
    this.meeting.messages.push(msg);
    this.emitMeetingMessage(msg);
    this.saveState();
    this.emitSnapshot();
    return { ok: true, detail: `Skipped Step ${step.order} (${step.agentName}).` };
  }

  async retryExecutionStep(
    agentId: string,
    opts?: { customPrompt?: string; allowEdits?: boolean; dryRun?: boolean }
  ): Promise<{ ok: boolean; detail: string }> {
    if (!this.meeting?.active || !this.meeting.execution) {
      throw new Error('No active meeting execution schedule found.');
    }
    if (this.meeting.execution.running) {
      throw new Error('Wait for the active execution step to finish before retrying.');
    }
    const exec = this.meeting.execution;
    const stepIdx = exec.steps.findIndex((s) => s.agentId === agentId);
    if (stepIdx < 0) {
      throw new Error('Execution step not found.');
    }
    const step = exec.steps[stepIdx];
    const agent = this.getAgents().find((a) => a.id === agentId);
    if (!agent) {
      throw new Error(`Agent ${step.agentName} is no longer available in the office.`);
    }

    const allowEdits = opts?.allowEdits ?? exec.allowEdits;
    const dryRun = Boolean(opts?.dryRun);
    if (opts?.customPrompt !== undefined) {
      step.customPrompt = opts.customPrompt.trim() || undefined;
    }

    if (dryRun) {
      step.status = 'done';
      step.completedAt = new Date().toISOString();
      step.summary = `Dry-run retry for Step ${step.order} (${step.agentName} · ${step.role}).`;
      const msg: MeetingMessage = {
        id: crypto.randomUUID(),
        timestamp: step.completedAt,
        senderId: step.agentId,
        senderName: step.agentName,
        provider: step.provider,
        role: step.role,
        content: `[Dry-run retry] ${step.summary}`,
        kind: 'execution',
        executionStep: { index: step.order, total: exec.steps.length, status: 'done' },
        deliveryStatus: 'dry_run',
      };
      this.meeting.messages.push(msg);
      this.emitMeetingMessage(msg);
      this.saveState();
      this.emitSnapshot();
      return { ok: true, detail: `Dry-run retried Step ${step.order} (${step.agentName}).` };
    }

    const meetingId = this.meeting.id;
    const abortController = new AbortController();
    this.executionAbort = abortController;
    exec.running = true;
    exec.currentStepIndex = stepIdx;
    step.status = 'running';
    step.startedAt = new Date().toISOString();
    this.postExecutionRestIds.delete(agent.id);
    this.scheduledDeskAgentIds.add(agent.id);
    this.executingAgentId = agent.id;
    this.meeting.activeSpeakerId = agent.id;
    this.addPendingReply(agent, `retrying step ${step.order}/${exec.steps.length} at desk`);
    this.emitSnapshot();

    const completedReports = exec.steps
      .slice(0, stepIdx)
      .filter((s) => s.status === 'done' && s.summary)
      .map((s) => ({
        order: s.order,
        name: s.agentName,
        role: s.role,
        status: s.status,
        output: s.summary || '',
      }));

    void (async () => {
      try {
        const composedPrompt = this.buildExecutionStepPrompt({
          target: agent,
          assignedRole: step.role,
          stepIndex: stepIdx,
          totalSteps: exec.steps.length,
          allSteps: exec.steps,
          completedReports,
          customStepPrompt: step.customPrompt,
          allowEdits,
        });

        let res: DispatchResult;
        if (agent.isManaged) {
          res = await this.pool.sendMessageAndWait(agent.id, composedPrompt, {
            timeoutMs: 150_000,
            signal: abortController.signal,
            allowEdits,
          });
        } else {
          res = await this.dispatchMessage({
            agentId: agent.id,
            message: composedPrompt,
            expectReply: true,
            waitSeconds: 150,
          });
        }

        this.removePendingReply(agent.id);
        this.executingAgentId = null;

        if (!abortController.signal.aborted && this.meeting && this.meeting.id === meetingId) {
          const replyText = (res.reply || '').trim();
          const succeeded = Boolean(res.ok && (replyText || res.status === 'replied'));
          step.status = succeeded ? 'done' : 'failed';
          step.completedAt = new Date().toISOString();
          const finalBody = replyText
            ? replyText
            : succeeded
              ? `Retry completed Step ${step.order}/${exec.steps.length}.`
              : `Retry failed for Step ${step.order}/${exec.steps.length}: ${res.detail || res.status}`;
          step.summary = truncate(finalBody, 240);
          const traceMsg: MeetingMessage = {
            id: crypto.randomUUID(),
            timestamp: step.completedAt,
            senderId: agent.id,
            senderName: agent.name,
            provider: agent.provider,
            role: step.role,
            content: finalBody,
            kind: 'execution',
            executionStep: { index: step.order, total: exec.steps.length, status: step.status },
            deliveryStatus: res.status,
            detail: res.detail,
          };
          this.meeting.messages.push(traceMsg);
          this.emitMeetingMessage(traceMsg);
        }
      } finally {
        this.executingAgentId = null;
        this.scheduledDeskAgentIds.delete(agent.id);
        this.postExecutionRestIds.add(agent.id);
        if (this.meeting && this.meeting.id === meetingId && this.meeting.execution) {
          this.meeting.execution.running = false;
          this.meeting.execution.currentStepIndex = -1;
          this.meeting.activeSpeakerId = null;
          this.meeting.pendingReplies = [];
          this.saveState();
          this.emitSnapshot();
        }
        this.executionAbort = null;
      }
    })();

    return { ok: true, detail: `Retrying Step ${step.order} (${step.agentName}) at desk.` };
  }

  generateMeetingPlannedActions(): MeetingPlannedAction[] {
    if (!this.meeting) return [];
    const m = this.meeting;
    const allAgents = this.getAgents();
    const mutedSet = new Set(m.mutedIds || []);

    const activeIds = m.participantIds.filter(
      (id) => !mutedSet.has(id) && allAgents.some((a) => a.id === id)
    );
    const orderedIds = [...activeIds].sort((aId, bId) => {
      const aRole = m.roleAssignments?.[aId] || allAgents.find((x) => x.id === aId)?.role || '';
      const bRole = m.roleAssignments?.[bId] || allAgents.find((x) => x.id === bId)?.role || '';
      return this.roleExecutionRank(aRole) - this.roleExecutionRank(bRole);
    });

    const latestByAgent = new Map<string, MeetingMessage>();
    const latestFallbackByAgent = new Map<string, MeetingMessage>();
    for (const msg of m.messages) {
      if (msg.senderId === 'system' || msg.senderId === 'user') continue;
      if (msg.kind === 'pass') continue;
      latestFallbackByAgent.set(msg.senderId, msg);
      if (msg.deliveryStatus !== 'dry_run' && msg.deliveryStatus !== 'error') {
        latestByAgent.set(msg.senderId, msg);
      }
    }

    return orderedIds.map((id, idx) => {
      const agent = allAgents.find((a) => a.id === id)!;
      const role = m.roleAssignments?.[id] || agent.role;
      const latest = latestByAgent.get(id) || latestFallbackByAgent.get(id);
      const hasSpoken = Boolean(latest);
      const summary = latest
        ? truncate(latest.content.replace(/^\s*\[Round(?:table)?\s*#\d+(?:\s+Dry-Run)?\]\s*/i, ''), 260)
        : `No specific action proposed yet — ask @${agent.name} in chat to clarify before running.`;
      return {
        agentId: agent.id,
        agentName: agent.name,
        role,
        provider: agent.provider,
        order: idx + 1,
        summary,
        hasSpoken,
      };
    });
  }

  generateMeetingConclusionDraft(): string {
    if (!this.meeting) return '';
    const m = this.meeting;
    const agents = this.getAgents();
    const participants =
      m.participantSummary && m.participantSummary.length > 0
        ? m.participantSummary
        : m.participantIds
            .map((id) => agents.find((a) => a.id === id))
            .filter((a): a is AgentSession => Boolean(a))
            .map((a) => ({
              name: a.name,
              role: m.roleAssignments?.[a.id] || a.role,
              provider: a.provider,
            }));

    const substantive = m.messages.filter(
      (msg) =>
        msg.senderId !== 'system' &&
        msg.deliveryStatus !== 'dry_run' &&
        !msg.content.startsWith('Delivered (') &&
        !msg.content.startsWith('Directive delivered (') &&
        !msg.content.startsWith('Preview prepared for ') &&
        !msg.content.startsWith('[Roundtable #')
    );

    // Group latest contribution per specialist for a clean structured conclusion
    const latestByAgent = new Map<string, MeetingMessage>();
    const gmInputs: string[] = [];
    for (const msg of substantive) {
      if (msg.senderId === 'user') {
        gmInputs.push(truncate(msg.content, 220));
      } else {
        latestByAgent.set(msg.senderId, msg);
      }
    }

    const lines: string[] = [
      `Topic: ${m.topic}`,
      m.cwd ? `Working Directory: ${m.cwd} (${m.repoName || ''})` : '',
      `Participants: GM (Host)${
        participants.length > 0
          ? ', ' + participants.map((p) => `${p.name} (${p.role} · ${p.provider})`).join(', ')
          : ''
      }`,
      '',
    ].filter((l) => l !== '');

    if (gmInputs.length > 0) {
      lines.push('Key Questions / Directives:');
      for (const q of gmInputs.slice(-4)) {
        lines.push(`- ${q}`);
      }
      lines.push('');
    }

    if (latestByAgent.size > 0) {
      lines.push('Specialist Conclusions & Proposals:');
      for (const msg of latestByAgent.values()) {
        const roleTag = msg.role ? ` (${msg.role})` : '';
        lines.push(`- ${msg.senderName}${roleTag}: ${truncate(msg.content, 360)}`);
      }
    } else {
      lines.push('Conclusion:');
      lines.push(
        '- Meeting concluded by GM (no live model replies recorded in this session; add your final decisions here).'
      );
    }

    return lines.join('\n');
  }

  private writeMeetingNoteFile(ended: MeetingSession): string | undefined {
    try {
      fs.mkdirSync(NOTES_DIR, { recursive: true });
      const stamp = ended.endedAt
        ? ended.endedAt.slice(0, 16).replace(/[:T]/g, '-')
        : new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      const fileName = `${stamp}_${slugify(ended.topic)}.md`;
      const fullPath = path.join(NOTES_DIR, fileName);

      const participants = ended.participantSummary || [];
      const mdLines: string[] = [
        `# Meeting Record: ${ended.topic}`,
        '',
        `- **Mode:** ${ended.mode.toUpperCase()}`,
        `- **Started:** ${ended.startedAt}`,
        `- **Ended:** ${ended.endedAt || new Date().toISOString()}`,
        ended.cwd ? `- **Working Directory:** \`${ended.cwd}\` (${ended.repoName || ''})` : '',
        `- **Participants:** GM (Host)${
          participants.length > 0
            ? ', ' + participants.map((p) => `${p.name} (${p.role} · ${p.provider})`).join(', ')
            : ''
        }`,
        '',
        '## Conclusion Summary',
        '',
        ended.conclusion || 'No conclusion summary recorded.',
        '',
        '## Full Discussion Transcript',
        '',
      ].filter((l) => l !== undefined);

      for (const msg of ended.messages) {
        const who = msg.role ? `${msg.senderName} (${msg.role})` : msg.senderName;
        mdLines.push(`### ${who} — ${msg.timestamp}`);
        mdLines.push('');
        mdLines.push(msg.content);
        mdLines.push('');
      }

      fs.writeFileSync(fullPath, mdLines.join('\n'), 'utf8');
      return fullPath;
    } catch {
      return undefined;
    }
  }

  endMeeting(opts?: { conclusion?: string }): MeetingSession | null {
    if (!this.meeting) return null;
    this.roundtableAbort?.abort();
    this.roundtableAbort = null;
    this.executionAbort?.abort();
    this.executionAbort = null;
    this.executingAgentId = null;
    this.activeHandoff = null;
    this.scheduledDeskAgentIds.clear();
    this.postExecutionRestIds.clear();
    this.meetingAbort?.abort();
    this.meetingAbort = null;

    const finalConclusion =
      opts?.conclusion?.trim() || this.generateMeetingConclusionDraft();
    const endedAt = new Date().toISOString();

    const ended: MeetingSession = {
      ...this.meeting,
      active: false,
      roundtableRunning: false,
      activeSpeakerId: null,
      pendingReplies: [],
      conclusion: finalConclusion,
      endedAt,
    };
    ended.messages.push({
      id: crypto.randomUUID(),
      timestamp: endedAt,
      senderId: 'system',
      senderName: 'Meeting Room',
      content: 'Meeting marked as ended by GM. Conclusion saved to Meeting Records.',
      deliveryStatus: 'local',
    });

    const noteFilePath = this.writeMeetingNoteFile(ended);
    if (noteFilePath) {
      ended.noteFilePath = noteFilePath;
    }

    this.meetingHistory = [
      ended,
      ...this.meetingHistory.filter((m) => m.id !== ended.id),
    ].slice(0, 30);
    this.meeting = null;
    // Move meeting specialists to the Rest Lounge instead of deleting them out of the office
    this.pool.releaseMeetingAgentsToRest();
    this.saveState();
    this.emitSnapshot();
    return ended;
  }

  /**
   * Re-open a concluded meeting from history, re-gathering its participants to the
   * 3D Meeting Room table while preserving the full prior conversation transcript.
   */
  resumeMeeting(meetingId: string): MeetingSession {
    if (this.meeting?.active) {
      if (this.meeting.id === meetingId) {
        return this.meeting;
      }
      throw new MeetingAlreadyActiveError(this.meeting.topic);
    }

    const record = this.meetingHistory.find((m) => m.id === meetingId);
    if (!record) {
      throw new Error('Meeting record not found');
    }

    const now = new Date().toISOString();
    const workdir = record.cwd && fs.existsSync(record.cwd) ? record.cwd : process.cwd();
    const repoName = record.repoName || repoNameFromPath(workdir);
    const liveAgents = this.getAgents();

    const gatheredIds: string[] = [];
    const roleAssignments: Record<string, string> = {};
    const matchedKeys = new Set<string>();

    // 1. Re-seat any original participants whose sessions are still live in the room
    for (const pid of record.participantIds || []) {
      const existing = liveAgents.find((a) => a.id === pid);
      if (existing && !gatheredIds.includes(existing.id)) {
        const assignedRole = record.roleAssignments?.[pid] || existing.role;
        gatheredIds.push(existing.id);
        roleAssignments[existing.id] = assignedRole;
        matchedKeys.add(`${existing.provider}:${existing.name.toLowerCase()}`);
      }
    }

    // 2. Re-spawn fresh dedicated meeting specialists for any archived participants
    const summaryList = record.participantSummary || [];
    for (const p of summaryList) {
      const key = `${p.provider}:${p.name.toLowerCase()}`;
      if (matchedKeys.has(key)) continue;
      const created = this.pool.createStandbyAgent({
        provider: p.provider,
        name: p.name,
        role: p.role,
        cwd: workdir,
        isMeetingOnly: true,
      });
      gatheredIds.push(created.id);
      roleAssignments[created.id] = p.role;
      matchedKeys.add(key);
    }

    const finalAgents = this.getAgents().filter((a) => gatheredIds.includes(a.id));
    const finalSummary = finalAgents.map((a) => ({
      name: a.name,
      role: roleAssignments[a.id] || a.role,
      provider: a.provider,
    }));

    const resumeNotice: MeetingMessage = {
      id: crypto.randomUUID(),
      timestamp: now,
      senderId: 'system',
      senderName: 'Meeting Room',
      content: `Meeting resumed by GM — gathered ${
        finalSummary.length > 0
          ? finalSummary.map((p) => `${p.name} (${p.role})`).join(', ')
          : 'participants'
      } back to the Meeting Room for follow-up.`,
      deliveryStatus: 'local',
    };

    this.scheduledDeskAgentIds.clear();
    this.postExecutionRestIds.clear();
    this.activeHandoff = null;
    this.meetingAbort = new AbortController();
    this.meeting = {
      ...record,
      active: true,
      endedAt: undefined,
      cwd: workdir,
      repoName,
      participantIds: gatheredIds,
      mutedIds: [],
      roleAssignments,
      participantSummary: finalSummary.length > 0 ? finalSummary : record.participantSummary,
      messages: [...record.messages, resumeNotice],
      roundtableRunning: false,
      activeSpeakerId: null,
      pendingReplies: [],
    };

    // Remove temporarily from ended history while active so it appears once as Live
    this.meetingHistory = this.meetingHistory.filter((m) => m.id !== meetingId);
    this.saveState();
    this.emitSnapshot();
    return this.meeting;
  }

  // --- Sprint Task Board ---

  createTask(input: {
    title: string;
    description?: string;
    assigneeId?: string;
    assigneeRole?: string;
    provider?: AgentProvider;
    assigneeModel?: string;
    assigneeEffort?: ReasoningEffort;
    assigneePersona?: string;
    cwd?: string;
    priority?: 'low' | 'medium' | 'high';
    status?: TaskStatus;
  }): SprintTask {
    const now = new Date().toISOString();
    const assignee = input.assigneeId ? this.getAgent(input.assigneeId) : undefined;
    const roleLabel = input.assigneeRole?.trim() || undefined;
    const task: SprintTask = {
      id: crypto.randomUUID(),
      title: input.title.trim(),
      description: (input.description || '').trim(),
      status: input.status || 'backlog',
      assigneeId: assignee?.id,
      assigneeName: assignee?.name || (roleLabel ? `${roleLabel} (Role)` : undefined),
      provider: assignee?.provider || input.provider,
      assigneeRole: assignee ? assignee.role : roleLabel,
      assigneeModel: input.assigneeModel?.trim() || undefined,
      assigneeEffort: input.assigneeEffort,
      assigneePersona: input.assigneePersona?.trim() || undefined,
      cwd: input.cwd?.trim() || undefined,
      running: false,
      priority: input.priority || 'medium',
      createdAt: now,
      updatedAt: now,
    };
    this.tasks = [task, ...this.tasks];
    this.saveState();
    this.emitSnapshot();
    return task;
  }

  updateTask(
    taskId: string,
    patch: Partial<
      Pick<
        SprintTask,
        | 'title'
        | 'description'
        | 'status'
        | 'priority'
        | 'assigneeId'
        | 'assigneeRole'
        | 'provider'
        | 'assigneeModel'
        | 'assigneeEffort'
        | 'assigneePersona'
        | 'cwd'
      >
    >
  ): SprintTask | null {
    const idx = this.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return null;
    const existing = this.tasks[idx];
    const assignee =
      patch.assigneeId !== undefined
        ? patch.assigneeId
          ? this.getAgent(patch.assigneeId)
          : undefined
        : undefined;

    const nextRole =
      patch.assigneeRole !== undefined
        ? patch.assigneeRole.trim() || undefined
        : assignee
          ? assignee.role
          : patch.assigneeId === ''
            ? undefined
            : existing.assigneeRole;

    const nextAssigneeId =
      patch.assigneeId !== undefined
        ? assignee?.id
        : patch.assigneeRole !== undefined && patch.assigneeRole.trim()
          ? undefined
          : existing.assigneeId;

    const nextAssigneeName =
      patch.assigneeId !== undefined
        ? assignee?.name || (nextRole ? `${nextRole} (Role)` : undefined)
        : patch.assigneeRole !== undefined
          ? nextRole
            ? `${nextRole} (Role)`
            : undefined
          : existing.assigneeName;

    const nextProvider =
      patch.assigneeId !== undefined
        ? assignee?.provider || patch.provider
        : patch.provider !== undefined
          ? patch.provider
          : existing.provider;

    const updated: SprintTask = {
      ...existing,
      ...patch,
      assigneeId: nextAssigneeId,
      assigneeName: nextAssigneeName,
      provider: nextProvider,
      assigneeRole: nextRole,
      assigneeModel:
        patch.assigneeModel !== undefined
          ? patch.assigneeModel.trim() || undefined
          : existing.assigneeModel,
      assigneeEffort:
        patch.assigneeEffort !== undefined ? patch.assigneeEffort : existing.assigneeEffort,
      assigneePersona:
        patch.assigneePersona !== undefined
          ? patch.assigneePersona.trim() || undefined
          : existing.assigneePersona,
      updatedAt: new Date().toISOString(),
    };
    this.tasks[idx] = updated;
    this.saveState();
    this.emitSnapshot();
    return updated;
  }

  /**
   * Pick up a Backlog (or Review) task, spawn a fresh specialist if assigned to a Role
   * (or use the assigned office agent), move the card to `in_progress`, execute it,
   * and automatically move it to `review` once the agent completes!
   */
  async runTask(
    taskId: string,
    opts?: { allowEdits?: boolean; dryRun?: boolean; cwd?: string }
  ): Promise<{ ok: boolean; task: SprintTask; agentId?: string; detail: string }> {
    const idx = this.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) {
      throw new Error('Task not found');
    }
    const task = this.tasks[idx];
    if (task.running) {
      return { ok: true, task, agentId: task.assigneeId, detail: 'Task is already running.' };
    }
    if (!task.assigneeId && !task.assigneeRole) {
      throw new Error('Assign a role or an agent to this task before clicking Do It.');
    }

    const workdir =
      opts?.cwd && fs.existsSync(opts.cwd)
        ? opts.cwd
        : task.cwd && fs.existsSync(task.cwd)
          ? task.cwd
          : process.cwd();
    const allowEdits = opts?.allowEdits !== false;
    const dryRun = Boolean(opts?.dryRun);

    // Resolve existing agent OR spawn a fresh dedicated specialist for the assigned Role
    let agent = task.assigneeId ? this.getAgent(task.assigneeId) : undefined;
    if (!agent) {
      const provider: AgentProvider = task.provider || 'claude';
      const roleLabel = task.assigneeRole || 'Specialist';
      const usedNames = new Set<string>(this.getAgents().map((a) => a.name));
      const chosenName = pickPresetName(`task:${provider}:${roleLabel}:${task.id}`, usedNames);
      agent = this.pool.createStandbyAgent({
        provider,
        name: chosenName,
        role: roleLabel,
        cwd: workdir,
        model: task.assigneeModel,
        effort: task.assigneeEffort,
        persona: task.assigneePersona,
        isMeetingOnly: false,
      });
    }

    const now = new Date().toISOString();
    task.assigneeId = agent.id;
    task.assigneeName = agent.name;
    task.provider = agent.provider;
    task.assigneeRole = task.assigneeRole || agent.role;
    task.cwd = workdir;
    task.status = 'in_progress';
    task.running = true;
    task.runError = undefined;
    task.updatedAt = now;

    // Move managed agent from Rest Lounge to a free working desk chair while executing
    this.postExecutionRestIds.delete(agent.id);
    this.scheduledDeskAgentIds.add(agent.id);
    this.saveState();
    this.emitSnapshot();

    const revisionSection =
      task.revisionNotes && task.revisionNotes.length > 0
        ? [
            '',
            'GM Revision Feedback (address every point below):',
            ...task.revisionNotes.map((note, i) => `${i + 1}. ${note}`),
          ]
        : [];

    const prompt = [
      `[Sprint Task${task.revisionCount ? ` — Revision #${task.revisionCount}` : ''}]`,
      `Title: ${task.title}`,
      task.description ? `Details: ${task.description}` : '',
      `Working Directory: ${workdir} (repo: ${repoNameFromPath(workdir)})`,
      `Assigned Role: ${task.assigneeRole || agent.role}`,
      `Mode: ${
        allowEdits
          ? 'WORKSPACE EDITS ENABLED — implement/fix directly and verify.'
          : 'READ-ONLY — inspect and propose/report without modifying files.'
      }`,
      ...revisionSection,
      '',
      'Please complete this task now and end with a concise summary of what you did & verified so the GM can review and approve it.',
    ]
      .filter((line) => line !== '')
      .join('\n');

    if (dryRun) {
      const summary = `[Dry-run] ${agent.name} (${task.assigneeRole || agent.role}) completed "${task.title}"${
        task.revisionCount ? ` (Revision #${task.revisionCount})` : ''
      } and moved it to Review.`;
      task.resultSummary = summary;
      task.running = false;
      task.status = 'review';
      task.updatedAt = new Date().toISOString();
      this.scheduledDeskAgentIds.delete(agent.id);
      this.saveState();
      this.emitSnapshot();
      return { ok: true, task, agentId: agent.id, detail: summary };
    }

    const agentRef = agent;
    void (async () => {
      try {
        let res: DispatchResult;
        if (agentRef.isManaged) {
          res = await this.pool.sendMessageAndWait(agentRef.id, prompt, {
            timeoutMs: 240_000,
            allowEdits,
          });
        } else {
          res = await this.dispatchMessage({
            agentId: agentRef.id,
            message: prompt,
            expectReply: true,
            waitSeconds: 240,
          });
        }

        const currentTask = this.tasks.find((t) => t.id === taskId);
        if (!currentTask) return;

        const replyText = (res.reply || '').trim();
        const succeeded = Boolean(res.ok && (replyText || res.status === 'replied' || res.status === 'sent'));
        currentTask.running = false;
        currentTask.updatedAt = new Date().toISOString();

        if (succeeded) {
          currentTask.resultSummary = replyText
            ? truncate(replyText, 1600)
            : `Completed by ${agentRef.name} (${res.detail || res.status}). Ready for your review.`;
          currentTask.runError = undefined;
          currentTask.status = 'review';
        } else {
          currentTask.runError = res.detail || `Agent turn did not complete (${res.status})`;
        }
      } catch (err) {
        const currentTask = this.tasks.find((t) => t.id === taskId);
        if (currentTask) {
          currentTask.running = false;
          currentTask.runError =
            err instanceof Error ? truncate(err.message, 220) : 'Task execution failed';
          currentTask.updatedAt = new Date().toISOString();
        }
      } finally {
        this.scheduledDeskAgentIds.delete(agentRef.id);
        this.saveState();
        this.emitSnapshot();
      }
    })();

    return {
      ok: true,
      task,
      agentId: agent.id,
      detail: `${agent.name} (${task.assigneeRole || agent.role}) picked up "${task.title}" — will move to Review when done.`,
    };
  }

  async reviseTask(
    taskId: string,
    feedback: string,
    opts?: { allowEdits?: boolean; dryRun?: boolean }
  ): Promise<{ ok: boolean; task: SprintTask; agentId?: string; detail: string }> {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new Error('Task not found');
    }
    const clean = feedback.trim();
    if (!clean) {
      throw new Error('Revision feedback is required');
    }
    task.revisionNotes = [...(task.revisionNotes || []), clean];
    task.revisionCount = (task.revisionCount || 0) + 1;
    task.updatedAt = new Date().toISOString();
    this.saveState();
    return this.runTask(taskId, opts);
  }

  approveTask(taskId: string): SprintTask | null {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    task.status = 'done';
    task.running = false;
    task.runError = undefined;
    task.updatedAt = new Date().toISOString();
    this.saveState();
    this.emitSnapshot();
    return task;
  }

  deleteTask(taskId: string): boolean {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== taskId);
    if (this.tasks.length === before) return false;
    this.saveState();
    this.emitSnapshot();
    return true;
  }

  deleteMeetingRecord(meetingId: string): boolean {
    const before = this.meetingHistory.length;
    this.meetingHistory = this.meetingHistory.filter((m) => m.id !== meetingId);
    if (this.meetingHistory.length === before) return false;
    this.saveState();
    this.emitSnapshot();
    return true;
  }

  // --- 4-Tier Hierarchy, Active Accounts, Historical Recall & Delegation ---

  getActiveAccounts(refresh = false): Record<AgentProvider, ActiveAccountIdentity> {
    if (refresh) {
      this.activeAccounts = probeActiveAccounts();
    }
    return this.activeAccounts;
  }

  assertQuotaDispatchGate(provider: AgentProvider, dryRun = false): {
    ok: boolean;
    quotaMode: 'local-read-only' | 'active-account-dispatch';
    detail?: string;
    account?: ActiveAccountIdentity;
  } {
    if (dryRun) {
      return { ok: true, quotaMode: 'local-read-only' };
    }
    this.activeAccounts = probeActiveAccounts();
    const account = this.activeAccounts[provider];
    if (!account || !account.dispatchReady) {
      return {
        ok: false,
        quotaMode: 'local-read-only',
        account,
        detail: account?.detail || `${provider} CLI is not ready or not authenticated.`,
      };
    }
    return {
      ok: true,
      quotaMode: 'active-account-dispatch',
      account,
    };
  }

  getHierarchyTree(): {
    director: { id: string; name: string; role: string };
    seniors: Array<{ slot: SeniorSlot; binding?: PinnedSeniorBinding; agent?: AgentSession }>;
    middle: AgentSession[];
    juniors: AgentSession[];
    unassignedCount: number;
  } {
    const agents = this.getAgents();
    const seniors = (['claude-main', 'agy-main'] as const).map((slot) => {
      const binding = this.pinnedSeniors[slot];
      const agent = binding ? agents.find((a) => a.id === binding.agentId) : undefined;
      return { slot, binding, agent };
    });
    const middle = agents.filter((a) => a.hierarchy?.tier === 2);
    const juniors = agents.filter((a) => a.hierarchy?.tier === 3);
    const unassignedCount = middle.filter((m) => !m.hierarchy?.assignedSeniorId).length;
    return {
      director: { id: 'director:duke', name: 'Duke Nguyen', role: 'Director' },
      seniors,
      middle,
      juniors,
      unassignedCount,
    };
  }

  pinSenior(params: {
    slot: SeniorSlot;
    agentId?: string;
    cwd?: string;
    model?: string;
    effort?: ReasoningEffort;
    cliSessionId?: string;
    autoResumeOnBoot?: boolean;
  }): { binding: PinnedSeniorBinding; agent: AgentSession } {
    const expectedProvider: 'claude' | 'gemini' =
      params.slot === 'claude-main' ? 'claude' : 'gemini';
    const cwd = params.cwd && fs.existsSync(params.cwd) ? params.cwd : process.cwd();
    const displayName = params.slot === 'claude-main' ? 'Claude Main' : 'AGY Main';

    let agent = params.agentId ? this.getAgent(params.agentId) : undefined;
    if (!agent) {
      const id = params.agentId || `managed:${expectedProvider}:senior-${params.slot}`;
      agent = this.pool.attachResumableSession({
        id,
        provider: expectedProvider,
        cliSessionId: params.cliSessionId,
        name: displayName,
        role: 'Senior Coordinator',
        cwd,
        model: params.model,
        effort: params.effort,
        allowEdits: true,
        autoMode: true,
        tier: 1,
        seniorSlot: params.slot,
      });
    }

    const resolvedCwd = agent.cwd || cwd;
    const validClaudeSessionId =
      expectedProvider === 'claude'
        ? params.cliSessionId && claudeSessionExistsForCwd(params.cliSessionId, resolvedCwd)
          ? params.cliSessionId
          : claudeSessionExistsForCwd(agent.rawId, resolvedCwd)
            ? agent.rawId
            : undefined
        : params.cliSessionId;

    const binding: PinnedSeniorBinding = {
      slot: params.slot,
      provider: expectedProvider,
      agentId: agent.id,
      cliSessionId: validClaudeSessionId,
      cwd: resolvedCwd,
      model: sanitizeCliModelArg(params.model) || sanitizeCliModelArg(agent.model),
      effort: params.effort,
      pinnedAt: new Date().toISOString(),
      autoResumeOnBoot: params.autoResumeOnBoot !== false,
    };

    delete this.unpinnedSeniors[params.slot];
    this.pinnedSeniors[params.slot] = binding;
    this.customNames[agent.id] = displayName;
    this.customRoles[agent.id] = 'Senior Coordinator';
    this.saveState();
    this.emitSnapshot();
    return { binding, agent: this.getAgent(agent.id) || agent };
  }

  unpinSenior(slot: SeniorSlot): boolean {
    const existing = this.pinnedSeniors[slot];
    if (!existing) return false;
    delete this.pinnedSeniors[slot];
    this.unpinnedSeniors[slot] = true;
    this.saveState();
    this.emitSnapshot();
    return true;
  }

  reassignParent(agentId: string, parentId: string | null): boolean {
    if (!parentId) {
      delete this.agentSeniorOverrides[agentId];
    } else {
      this.agentSeniorOverrides[agentId] = parentId;
    }
    this.saveState();
    this.emitSnapshot();
    return true;
  }

  queryHistory(params: HistoryQueryParams): Promise<HistoryQueryResult> {
    return searchHistoricalConversations(params);
  }

  summarizeHistory(provider: AgentProvider, rawId: string): HistoricalContextDigest | null {
    return summarizeHistoricalConversation(provider, rawId);
  }

  async resumeMiddleSession(req: ResumeMiddleRequest): Promise<{
    ok: boolean;
    agent?: AgentSession;
    dispatch?: DispatchResult;
    accountWarning?: string;
    detail?: string;
  }> {
    const hasPrompt = Boolean(req.prompt?.trim());
    const gate = this.assertQuotaDispatchGate(req.provider, req.dryRun || !hasPrompt);
    if (hasPrompt && !req.dryRun && !gate.ok) {
      return { ok: false, detail: gate.detail };
    }

    const existingLive = this.externalAgents.find(
      (a) => a.provider === req.provider && a.rawId === req.rawId
    );
    const digest = summarizeHistoricalConversation(req.provider, req.rawId);
    const cwd =
      (req.cwd && fs.existsSync(req.cwd) ? req.cwd : undefined) ||
      (digest?.cwd && fs.existsSync(digest.cwd) ? digest.cwd : undefined) ||
      existingLive?.cwd ||
      process.cwd();
    const defaultSeniorSlot: SeniorSlot | undefined =
      req.provider === 'claude' ? 'claude-main' : req.provider === 'gemini' ? 'agy-main' : undefined;
    const assignedSeniorId =
      req.assignedSeniorId ||
      (defaultSeniorSlot ? this.pinnedSeniors[defaultSeniorSlot]?.agentId : undefined);
    const parentAgentId = req.parentAgentId || assignedSeniorId;

    let attachedAgent: AgentSession;
    if (existingLive && existingLive.isLiveProcess && req.transport !== 'cli') {
      if (parentAgentId) {
        this.agentSeniorOverrides[existingLive.id] = parentAgentId;
      }
      attachedAgent = this.getAgent(existingLive.id) || existingLive;
    } else {
      const managedId = `managed:${req.provider}:recalled-${req.rawId.slice(0, 12)}`;
      attachedAgent = this.pool.attachResumableSession({
        id: managedId,
        provider: req.provider,
        cliSessionId: req.rawId,
        name: digest?.title || `${req.provider}-${req.rawId.slice(0, 6)}`,
        role: req.targetTier === 3 ? 'Junior Subagent' : 'Middle Executor',
        cwd,
        model: req.model,
        effort: req.effort,
        allowEdits: req.allowEdits,
        autoMode: req.autoMode,
        tier: req.targetTier === 3 ? 3 : 2,
        parentAgentId,
        recalledFromSessionId: req.rawId,
      });
      this.resumedMiddleSessions[attachedAgent.id] = {
        provider: req.provider,
        rawId: req.rawId,
        managedAgentId: attachedAgent.id,
        cwd,
        resumedAt: new Date().toISOString(),
      };
    }

    if (parentAgentId) {
      this.handoffs.push({
        id: crypto.randomUUID(),
        fromAgentId: parentAgentId,
        toAgentId: attachedAgent.id,
        chain: [parentAgentId, attachedAgent.id],
        label: 'Recall & Resume',
        startedAt: new Date().toISOString(),
      });
    }

    let dispatch: DispatchResult | undefined;
    if (hasPrompt) {
      if (attachedAgent.isManaged) {
        dispatch = this.pool.sendMessage(attachedAgent.id, req.prompt!.trim(), req.dryRun, {
          allowEdits: req.allowEdits,
        });
      } else if (req.provider === 'claude' && req.transport === 'cli') {
        dispatch = await dispatchViaClaudeResume({
          rawId: req.rawId,
          cwd,
          message: req.prompt!.trim(),
          dryRun: req.dryRun,
          allowEdits: req.allowEdits,
        });
      } else {
        dispatch = await this.dispatchMessage({
          agentId: attachedAgent.id,
          message: req.prompt!.trim(),
          dryRun: req.dryRun,
          expectReply: false,
        });
      }
    }

    this.saveState();
    this.emitSnapshot();

    const activeAccount = this.activeAccounts[req.provider];
    const accountWarning = activeAccount?.email
      ? `Dispatches use currently signed-in ${req.provider} account (${activeAccount.email}).`
      : undefined;

    return {
      ok: true,
      agent: this.getAgent(attachedAgent.id) || attachedAgent,
      dispatch,
      accountWarning,
      detail: hasPrompt
        ? `Resumed ${attachedAgent.name} and dispatched prompt`
        : `Attached ${attachedAgent.name} in standby (0 quota)`,
    };
  }

  listAssignments(filter?: { status?: DelegationAssignment['status']; toAgentId?: string }): DelegationAssignment[] {
    return this.assignments.filter((a) => {
      if (filter?.status && a.status !== filter.status) return false;
      if (filter?.toAgentId && a.toAgentId !== filter.toAgentId) return false;
      return true;
    });
  }

  async delegateTask(req: DelegateTaskRequest): Promise<{
    ok: boolean;
    assignment?: DelegationAssignment;
    dispatch?: DispatchResult;
    detail?: string;
  }> {
    let targetId = req.toAgentId;
    if (targetId === 'claude-main' || targetId === 'agy-main') {
      const bound = this.pinnedSeniors[targetId];
      if (bound) {
        targetId = bound.agentId;
      } else {
        const pinned = this.pinSenior({
          slot: targetId,
          cwd: req.cwd,
        });
        targetId = pinned.agent.id;
      }
    }

    const targetAgent = this.getAgent(targetId);
    if (!targetAgent) {
      return { ok: false, detail: `Target agent "${req.toAgentId}" not found` };
    }

    const gate = this.assertQuotaDispatchGate(targetAgent.provider, Boolean(req.dryRun));
    if (!req.dryRun && !gate.ok) {
      return { ok: false, detail: gate.detail };
    }

    const fromAgentId = req.fromAgentId || 'director:duke';
    const fromAgent = fromAgentId === 'director:duke' ? undefined : this.getAgent(fromAgentId);
    const fromTier: AgentTier = fromAgentId === 'director:duke' ? 0 : fromAgent?.hierarchy?.tier ?? 1;
    const toTier: AgentTier = targetAgent.hierarchy?.tier ?? 2;

    // Zero-token local extractive context injection for recalled history IDs
    const contextBlocks: string[] = [];
    if (Array.isArray(req.attachHistoryIds)) {
      for (const hid of req.attachHistoryIds.slice(0, 5)) {
        const colonIdx = hid.indexOf(':');
        if (colonIdx <= 0) continue;
        const prov = hid.slice(0, colonIdx) as AgentProvider;
        const raw = hid.slice(colonIdx + 1);
        const digest = summarizeHistoricalConversation(prov, raw);
        if (digest?.digestMarkdown) {
          contextBlocks.push(digest.digestMarkdown);
        }
      }
    }

    const effectivePrompt =
      contextBlocks.length > 0
        ? `[Attached Historical Context — Local Read]\n${contextBlocks.join('\n\n')}\n\n[Delegated Directive]\n${req.prompt.trim()}`
        : req.prompt.trim();

    const now = new Date().toISOString();
    const assignment: DelegationAssignment = {
      id: crypto.randomUUID(),
      fromTier,
      fromAgentId,
      toTier,
      toAgentId: targetAgent.id,
      targetSessionRawId: targetAgent.recalledFromSessionId || targetAgent.rawId,
      taskTitle: truncate(req.title?.trim() || req.prompt.trim(), 80),
      prompt: req.prompt.trim(),
      cwd: req.cwd || targetAgent.cwd || process.cwd(),
      allowEdits: Boolean(req.allowEdits),
      status: req.dryRun ? 'completed' : 'running',
      dispatchMode: targetAgent.recalledFromSessionId
        ? 'resume-middle'
        : targetAgent.isManaged
          ? 'new-session'
          : 'live-inbox',
      createdAt: now,
      updatedAt: now,
      completedAt: req.dryRun ? now : undefined,
      resultSummary: req.dryRun ? `[Dry-run] Delegated to ${targetAgent.name}` : undefined,
    };

    this.assignments = [assignment, ...this.assignments].slice(0, 100);
    this.handoffs.push({
      id: crypto.randomUUID(),
      fromAgentId,
      toAgentId: targetAgent.id,
      chain: [fromAgentId, targetAgent.id],
      label: assignment.taskTitle,
      startedAt: now,
    });
    this.emitAssignmentUpdate(assignment);
    this.saveState();
    this.emitSnapshot();

    if (req.dryRun) {
      return {
        ok: true,
        assignment,
        dispatch: {
          ok: true,
          agentId: targetAgent.id,
          status: 'dry_run',
          detail: `[Dry-run] Delegation prepared for ${targetAgent.name}`,
        },
      };
    }

    let dispatch: DispatchResult;
    if (targetAgent.isManaged && req.expectReply) {
      dispatch = await this.pool.sendMessageAndWait(targetAgent.id, effectivePrompt, {
        timeoutMs: Math.min(240, Math.max(15, req.waitSeconds ?? 90)) * 1000,
        allowEdits: req.allowEdits,
      });
    } else if (targetAgent.isManaged) {
      dispatch = this.pool.sendMessage(targetAgent.id, effectivePrompt, false, {
        allowEdits: req.allowEdits,
      });
    } else {
      dispatch = await this.dispatchMessage({
        agentId: targetAgent.id,
        message: effectivePrompt,
        expectReply: req.expectReply,
        waitSeconds: req.waitSeconds,
      });
    }

    const doneAt = new Date().toISOString();
    assignment.updatedAt = doneAt;
    if (!dispatch.ok) {
      assignment.status = 'failed';
      assignment.errorDetail = dispatch.detail || 'Delegation dispatch failed';
      assignment.completedAt = doneAt;
    } else if (dispatch.status === 'replied' || dispatch.status === 'sent' || dispatch.status === 'queued') {
      assignment.status = dispatch.reply ? 'completed' : 'running';
      if (dispatch.reply) {
        assignment.resultSummary = truncate(dispatch.reply, 1200);
        assignment.completedAt = doneAt;
      }
    }

    this.emitAssignmentUpdate(assignment);
    this.saveState();
    this.emitSnapshot();

    return { ok: dispatch.ok, assignment, dispatch };
  }

  cancelAssignment(assignmentId: string): DelegationAssignment | null {
    const found = this.assignments.find((a) => a.id === assignmentId);
    if (!found) return null;
    if (found.status === 'running' || found.status === 'queued') {
      found.status = 'cancelled';
      found.updatedAt = new Date().toISOString();
      found.completedAt = found.updatedAt;
      this.pool.stopAgent(found.toAgentId);
      this.emitAssignmentUpdate(found);
      this.saveState();
      this.emitSnapshot();
    }
    return found;
  }
}
