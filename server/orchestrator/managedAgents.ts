import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type {
  ActivityEntry,
  AgentSession,
  DispatchResult,
  ReasoningEffort,
  SeniorSlot,
  SpawnAgentRequest,
} from '../../shared/types.js';
import { buildSpawnSpec, repoNameFromPath, truncate } from '../discovery/helpers.js';
import { getClaudeBin } from '../discovery/claudeAdapter.js';
import { getCodexCliBin } from '../discovery/codexAdapter.js';
import { getAgyBin } from '../discovery/geminiAdapter.js';
import {
  buildAgyTurnArgs,
  buildClaudeTurnArgs,
  buildCodexTurnArgs,
  claudeSessionExistsForCwd,
  parseAgyJsonEnvelope,
  parseClaudeStreamLine,
  sanitizeCliModelArg,
} from './cliCommandBuilder.js';
import { classifyToolAction } from '../discovery/traceInspector.js';
import { extractAttachedImagePaths, getUploadsDir } from '../uploads.js';
export { sanitizeCliModelArg };

/** Hard ceiling for one CLI turn so a hung agent can't hold a slot forever. */
const TURN_TIMEOUT_MS = 30 * 60_000;
/** Grace period between SIGTERM and SIGKILL when stopping a turn. */
const KILL_GRACE_MS = 4_000;
/** Cap for captured stdout/stderr so a chatty CLI can't grow memory without bound. */
const MAX_BUF_CHARS = 400_000;

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function appendCapped(buf: string, chunk: string): string {
  const next = buf + chunk;
  return next.length > MAX_BUF_CHARS ? next.slice(next.length - MAX_BUF_CHARS) : next;
}

interface ManagedRecord {
  session: AgentSession;
  proc: ChildProcess | null;
  lastOutput: string;
  /** Requested CLI model override (e.g. sonnet, opus, gpt-5-codex, gemini-4-neon-high) */
  requestedModel?: string;
  /** Requested CLI reasoning effort (low | medium | high) */
  requestedEffort?: ReasoningEffort;
  /** Optional built-in role persona injected on the first turn */
  persona?: string;
  /** External CLI session/thread ID for multi-turn resume */
  cliSessionId?: string;
  /** Per-session permission: run turns with edits auto-accepted */
  allowEdits: boolean;
  /** Per-session permission: auto mode (Claude auto / Codex --approve-for-me / Agy --mode auto) */
  autoMode: boolean;
  /** True when attached to a preexisting historical cliSessionId so turn 1 resumes instead of creating fresh */
  resumeExisting?: boolean;
  turnCount: number;
  turnWaiters: Array<(res: DispatchResult) => void>;
}

/**
 * Keep full Markdown structure (newlines, headings, tables, code blocks) intact for chat UI,
 * capping only very large outputs so WebSocket snapshots stay fast.
 */
function clampMarkdown(text: string, maxChars = 18_000): string {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n\n… *(truncated at ${maxChars.toLocaleString()} chars)*`;
}

export class ManagedAgentPool {
  private records = new Map<string, ManagedRecord>();
  private onActivity?: (agentId: string, entry: ActivityEntry) => void;
  private onChange?: () => void;
  private onTurnComplete?: (
    agentId: string,
    replyText: string,
    ok: boolean,
    errorDetail?: string
  ) => void;
  /** Child processes killed on purpose, so their exit isn't reported as a failure. */
  private stoppedProcs = new WeakSet<ChildProcess>();

  constructor(opts?: {
    onActivity?: (agentId: string, entry: ActivityEntry) => void;
    onChange?: () => void;
    onTurnComplete?: (
      agentId: string,
      replyText: string,
      ok: boolean,
      errorDetail?: string
    ) => void;
  }) {
    this.onActivity = opts?.onActivity;
    this.onChange = opts?.onChange;
    this.onTurnComplete = opts?.onTurnComplete;
  }

  list(): AgentSession[] {
    return Array.from(this.records.values()).map((r) => ({ ...r.session }));
  }

  get(agentId: string): AgentSession | undefined {
    return this.records.get(agentId)?.session;
  }

  spawnAgent(req: SpawnAgentRequest): AgentSession {
    const rawId = crypto.randomUUID();
    const id = `managed:${req.provider}:${rawId}`;
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : process.cwd();
    const now = new Date().toISOString();

    const session: AgentSession = {
      id,
      rawId,
      provider: req.provider,
      name: req.name.trim() || `${req.provider}-${rawId.slice(0, 5)}`,
      role: req.role.trim() || 'Managed Specialist',
      status: 'working',
      source: 'managed',
      sourceLabel: 'Agent Room Managed',
      cwd,
      repoName: repoNameFromPath(cwd),
      model:
        req.model ||
        (req.provider === 'claude'
          ? 'Claude Code CLI'
          : req.provider === 'codex'
            ? 'Codex CLI'
            : 'Antigravity / Gemini'),
      startedAt: now,
      updatedAt: now,
      currentTask: truncate(req.prompt, 180),
      canReceiveMessages: true,
      messagingNote: 'Managed directly inside Office of Agents',
      isLiveProcess: true,
      isManaged: true,
      inMeeting: false,
      zone: 'desk',
      inactiveHours: 0,
      isSubagent: req.tier === 3 || Boolean(req.parentId),
      parentAgentId: req.parentId,
      recalledFromSessionId: req.recalledSessionId,
      quotaMode: 'active-account-dispatch',
      hierarchy: {
        tier: req.tier ?? (req.parentId ? 3 : 2),
        parentAgentId: req.parentId,
        nestingDepth: req.tier === 3 || req.parentId ? 1 : 0,
        resumable: true,
        resumeKind: 'managed-turn',
      },
      recentActivity: [
        {
          id: crypto.randomUUID(),
          timestamp: now,
          kind: 'user',
          label: 'You',
          text: clampMarkdown(req.prompt, 8000),
        },
      ],
    };

    const record: ManagedRecord = {
      session,
      proc: null,
      lastOutput: '',
      requestedModel: sanitizeCliModelArg(req.model),
      requestedEffort: req.effort,
      persona: req.persona?.trim() || undefined,
      cliSessionId: req.provider === 'claude' ? rawId : undefined,
      allowEdits: Boolean(req.allowEdits || req.autoMode),
      autoMode: Boolean(req.autoMode),
      turnCount: 0,
      turnWaiters: [],
    };
    session.allowEdits = record.allowEdits;
    session.autoMode = record.autoMode;
    this.records.set(id, record);
    const initialPrompt = req.persona?.trim()
      ? `[Role: ${session.role} — ${req.persona.trim()}]\n\n${req.prompt}`
      : req.prompt;
    this.runTurn(record, initialPrompt, record.allowEdits);
    this.onChange?.();
    return session;
  }

  /**
   * Create a fresh dedicated specialist session (e.g. for a role-based meeting squad)
   * without running an initial turn yet — ready for the Meeting Roundtable engine.
   */
  createStandbyAgent(req: {
    provider: AgentSession['provider'];
    name: string;
    role: string;
    cwd: string;
    model?: string;
    effort?: ReasoningEffort;
    persona?: string;
    isMeetingOnly?: boolean;
  }): AgentSession {
    const rawId = crypto.randomUUID();
    const id = `managed:${req.provider}:${rawId}`;
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : process.cwd();
    const now = new Date().toISOString();

    const session: AgentSession = {
      id,
      rawId,
      provider: req.provider,
      name: req.name.trim() || `${req.provider}-${rawId.slice(0, 5)}`,
      role: req.role.trim() || 'Specialist',
      status: 'idle',
      source: 'managed',
      sourceLabel: req.isMeetingOnly ? 'Meeting Specialist' : 'Agent Room Managed',
      cwd,
      repoName: repoNameFromPath(cwd),
      model:
        req.model?.trim() ||
        (req.provider === 'claude'
          ? 'Claude Code CLI'
          : req.provider === 'codex'
            ? 'Codex CLI'
            : 'Antigravity / Gemini'),
      startedAt: now,
      updatedAt: now,
      currentTask: `Joined Meeting Room as ${req.role}`,
      canReceiveMessages: true,
      messagingNote: 'Fresh dedicated meeting session (isolated from desk agents)',
      isLiveProcess: true,
      isManaged: true,
      isMeetingOnly: Boolean(req.isMeetingOnly),
      inMeeting: Boolean(req.isMeetingOnly),
      zone: req.isMeetingOnly ? 'meeting' : 'desk',
      inactiveHours: 0,
      recentActivity: [],
    };

    const record: ManagedRecord = {
      session,
      proc: null,
      lastOutput: '',
      requestedModel: sanitizeCliModelArg(req.model),
      requestedEffort: req.effort,
      persona: req.persona?.trim() || undefined,
      cliSessionId: req.provider === 'claude' ? rawId : undefined,
      allowEdits: false,
      autoMode: false,
      turnCount: 0,
      turnWaiters: [],
    };
    session.allowEdits = false;
    this.records.set(id, record);
    this.onChange?.();
    return session;
  }

  /**
   * Attach a historical session or pinned Senior slot in standby (status='idle', 0 CLI processes spawned)
   * so follow-up turns resume the underlying CLI session ID cleanly without consuming quota on boot.
   */
  attachResumableSession(req: {
    id?: string;
    provider: AgentSession['provider'];
    cliSessionId?: string;
    name: string;
    role: string;
    cwd: string;
    model?: string;
    effort?: ReasoningEffort;
    allowEdits?: boolean;
    autoMode?: boolean;
    tier: 1 | 2 | 3;
    seniorSlot?: SeniorSlot;
    parentAgentId?: string;
    recalledFromSessionId?: string;
  }): AgentSession {
    const existing = req.id ? this.records.get(req.id) : undefined;
    if (existing) {
      existing.session.name = req.name;
      existing.session.role = req.role;
      existing.session.isPinnedSenior = req.tier === 1;
      existing.session.hierarchy = {
        tier: req.tier,
        seniorSlot: req.seniorSlot,
        parentAgentId: req.parentAgentId,
        rootAgentId: req.parentAgentId || existing.session.id,
        nestingDepth: req.tier === 3 ? 1 : 0,
        resumable: true,
        resumeKind:
          req.provider === 'claude'
            ? 'claude-resume'
            : req.provider === 'gemini'
              ? 'agy-conversation'
              : 'codex-resume',
      };
      this.onChange?.();
      return existing.session;
    }

    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : process.cwd();
    const effectiveCliSessionId =
      req.provider === 'claude'
        ? req.cliSessionId && claudeSessionExistsForCwd(req.cliSessionId, cwd)
          ? req.cliSessionId
          : undefined
        : req.cliSessionId;
    const rawId = effectiveCliSessionId || crypto.randomUUID();
    const id = req.id || `managed:${req.provider}:${rawId}`;
    const now = new Date().toISOString();

    const session: AgentSession = {
      id,
      rawId,
      provider: req.provider,
      name: req.name.trim() || `${req.provider}-${rawId.slice(0, 6)}`,
      role: req.role.trim() || (req.tier === 1 ? 'Senior Coordinator' : 'Middle Executor'),
      status: 'idle',
      source: 'managed',
      sourceLabel: req.tier === 1 ? 'Pinned Senior Lead' : 'Recalled Session',
      cwd,
      repoName: repoNameFromPath(cwd),
      model:
        req.model?.trim() ||
        (req.provider === 'claude'
          ? 'Claude Code CLI'
          : req.provider === 'codex'
            ? 'Codex CLI'
            : 'Antigravity / Gemini'),
      startedAt: now,
      updatedAt: now,
      currentTask:
        req.tier === 1
          ? 'Standing by to recall sessions & delegate work'
          : `Recalled from ${rawId.slice(0, 8)} — ready`,
      canReceiveMessages: true,
      messagingNote: effectiveCliSessionId
        ? `Resumes ${req.provider} session ${effectiveCliSessionId.slice(0, 8)}`
        : 'Managed standby session',
      isLiveProcess: true,
      isManaged: true,
      isPinnedSenior: req.tier === 1,
      isHistorical: Boolean(req.recalledFromSessionId),
      isSubagent: req.tier === 3,
      parentAgentId: req.parentAgentId,
      recalledFromSessionId: req.recalledFromSessionId,
      quotaMode: 'local-read-only',
      inMeeting: false,
      zone: req.tier === 1 ? 'desk' : 'rest',
      inactiveHours: 0,
      hierarchy: {
        tier: req.tier,
        seniorSlot: req.seniorSlot,
        parentAgentId: req.parentAgentId,
        rootAgentId: req.parentAgentId || id,
        nestingDepth: req.tier === 3 ? 1 : 0,
        resumable: true,
        resumeKind:
          req.provider === 'claude'
            ? 'claude-resume'
            : req.provider === 'gemini'
              ? 'agy-conversation'
              : 'codex-resume',
      },
      recentActivity: [],
    };

    const record: ManagedRecord = {
      session,
      proc: null,
      lastOutput: '',
      requestedModel: sanitizeCliModelArg(req.model),
      requestedEffort: req.effort,
      cliSessionId: effectiveCliSessionId || (req.provider === 'claude' ? rawId : undefined),
      resumeExisting: Boolean(effectiveCliSessionId),
      allowEdits: Boolean(req.allowEdits || req.autoMode),
      autoMode: Boolean(req.autoMode),
      turnCount: effectiveCliSessionId ? 1 : 0,
      turnWaiters: [],
    };
    session.allowEdits = record.allowEdits;
    session.autoMode = record.autoMode;
    this.records.set(id, record);
    this.onChange?.();
    return session;
  }

  removeMeetingOnlyAgents(): void {
    let changed = false;
    for (const [id, record] of this.records.entries()) {
      if (record.session.isMeetingOnly) {
        if (record.proc && !record.proc.killed) {
          record.proc.kill('SIGTERM');
        }
        this.records.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChange?.();
  }

  /**
   * Release meeting specialists to the Rest Lounge instead of deleting them out of the office.
   * Caps idle meeting alumni at `maxRetained` so the Rest Lounge stays tidy across many meetings.
   */
  releaseMeetingAgentsToRest(maxRetained = 6): void {
    let changed = false;
    const now = new Date().toISOString();
    const meetingOnlyRecords: ManagedRecord[] = [];

    for (const record of this.records.values()) {
      if (record.session.isMeetingOnly) {
        if (record.proc && !record.proc.killed) {
          record.proc.kill('SIGTERM');
        }
        record.session.inMeeting = false;
        record.session.zone = 'rest';
        record.session.status = 'idle';
        record.session.currentTask = 'Resting in lounge after meeting';
        record.session.updatedAt = now;
        meetingOnlyRecords.push(record);
        changed = true;
      }
    }

    // Keep the most recent `maxRetained` alumni in the Rest Lounge; trim older ones cleanly
    if (meetingOnlyRecords.length > maxRetained) {
      meetingOnlyRecords.sort((a, b) =>
        (b.session.startedAt || '').localeCompare(a.session.startedAt || '')
      );
      for (const stale of meetingOnlyRecords.slice(maxRetained)) {
        this.records.delete(stale.session.id);
      }
    }

    if (changed) this.onChange?.();
  }

  renameAgent(agentId: string, name: string, role?: string): boolean {
    const record = this.records.get(agentId);
    if (!record) return false;
    if (name.trim()) record.session.name = name.trim();
    if (role !== undefined && role.trim()) record.session.role = role.trim();
    this.onChange?.();
    return true;
  }

  appendActivity(agentId: string, entry: ActivityEntry): boolean {
    const record = this.records.get(agentId);
    if (!record) return false;
    this.pushActivity(record, entry);
    this.onChange?.();
    return true;
  }

  setCwd(agentId: string, cwd: string): boolean {
    const record = this.records.get(agentId);
    if (!record || !cwd.trim()) return false;
    record.session.cwd = cwd;
    record.session.repoName = repoNameFromPath(cwd);
    if (
      record.session.provider === 'claude' &&
      !claudeSessionExistsForCwd(record.cliSessionId, cwd)
    ) {
      const freshId = crypto.randomUUID();
      record.cliSessionId = freshId;
      record.session.rawId = freshId;
      record.resumeExisting = false;
      record.turnCount = 0;
      record.session.messagingNote = 'Managed standby session';
    }
    record.session.updatedAt = new Date().toISOString();
    this.onChange?.();
    return true;
  }

  sendMessage(
    agentId: string,
    message: string,
    dryRun?: boolean,
    opts?: { allowEdits?: boolean; displayText?: string }
  ): DispatchResult {
    const record = this.records.get(agentId);
    if (!record) {
      return { ok: false, agentId, status: 'error', detail: 'Managed agent not found' };
    }
    if (dryRun) {
      return {
        ok: true,
        agentId,
        status: 'dry_run',
        detail: `Dry-run ready for managed ${record.session.provider} agent "${record.session.name}"`,
      };
    }
    if (record.proc && !record.proc.killed && record.session.status === 'working') {
      return {
        ok: false,
        agentId,
        status: 'working',
        detail: 'Managed agent is currently running a turn. Stop it or wait for completion.',
      };
    }
    const visibleText = opts?.displayText?.trim() || message;
    const entry: ActivityEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      kind: 'user',
      label: 'You',
      text: clampMarkdown(visibleText, 8000),
    };
    this.pushActivity(record, entry);
    record.session.currentTask = truncate(visibleText, 180);
    record.session.status = 'working';
    record.session.updatedAt = entry.timestamp;
    const effectivePrompt =
      record.turnCount === 0 && record.persona
        ? `[Role: ${record.session.role} — ${record.persona}]\n\n${message}`
        : message;
    this.runTurn(record, effectivePrompt, opts?.allowEdits ?? record.allowEdits);
    this.onChange?.();
    return {
      ok: true,
      agentId,
      status: 'working',
      detail: `Dispatched to managed ${record.session.provider} process`,
    };
  }

  sendMessageAndWait(
    agentId: string,
    message: string,
    opts?: { dryRun?: boolean; timeoutMs?: number; signal?: AbortSignal; allowEdits?: boolean }
  ): Promise<DispatchResult> {
    const initial = this.sendMessage(agentId, message, opts?.dryRun, {
      allowEdits: opts?.allowEdits,
    });
    if (opts?.dryRun || !initial.ok) {
      return Promise.resolve(initial);
    }
    const record = this.records.get(agentId);
    if (!record) return Promise.resolve(initial);

    return new Promise<DispatchResult>((resolve) => {
      let settled = false;
      const done = (res: DispatchResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const onAbort = () =>
        done({
          ok: false,
          agentId,
          status: 'not_observed',
          detail: 'Stopped by GM before managed turn completed',
        });
      const timer = setTimeout(
        () =>
          done({
            ok: true,
            agentId,
            status: 'working',
            detail: 'Managed agent is still working (exceeded wait window)',
          }),
        opts?.timeoutMs ?? 90_000
      );
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      record.turnWaiters.push(done);
    });
  }

  /** Toggle whether this managed session may edit files on its next turns. */
  setAllowEdits(agentId: string, allow: boolean): boolean {
    const record = this.records.get(agentId);
    if (!record) return false;
    record.allowEdits = allow;
    record.session.allowEdits = allow;
    if (!allow) {
      record.autoMode = false;
      record.session.autoMode = false;
    }
    this.onChange?.();
    return true;
  }

  /** Toggle auto mode, which also lets the session run commands (implies edits). */
  setAutoMode(agentId: string, auto: boolean): boolean {
    const record = this.records.get(agentId);
    if (!record) return false;
    record.autoMode = auto;
    record.session.autoMode = auto;
    if (auto) {
      record.allowEdits = true;
      record.session.allowEdits = true;
    }
    this.onChange?.();
    return true;
  }

  /** Terminate process tree cleanly on Windows (taskkill /T /F) and SIGTERM->SIGKILL on POSIX. */
  private killProc(record: ManagedRecord) {
    const proc = record.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    this.stoppedProcs.add(proc);
    if (process.platform === 'win32' && proc.pid) {
      execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {
        // ignore if already exited
      });
      return;
    }
    proc.kill('SIGTERM');
    const t = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }, KILL_GRACE_MS);
    t.unref();
  }

  private settleWaiters(record: ManagedRecord, result: DispatchResult) {
    for (const w of record.turnWaiters.splice(0)) w(result);
  }

  stopAgent(agentId: string): boolean {
    const record = this.records.get(agentId);
    if (!record) return false;
    this.killProc(record);
    record.session.status = 'idle';
    record.session.streamingText = undefined;
    record.session.updatedAt = new Date().toISOString();
    this.pushActivity(record, {
      id: crypto.randomUUID(),
      timestamp: record.session.updatedAt,
      kind: 'system',
      label: 'Stopped',
      text: 'Turn stopped by operator.',
    });
    this.settleWaiters(record, {
      ok: false,
      agentId,
      status: 'not_observed',
      detail: 'Turn stopped by operator',
    });
    this.onChange?.();
    return true;
  }

  removeAgent(agentId: string): boolean {
    const record = this.records.get(agentId);
    if (!record) return false;
    this.killProc(record);
    this.settleWaiters(record, {
      ok: false,
      agentId,
      status: 'not_observed',
      detail: 'Agent removed',
    });
    this.records.delete(agentId);
    this.onChange?.();
    return true;
  }

  /** Kill every running CLI child (server shutdown) so none are orphaned. */
  dispose() {
    for (const record of this.records.values()) {
      if (record.proc && record.proc.exitCode === null) {
        this.stoppedProcs.add(record.proc);
        if (process.platform === 'win32' && record.proc.pid) {
          execFile('taskkill', ['/PID', String(record.proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
        } else {
          record.proc.kill('SIGTERM');
        }
      }
    }
  }

  private pushActivity(record: ManagedRecord, entry: ActivityEntry) {
    record.session.recentActivity = [...record.session.recentActivity, entry].slice(-40);
    record.session.updatedAt = entry.timestamp;
    this.onActivity?.(record.session.id, entry);
  }

  private runTurn(record: ManagedRecord, prompt: string, allowEdits = false) {
    const { provider, cwd, name } = record.session;
    const isFollowUp = record.turnCount > 0 || Boolean(record.resumeExisting);
    record.turnCount += 1;
    record.session.quotaMode = 'active-account-dispatch';
    let bin: string | null = null;
    let args: string[] = [];

    const attachedImages = extractAttachedImagePaths(prompt);
    const extraDirs = attachedImages.length > 0 ? [getUploadsDir()] : [];

    if (provider === 'claude') {
      bin = getClaudeBin();
      const canResume = Boolean(
        isFollowUp &&
          record.cliSessionId &&
          claudeSessionExistsForCwd(record.cliSessionId, cwd)
      );
      if (!canResume && (isFollowUp || !record.cliSessionId)) {
        const freshId = crypto.randomUUID();
        record.cliSessionId = freshId;
        record.session.rawId = freshId;
        record.resumeExisting = false;
      }
      args = buildClaudeTurnArgs({
        prompt,
        cwd,
        extraDirs,
        name,
        cliSessionId: record.cliSessionId || record.session.rawId,
        isFollowUp: canResume,
        model: record.requestedModel,
        effort: record.requestedEffort,
        allowEdits,
        autoMode: record.autoMode,
        outputFormat: 'stream-json',
      });
    } else if (provider === 'codex') {
      bin = getCodexCliBin();
      args = buildCodexTurnArgs({
        prompt,
        cwd,
        imagePaths: attachedImages,
        cliSessionId: record.cliSessionId,
        isFollowUp,
        model: record.requestedModel,
        effort: record.requestedEffort,
        allowEdits,
        autoMode: record.autoMode,
      });
    } else {
      bin = getAgyBin();
      if (
        isFollowUp &&
        record.cliSessionId &&
        record.cliSessionId === process.env.ANTIGRAVITY_CONVERSATION_ID
      ) {
        record.session.status = 'error';
        const msg =
          'Cannot recursively invoke the active hosting ANTIGRAVITY_CONVERSATION_ID from a managed turn.';
        this.pushActivity(record, {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          kind: 'system',
          label: 'Blocked',
          text: msg,
        });
        this.settleWaiters(record, {
          ok: false,
          agentId: record.session.id,
          status: 'error',
          detail: msg,
        });
        this.onChange?.();
        return;
      }
      args = buildAgyTurnArgs({
        prompt,
        cwd,
        extraDirs,
        cliSessionId: record.cliSessionId,
        isFollowUp,
        model: record.requestedModel,
        effort: record.requestedEffort,
        allowEdits,
        autoMode: record.autoMode,
        outputFormat: 'json',
      });
    }

    if (!bin) {
      record.session.status = 'error';
      this.pushActivity(record, {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        kind: 'system',
        label: 'Error',
        text: `CLI binary for ${provider} is not installed.`,
      });
      this.settleWaiters(record, {
        ok: false,
        agentId: record.session.id,
        status: 'error',
        detail: `CLI binary for ${provider} is not installed.`,
      });
      this.onChange?.();
      return;
    }

    try {
      const spec = buildSpawnSpec(bin, args);
      const child = spawn(spec.command, spec.args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
        shell: spec.shell,
        windowsHide: spec.windowsHide,
      });
      record.proc = child;
      record.session.pid = child.pid;
      record.session.streamingText = '';
      record.session.currentAction = undefined;
      let stdoutBuf = '';
      let stderrBuf = '';
      let codexStreamBuf = '';
      let claudeLineBuf = '';
      let claudeStreamBuf = '';
      let claudeLastAssistantText = '';
      let claudeResultText = '';
      let claudePlainFallback = '';
      const seenClaudeToolIds = new Set<string>();
      let lastStreamEmitMs = 0;
      let settled = false;
      let timedOut = false;
      const turnTimer = setTimeout(() => {
        timedOut = true;
        this.killProc(record);
      }, TURN_TIMEOUT_MS);
      turnTimer.unref();

      const emitStreamUpdate = (preview: string, force = false) => {
        const clean = preview.replace(/\r\n/g, '\n').trim();
        if (!clean) return;
        record.session.streamingText = clampMarkdown(clean, 12_000);
        record.session.lastMessage = truncate(clean, 220);
        const nowMs = Date.now();
        if (force || nowMs - lastStreamEmitMs >= 180) {
          lastStreamEmitMs = nowMs;
          record.session.updatedAt = new Date().toISOString();
          this.onChange?.();
        }
      };

      const processClaudeNdjsonLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const events = parseClaudeStreamLine(trimmed);
        if (events.length === 0) {
          if (!trimmed.startsWith('{')) {
            claudePlainFallback = appendCapped(claudePlainFallback, `${line}\n`);
          }
          return;
        }
        for (const ev of events) {
          if (ev.kind === 'init') {
            if (ev.sessionId) {
              record.cliSessionId = ev.sessionId;
              record.session.rawId = ev.sessionId;
              record.session.messagingNote = `Resumes claude session ${ev.sessionId.slice(0, 8)}`;
            }
            const cleanModel = sanitizeCliModelArg(ev.model);
            if (cleanModel) {
              record.session.model = cleanModel;
            }
          } else if (ev.kind === 'text_delta') {
            claudeStreamBuf = appendCapped(claudeStreamBuf, ev.text);
            emitStreamUpdate(claudeStreamBuf);
          } else if (ev.kind === 'tool_use') {
            if (ev.id && seenClaudeToolIds.has(ev.id)) continue;
            if (ev.id) seenClaudeToolIds.add(ev.id);
            const classified = classifyToolAction(ev.name, ev.input);
            const summary = classified.target || classified.summary || ev.name;
            const toolInput =
              classified.fullInput ||
              (ev.input ? truncate(JSON.stringify(ev.input, null, 2), 2000) : undefined);
            record.session.toolCallCount = (record.session.toolCallCount || 0) + 1;
            record.session.currentAction = truncate(`${classified.verb} ${summary}`, 120);
            this.pushActivity(record, {
              id: ev.id || crypto.randomUUID(),
              timestamp: new Date().toISOString(),
              kind: 'tool',
              label: classified.verb,
              text: summary,
              toolCallId: ev.id || undefined,
              toolInput,
              toolStatus: 'running',
              fileExt: classified.fileExt,
            });
            this.onChange?.();
          } else if (ev.kind === 'tool_result') {
            let changed = false;
            for (let i = record.session.recentActivity.length - 1; i >= 0; i -= 1) {
              const entry = record.session.recentActivity[i];
              if (
                entry.kind === 'tool' &&
                (entry.toolCallId === ev.toolUseId || entry.id === ev.toolUseId)
              ) {
                entry.toolStatus = ev.isError ? 'error' : 'done';
                if (ev.output) entry.toolOutput = ev.output;
                changed = true;
                break;
              }
            }
            if (changed) this.onChange?.();
          } else if (ev.kind === 'assistant_text') {
            claudeLastAssistantText = ev.text;
            if (!claudeStreamBuf) {
              emitStreamUpdate(ev.text);
            }
            const cleanModel = sanitizeCliModelArg(ev.model);
            if (cleanModel) {
              record.session.model = cleanModel;
            }
          } else if (ev.kind === 'result') {
            if (ev.text) {
              claudeResultText = ev.text;
            }
            if (ev.sessionId) {
              record.cliSessionId = ev.sessionId;
              record.session.rawId = ev.sessionId;
              record.session.messagingNote = `Resumes claude session ${ev.sessionId.slice(0, 8)}`;
            }
          }
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stdoutBuf = appendCapped(stdoutBuf, text);
        if (provider === 'codex') {
          const lines = stdoutBuf.split('\n');
          stdoutBuf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line) as Record<string, unknown>;
              if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
                record.cliSessionId = ev.thread_id;
              }
              if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
                codexStreamBuf += ev.delta;
                emitStreamUpdate(codexStreamBuf);
              }
              const item = ev.item as Record<string, unknown> | undefined;
              if (
                (ev.type === 'item.updated' || ev.type === 'item.started') &&
                item?.type === 'agent_message' &&
                typeof item.text === 'string' &&
                item.text.trim()
              ) {
                codexStreamBuf = item.text;
                emitStreamUpdate(codexStreamBuf);
              } else if (
                ev.type === 'item.started' &&
                item?.type === 'command_execution' &&
                typeof item.command === 'string'
              ) {
                emitStreamUpdate(
                  codexStreamBuf
                    ? `${codexStreamBuf}\n\n_Running: \`${truncate(item.command, 100)}\`_`
                    : `_Running: \`${truncate(item.command, 100)}\`_`
                );
              } else if (
                ev.type === 'item.completed' &&
                item?.type === 'agent_message' &&
                typeof item.text === 'string'
              ) {
                codexStreamBuf = '';
                record.session.streamingText = undefined;
                record.session.lastMessage = truncate(item.text, 220);
                this.pushActivity(record, {
                  id: crypto.randomUUID(),
                  timestamp: new Date().toISOString(),
                  kind: 'assistant',
                  label: 'Codex',
                  text: clampMarkdown(item.text),
                });
                this.onChange?.();
              }
            } catch {
              // ignore non-json lines
            }
          }
        } else if (provider === 'claude') {
          claudeLineBuf = appendCapped(claudeLineBuf, text);
          const lines = claudeLineBuf.split(/\r?\n/);
          claudeLineBuf = lines.pop() || '';
          for (const line of lines) {
            processClaudeNdjsonLine(line);
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf = appendCapped(stderrBuf, chunk.toString('utf8'));
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(turnTimer);
        record.session.status = 'error';
        record.session.streamingText = undefined;
        if (record.proc === child) record.proc = null;
        this.settleWaiters(record, {
          ok: false,
          agentId: record.session.id,
          status: 'error',
          detail: truncate(err.message, 240),
        });
        this.pushActivity(record, {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          kind: 'system',
          label: 'Spawn Error',
          text: truncate(err.message, 240),
        });
        this.onChange?.();
      });

      child.on('close', (code) => {
        clearTimeout(turnTimer);
        if (settled) return;
        settled = true;
        // A newer turn may already own record.proc; only clear our own handle.
        if (record.proc === child) record.proc = null;
        if (this.stoppedProcs.has(child) && !timedOut) {
          // Operator stop/remove/shutdown: stopAgent already set the state and settled waiters.
          return;
        }
        record.session.streamingText = undefined;
        record.session.currentAction = undefined;
        let finalOut = stdoutBuf.trim();
        let agyStatus: string | undefined;
        if (provider === 'claude') {
          if (claudeLineBuf.trim()) {
            processClaudeNdjsonLine(claudeLineBuf);
            claudeLineBuf = '';
          }
          for (const entry of record.session.recentActivity) {
            if (entry.kind === 'tool' && entry.toolStatus === 'running') {
              entry.toolStatus = code === 0 ? 'done' : 'error';
            }
          }
          finalOut = (
            claudeResultText ||
            claudeLastAssistantText ||
            claudeStreamBuf ||
            claudePlainFallback
          ).trim();
        } else if (provider === 'gemini') {
          const agyEnv = parseAgyJsonEnvelope(stdoutBuf);
          agyStatus = agyEnv.status;
          if (agyEnv.conversationId) {
            record.cliSessionId = agyEnv.conversationId;
            record.session.rawId = agyEnv.conversationId;
            record.session.messagingNote = `Resumes gemini session ${agyEnv.conversationId.slice(0, 8)}`;
          }
          finalOut = agyEnv.parsed ? agyEnv.response || '' : stdoutBuf.trim();
        }
        if (finalOut && provider !== 'codex') {
          record.session.lastMessage = truncate(finalOut, 220);
          this.pushActivity(record, {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            kind: 'assistant',
            label: provider === 'claude' ? 'Claude' : 'Gemini / Antigravity',
            text: clampMarkdown(finalOut),
          });
        } else if (code === 0 && !finalOut && provider !== 'codex') {
          const emptyNote =
            stderrBuf.trim() ||
            (agyStatus
              ? `CLI exited cleanly without stdout (status: ${agyStatus}).`
              : 'CLI exited cleanly without stdout (tool confirmation may have been canceled in print mode). Enable Auto mode (--mode auto) to permit safe repository inspection commands.');
          record.session.lastMessage = truncate(emptyNote, 220);
          this.pushActivity(record, {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            kind: 'system',
            label: 'No Reply',
            text: emptyNote,
          });
        }
        if (code === 0) {
          record.session.status = 'idle';
          const replyText = finalOut || record.session.lastMessage || '';
          const waiters = record.turnWaiters.splice(0);
          for (const w of waiters) {
            w({
              ok: true,
              agentId: record.session.id,
              status: replyText ? 'replied' : 'sent',
              reply: replyText || undefined,
              detail: 'Managed turn completed',
            });
          }
          try {
            this.onTurnComplete?.(record.session.id, replyText, true);
          } catch (err) {
            console.error('[managed] onTurnComplete handler failed:', err);
          }
        } else {
          record.session.status = 'error';
          const cleanErr = stripAnsi(stderrBuf).trim();
          if (provider === 'claude' && /No conversation found with session ID/i.test(cleanErr)) {
            const freshId = crypto.randomUUID();
            record.resumeExisting = false;
            record.turnCount = 0;
            record.cliSessionId = freshId;
            record.session.rawId = freshId;
            record.session.messagingNote = 'Managed standby session';
          }
          const errDetail = timedOut
            ? `Turn exceeded ${Math.round(TURN_TIMEOUT_MS / 60_000)} minutes and was stopped.`
            : truncate(cleanErr || `Process exited with code ${code}`, 600);
          this.pushActivity(record, {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            kind: 'system',
            label: `Exit ${code}`,
            text: errDetail,
          });
          const waiters = record.turnWaiters.splice(0);
          for (const w of waiters) {
            w({
              ok: false,
              agentId: record.session.id,
              status: 'error',
              detail: errDetail,
            });
          }
          try {
            this.onTurnComplete?.(record.session.id, '', false, errDetail);
          } catch (err) {
            console.error('[managed] onTurnComplete error handler failed:', err);
          }
        }
        this.onChange?.();
      });
    } catch (err) {
      record.session.status = 'error';
      this.pushActivity(record, {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        kind: 'system',
        label: 'Error',
        text: err instanceof Error ? truncate(err.message, 240) : 'Failed to start agent process',
      });
      this.settleWaiters(record, {
        ok: false,
        agentId: record.session.id,
        status: 'error',
        detail: err instanceof Error ? truncate(err.message, 240) : 'Failed to start agent process',
      });
      this.onChange?.();
    }
  }
}
