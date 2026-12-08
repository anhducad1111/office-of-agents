import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ActivityEntry, AgentSession, AgentSource, AgentStatus } from '../../shared/types.js';
import {
  execFileCrossPlatform,
  normalizeWorkspacePath,
  readFileTail,
  repoNameFromPath,
  resolveExecutableOnPath,
  safeIso,
  truncate,
} from './helpers.js';
import { formatToolArgSummary } from './traceInspector.js';

interface RawClaudeAgent {
  pid?: number;
  cwd?: string;
  kind?: string;
  startedAt?: number;
  sessionId: string;
  name?: string;
  status?: string;
  waitingFor?: string;
}

interface ClaudeSessionMeta {
  sessionId?: string;
  entrypoint?: string;
  messagingSocketPath?: string;
  name?: string;
  cwd?: string;
}

interface ClaudeSubagentMetaFile {
  agentType?: string;
  isBuiltIn?: boolean;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
  model?: string;
  pickedEffortModel?: string;
  finished?: boolean;
}

export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

const INTERNAL_OBSERVER_RE = /[\\/](?:\.claude-mem|observer-sessions)(?:[\\/]|$)/i;

export function getClaudeBin(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return (
    resolveExecutableOnPath('claude', [
      process.env.CLAUDE_BIN || '',
      '~/.local/bin/claude.exe',
      '~/.local/bin/claude',
      path.join(appData, 'npm', 'claude.cmd'),
      '/usr/local/bin/claude',
      '/opt/homebrew/bin/claude',
    ]) || 'claude'
  );
}

function mapClaudeSource(entrypoint?: string): { source: AgentSource; label: string } {
  const ep = (entrypoint || '').toLowerCase();
  if (ep.includes('vscode') || ep.includes('cursor') || ep.includes('ide')) {
    return { source: 'vscode', label: 'VS Code Extension' };
  }
  if (ep.includes('desktop') || ep.includes('app')) {
    return { source: 'claude-app', label: 'Claude Desktop' };
  }
  if (ep.includes('sdk')) {
    return { source: 'sdk', label: 'Claude SDK' };
  }
  return { source: 'terminal', label: 'Terminal CLI' };
}

function mapClaudeStatus(status?: string): AgentStatus {
  const s = (status || '').toLowerCase();
  if (s === 'busy' || s === 'running' || s === 'working') return 'working';
  if (s === 'waiting' || s === 'input_needed') return 'waiting';
  if (s === 'error' || s === 'failed') return 'error';
  return 'idle';
}

function readInboundPolicy(cwd: string): string {
  const candidates = [
    path.join(CLAUDE_HOME, 'settings.json'),
    cwd ? path.join(cwd, '.claude', 'settings.json') : '',
    cwd ? path.join(cwd, '.claude', 'settings.local.json') : '',
  ].filter(Boolean);

  const order: Record<string, number> = { accept: 0, hold: 1, refuse: 2 };
  let effective: string | null = null;

  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      const val = parsed?.crossSessionInbound;
      if (typeof val === 'string' && val in order) {
        if (!effective || order[val] > order[effective]) {
          effective = val;
        }
      }
    } catch {
      // ignore missing/unreadable
    }
  }
  return effective || 'unset';
}

export function findClaudeTranscript(sessionId: string): {
  transcriptFile: string;
  projectDir: string;
} | null {
  const projectsDir = path.join(CLAUDE_HOME, 'projects');
  try {
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const projectDir = path.join(projectsDir, entry.name);
      const candidate = path.join(projectDir, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        return { transcriptFile: candidate, projectDir };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function extractTextFromClaudeContent(content: unknown): {
  text: string;
  tools: string[];
  agentCalls: Array<{ toolUseId: string; subagentType: string; description: string }>;
  toolResultIds: string[];
} {
  if (typeof content === 'string') {
    return { text: content, tools: [], agentCalls: [], toolResultIds: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', tools: [], agentCalls: [], toolResultIds: [] };
  }
  const texts: string[] = [];
  const tools: string[] = [];
  const agentCalls: Array<{ toolUseId: string; subagentType: string; description: string }> = [];
  const toolResultIds: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text);
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      const input = b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {};
      const hint =
        typeof input.file_path === 'string'
          ? path.basename(input.file_path)
          : typeof input.command === 'string'
            ? truncate(input.command, 48)
            : typeof input.pattern === 'string'
              ? input.pattern
              : typeof input.description === 'string'
                ? truncate(input.description, 48)
                : '';
      tools.push(hint ? `${b.name}(${hint})` : b.name);
      if ((b.name === 'Agent' || b.name === 'Task') && typeof b.id === 'string') {
        agentCalls.push({
          toolUseId: b.id,
          subagentType:
            typeof input.subagent_type === 'string'
              ? input.subagent_type
              : typeof input.name === 'string'
                ? input.name
                : 'subagent',
          description:
            typeof input.description === 'string'
              ? input.description
              : typeof input.prompt === 'string'
                ? truncate(input.prompt, 80)
                : 'Delegated subagent task',
        });
      }
    } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      toolResultIds.push(b.tool_use_id);
    }
  }
  return { text: texts.join(' '), tools, agentCalls, toolResultIds };
}

interface ParsedTranscriptResult {
  currentTask: string;
  lastMessage: string;
  currentAction?: string;
  model?: string;
  gitBranch?: string;
  startedAt?: string;
  updatedAt?: string;
  toolCallCount: number;
  totalTokens: number;
  activity: ActivityEntry[];
  inlinePendingSubagents: Array<{ toolUseId: string; subagentType: string; description: string; timestamp: string }>;
}

function parseClaudeJsonlTail(filePath: string, maxBytes = 160 * 1024): ParsedTranscriptResult {
  let updatedAt: string | undefined;
  try {
    updatedAt = fs.statSync(filePath).mtime.toISOString();
  } catch {
    // ignore
  }

  const tail = readFileTail(filePath, maxBytes);
  if (!tail) {
    return {
      currentTask: '',
      lastMessage: '',
      updatedAt,
      toolCallCount: 0,
      totalTokens: 0,
      activity: [],
      inlinePendingSubagents: [],
    };
  }

  let currentTask = '';
  let lastMessage = '';
  let currentAction: string | undefined;
  let model: string | undefined;
  let gitBranch: string | undefined;
  let startedAt: string | undefined;
  let toolCallCount = 0;
  let totalTokens = 0;
  const activity: ActivityEntry[] = [];
  const pendingCalls = new Map<
    string,
    { toolUseId: string; subagentType: string; description: string; timestamp: string }
  >();
  const finishedToolIds = new Set<string>();

  for (const line of tail.split('\n')) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }

    const type = event.type;
    const ts = safeIso(typeof event.timestamp === 'string' ? event.timestamp : updatedAt);
    if (!startedAt && typeof event.timestamp === 'string') startedAt = ts;
    const uuid = typeof event.uuid === 'string' ? event.uuid : `${ts}-${activity.length}`;
    if (typeof event.gitBranch === 'string' && event.gitBranch.trim()) {
      gitBranch = event.gitBranch.trim();
    }

    if (type === 'user' && !event.isMeta && !event.isSidechain) {
      const msg = event.message as Record<string, unknown> | undefined;
      const { text, toolResultIds } = extractTextFromClaudeContent(msg?.content);
      for (const tid of toolResultIds) {
        finishedToolIds.add(tid);
        pendingCalls.delete(tid);
      }
      const trimmed = text.trim();
      if (
        trimmed &&
        !trimmed.startsWith('<command-') &&
        !trimmed.startsWith('<task-notification>') &&
        !trimmed.startsWith('<system-reminder>')
      ) {
        currentTask = truncate(trimmed, 180);
        activity.push({
          id: uuid,
          timestamp: ts,
          kind: 'user',
          label: 'Prompt',
          text: truncate(trimmed, 280),
        });
      }
    } else if (type === 'assistant' && !event.isSidechain) {
      const msg = event.message as Record<string, unknown> | undefined;
      if (typeof msg?.model === 'string') {
        model = msg.model;
      }
      const usage = (msg?.usage && typeof msg.usage === 'object' ? msg.usage : null) as
        | Record<string, unknown>
        | null;
      if (usage) {
        totalTokens +=
          (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0) +
          (typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0) +
          (typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0) +
          (typeof usage.output_tokens === 'number' ? usage.output_tokens : 0);
      }
      const { text, tools, agentCalls } = extractTextFromClaudeContent(msg?.content);
      if (Array.isArray(msg?.content)) {
        for (const blk of msg.content) {
          if (blk && typeof blk === 'object' && (blk as Record<string, unknown>).type === 'tool_use') {
            const b = blk as Record<string, unknown>;
            const tName = typeof b.name === 'string' ? b.name : 'Tool';
            const argSum = formatToolArgSummary(tName, b.input);
            currentAction = truncate(argSum ? `${tName}: ${argSum}` : tName, 120);
          }
        }
      }
      for (const ac of agentCalls) {
        if (!finishedToolIds.has(ac.toolUseId)) {
          pendingCalls.set(ac.toolUseId, { ...ac, timestamp: ts });
        }
      }
      if (tools.length > 0) {
        toolCallCount += tools.length;
        const toolStr = tools.join(', ');
        lastMessage = `Tool: ${toolStr}`;
        activity.push({
          id: `${uuid}-tool`,
          timestamp: ts,
          kind: 'tool',
          label: 'Tool Call',
          text: truncate(toolStr, 240),
        });
      }
      if (text.trim()) {
        lastMessage = truncate(text, 220);
        activity.push({
          id: `${uuid}-text`,
          timestamp: ts,
          kind: 'assistant',
          label: 'Claude',
          text: truncate(text, 300),
        });
      }
    }
  }

  return {
    currentTask,
    lastMessage,
    currentAction,
    model,
    gitBranch,
    startedAt,
    updatedAt,
    toolCallCount,
    totalTokens,
    activity: activity.slice(-16),
    inlinePendingSubagents: Array.from(pendingCalls.values()),
  };
}

function parseClaudeSubagentTail(filePath: string): {
  currentTask: string;
  lastMessage: string;
  currentAction?: string;
  model?: string;
  gitBranch?: string;
  slug?: string;
  startedAt?: string;
  updatedAt?: string;
  toolCallCount: number;
  totalTokens: number;
  activity: ActivityEntry[];
  looksFinished: boolean;
} {
  let updatedAt: string | undefined;
  try {
    updatedAt = fs.statSync(filePath).mtime.toISOString();
  } catch {
    // ignore
  }
  const tail = readFileTail(filePath, 96 * 1024);
  if (!tail) {
    return {
      currentTask: '',
      lastMessage: '',
      updatedAt,
      toolCallCount: 0,
      totalTokens: 0,
      activity: [],
      looksFinished: false,
    };
  }

  let currentTask = '';
  let lastMessage = '';
  let currentAction: string | undefined;
  let model: string | undefined;
  let gitBranch: string | undefined;
  let slug: string | undefined;
  let startedAt: string | undefined;
  let lastStopReason: string | undefined;
  let lastHasToolUse = false;
  let toolCallCount = 0;
  let totalTokens = 0;
  const activity: ActivityEntry[] = [];

  for (const line of tail.split('\n')) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = safeIso(typeof event.timestamp === 'string' ? event.timestamp : updatedAt);
    if (!startedAt && typeof event.timestamp === 'string') startedAt = ts;
    const uuid = typeof event.uuid === 'string' ? event.uuid : `${ts}-${activity.length}`;
    if (typeof event.gitBranch === 'string' && event.gitBranch.trim()) {
      gitBranch = event.gitBranch.trim();
    }
    if (typeof event.slug === 'string' && event.slug.trim()) {
      slug = event.slug.trim();
    }

    if (event.type === 'user') {
      const msg = event.message as Record<string, unknown> | undefined;
      const { text } = extractTextFromClaudeContent(msg?.content);
      const trimmed = text.trim();
      if (trimmed && !trimmed.startsWith('<system-reminder>')) {
        if (!currentTask) currentTask = truncate(trimmed, 180);
        activity.push({
          id: uuid,
          timestamp: ts,
          kind: 'user',
          label: 'Subagent Task',
          text: truncate(trimmed, 260),
        });
      }
      lastHasToolUse = false;
    } else if (event.type === 'assistant') {
      const msg = event.message as Record<string, unknown> | undefined;
      if (typeof msg?.model === 'string') model = msg.model;
      if (typeof msg?.stop_reason === 'string') lastStopReason = msg.stop_reason;
      const usage = (msg?.usage && typeof msg.usage === 'object' ? msg.usage : null) as
        | Record<string, unknown>
        | null;
      if (usage) {
        totalTokens +=
          (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0) +
          (typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0) +
          (typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0) +
          (typeof usage.output_tokens === 'number' ? usage.output_tokens : 0);
      }
      const { text, tools } = extractTextFromClaudeContent(msg?.content);
      if (Array.isArray(msg?.content)) {
        for (const blk of msg.content) {
          if (blk && typeof blk === 'object' && (blk as Record<string, unknown>).type === 'tool_use') {
            const b = blk as Record<string, unknown>;
            const tName = typeof b.name === 'string' ? b.name : 'Tool';
            const argSum = formatToolArgSummary(tName, b.input);
            currentAction = truncate(argSum ? `${tName}: ${argSum}` : tName, 120);
          }
        }
      }
      lastHasToolUse = tools.length > 0;
      if (tools.length > 0) {
        toolCallCount += tools.length;
        const toolStr = tools.join(', ');
        lastMessage = `Tool: ${toolStr}`;
        activity.push({
          id: `${uuid}-tool`,
          timestamp: ts,
          kind: 'tool',
          label: 'Tool Call',
          text: truncate(toolStr, 220),
        });
      }
      if (text.trim()) {
        lastMessage = truncate(text, 220);
        activity.push({
          id: `${uuid}-text`,
          timestamp: ts,
          kind: 'assistant',
          label: 'Claude Subagent',
          text: truncate(text, 280),
        });
      }
    }
  }

  return {
    currentTask,
    lastMessage,
    currentAction,
    model,
    gitBranch,
    slug,
    startedAt,
    updatedAt,
    toolCallCount,
    totalTokens,
    activity: activity.slice(-12),
    looksFinished: lastStopReason === 'end_turn' && !lastHasToolUse,
  };
}

function discoverClaudeSubagentsForSession(
  parentSession: AgentSession,
  projectDir: string | null,
  parentAlive: boolean,
  inlinePending: ParsedTranscriptResult['inlinePendingSubagents']
): AgentSession[] {
  const result: AgentSession[] = [];
  const seenToolUseIds = new Set<string>();
  const now = Date.now();
  const maxRecentMs = 4 * 60 * 60 * 1000;

  if (projectDir) {
    const subagentsDir = path.join(projectDir, parentSession.rawId, 'subagents');
    if (fs.existsSync(subagentsDir)) {
      try {
        const files = fs.readdirSync(subagentsDir);
        const agentIds = new Set<string>();
        for (const f of files) {
          const m = /^agent-(.+)\.(?:meta\.json|jsonl)$/i.exec(f);
          if (m && m[1]) agentIds.add(m[1]);
        }

        for (const agentId of agentIds) {
          const metaPath = path.join(subagentsDir, `agent-${agentId}.meta.json`);
          const jsonlPath = path.join(subagentsDir, `agent-${agentId}.jsonl`);
          let meta: ClaudeSubagentMetaFile = {};
          if (fs.existsSync(metaPath)) {
            try {
              meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ClaudeSubagentMetaFile;
            } catch {
              // ignore corrupt meta
            }
          }
          if (meta.toolUseId) seenToolUseIds.add(meta.toolUseId);

          let mtimeMs = 0;
          try {
            const statPath = fs.existsSync(jsonlPath) ? jsonlPath : metaPath;
            mtimeMs = fs.statSync(statPath).mtimeMs;
          } catch {
            continue;
          }

          const parsed = fs.existsSync(jsonlPath)
            ? parseClaudeSubagentTail(jsonlPath)
            : {
                currentTask: '',
                lastMessage: '',
                updatedAt: new Date(mtimeMs).toISOString(),
                toolCallCount: 0,
                totalTokens: 0,
                activity: [],
                looksFinished: Boolean(meta.finished),
              };

          const isWorking =
            meta.finished === false && parentAlive && now - mtimeMs < 5 * 60 * 1000
              ? true
              : meta.finished === undefined && !parsed.looksFinished && parentAlive && now - mtimeMs < 90_000;
          if (!isWorking && now - mtimeMs > maxRecentMs) continue;

          const subType = (meta.agentType || 'subagent').trim();
          const nestingDepth = typeof meta.spawnDepth === 'number' && meta.spawnDepth > 0 ? meta.spawnDepth : 1;
          const displayName =
            (meta.description || '').trim() ||
            (parsed.slug || '').trim() ||
            `${subType}-${agentId.slice(0, 6)}`;

          result.push({
            id: `claude:${parentSession.rawId}:subagent:${agentId}`,
            rawId: `${parentSession.rawId}:${agentId}`,
            provider: 'claude',
            name: truncate(displayName, 44),
            role: `Subagent (${subType})`,
            status: isWorking ? 'working' : 'idle',
            source: parentSession.source,
            sourceLabel: parentSession.sourceLabel,
            cwd: parentSession.cwd,
            repoName: parentSession.repoName,
            model: meta.pickedEffortModel || meta.model || parsed.model || parentSession.model,
            startedAt: parsed.startedAt || parsed.updatedAt,
            updatedAt: parsed.updatedAt || new Date(mtimeMs).toISOString(),
            durationMs:
              parsed.startedAt && parsed.updatedAt
                ? Math.max(0, Date.parse(parsed.updatedAt) - Date.parse(parsed.startedAt))
                : undefined,
            currentTask:
              parsed.currentTask ||
              truncate(meta.description || `Subagent task under ${parentSession.name}`, 180),
            currentAction: parsed.currentAction,
            toolCallCount: parsed.toolCallCount > 0 ? parsed.toolCallCount : undefined,
            totalTokens: parsed.totalTokens > 0 ? parsed.totalTokens : undefined,
            lastMessage: parsed.lastMessage || undefined,
            canReceiveMessages: false,
            messagingNote: `Claude subagent of ${parentSession.rawId.slice(0, 8)} (read-only)`,
            isLiveProcess: isWorking,
            isManaged: false,
            inMeeting: false,
            zone: isWorking ? 'desk' : 'rest',
            inactiveHours: 0,
            recentActivity: parsed.activity,
            isSubagent: true,
            parentRawId: parentSession.rawId,
            parentAgentId: parentSession.id,
            nestingDepth,
            subagentType: subType,
            gitBranch: parsed.gitBranch || parentSession.gitBranch,
            quotaMode: 'local-read-only',
            hierarchy: {
              tier: 3,
              parentAgentId: parentSession.id,
              parentRawId: parentSession.rawId,
              rootAgentId: parentSession.id,
              nestingDepth,
              subagentType: subType,
              resumable: false,
              resumeKind: 'none',
            },
          });
        }
      } catch {
        // ignore subagent dir read failure
      }
    }
  }

  for (const call of inlinePending) {
    if (seenToolUseIds.has(call.toolUseId) || !parentAlive) continue;
    result.push({
      id: `claude:${parentSession.rawId}:subagent:${call.toolUseId}`,
      rawId: `${parentSession.rawId}:${call.toolUseId}`,
      provider: 'claude',
      name: truncate(call.description || call.subagentType, 44),
      role: `Subagent (${call.subagentType})`,
      status: 'working',
      source: parentSession.source,
      sourceLabel: parentSession.sourceLabel,
      cwd: parentSession.cwd,
      repoName: parentSession.repoName,
      model: parentSession.model,
      startedAt: call.timestamp,
      updatedAt: call.timestamp,
      currentTask: truncate(call.description, 180),
      canReceiveMessages: false,
      messagingNote: `Active inline Claude ${call.subagentType} call`,
      isLiveProcess: true,
      isManaged: false,
      inMeeting: false,
      zone: 'desk',
      inactiveHours: 0,
      recentActivity: [],
      isSubagent: true,
      parentRawId: parentSession.rawId,
      parentAgentId: parentSession.id,
      nestingDepth: 1,
      subagentType: call.subagentType,
      gitBranch: parentSession.gitBranch,
      quotaMode: 'local-read-only',
      hierarchy: {
        tier: 3,
        parentAgentId: parentSession.id,
        parentRawId: parentSession.rawId,
        rootAgentId: parentSession.id,
        nestingDepth: 1,
        subagentType: call.subagentType,
        resumable: false,
        resumeKind: 'none',
      },
    });
  }

  return result;
}

export async function discoverClaudeSessions(): Promise<{
  sessions: AgentSession[];
  ok: boolean;
  detail: string;
}> {
  const claudeBin = getClaudeBin();
  try {
    const { stdout } = await execFileCrossPlatform(claudeBin, ['agents', '--json'], {
      timeout: 5000,
      env: { ...process.env, CLAUDE_CONFIG_DIR: CLAUDE_HOME },
    });
    const rows = JSON.parse(stdout) as RawClaudeAgent[];
    if (!Array.isArray(rows)) {
      return { sessions: [], ok: false, detail: 'Unexpected claude agents JSON format' };
    }

    const sessions: AgentSession[] = [];
    for (const row of rows) {
      if (!row || !row.sessionId) continue;
      let meta: ClaudeSessionMeta = {};
      if (typeof row.pid === 'number' && row.pid > 0) {
        const metaPath = path.join(CLAUDE_HOME, 'sessions', `${row.pid}.json`);
        try {
          const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ClaudeSessionMeta;
          if (parsed.sessionId === row.sessionId) {
            meta = parsed;
          }
        } catch {
          // ignore
        }
      }

      const cwd = normalizeWorkspacePath(row.cwd || meta.cwd || '');
      const entrypoint = (meta.entrypoint || '').toLowerCase();
      if (entrypoint.includes('sdk') || INTERNAL_OBSERVER_RE.test(cwd)) {
        continue;
      }

      const { source, label } = mapClaudeSource(meta.entrypoint);
      const foundTranscript = findClaudeTranscript(row.sessionId);
      const transcript = foundTranscript
        ? parseClaudeJsonlTail(foundTranscript.transcriptFile)
        : {
            currentTask: '',
            lastMessage: '',
            toolCallCount: 0,
            totalTokens: 0,
            activity: [],
            inlinePendingSubagents: [],
          };
      const inboundPolicy = readInboundPolicy(cwd);
      const hasSocket = Boolean(meta.messagingSocketPath);
      const mappedStatus = mapClaudeStatus(row.status);
      const parentId = `claude:${row.sessionId}`;

      const parentSession: AgentSession = {
        id: parentId,
        rawId: row.sessionId,
        provider: 'claude',
        name: row.name || meta.name || `claude-${row.sessionId.slice(0, 6)}`,
        role: 'Software Engineer',
        status: mappedStatus,
        waitingFor: row.waitingFor,
        source,
        sourceLabel: label,
        cwd,
        repoName: repoNameFromPath(cwd),
        model: transcript.model || 'Claude Code',
        pid: row.pid,
        startedAt: row.startedAt ? safeIso(row.startedAt) : undefined,
        updatedAt:
          transcript.updatedAt ||
          (row.startedAt ? safeIso(row.startedAt) : new Date().toISOString()),
        currentTask:
          transcript.currentTask ||
          (row.waitingFor ? `Waiting: ${row.waitingFor}` : `Active in ${repoNameFromPath(cwd)}`),
        currentAction: transcript.currentAction,
        toolCallCount: transcript.toolCallCount > 0 ? transcript.toolCallCount : undefined,
        totalTokens: transcript.totalTokens > 0 ? transcript.totalTokens : undefined,
        durationMs:
          row.startedAt && transcript.updatedAt
            ? Math.max(0, Date.parse(transcript.updatedAt) - Date.parse(safeIso(row.startedAt)))
            : undefined,
        lastMessage: transcript.lastMessage || undefined,
        canReceiveMessages: hasSocket && inboundPolicy !== 'refuse',
        inboundPolicy,
        messagingNote: !hasSocket
          ? 'No inbox socket registered'
          : inboundPolicy === 'refuse'
            ? 'Blocked by crossSessionInbound: refuse'
            : inboundPolicy === 'hold' || inboundPolicy === 'unset'
              ? `Native socket ready (policy: ${inboundPolicy})`
              : 'Native inbox socket ready',
        isLiveProcess: true,
        isManaged: false,
        inMeeting: false,
        zone: 'desk',
        inactiveHours: 0,
        recentActivity: transcript.activity,
        isSubagent: false,
        nestingDepth: 0,
        gitBranch: transcript.gitBranch,
        quotaMode: 'local-read-only',
        hierarchy: {
          tier: 2,
          rootAgentId: parentId,
          nestingDepth: 0,
          resumable: true,
          resumeKind: 'claude-resume',
        },
      };

      const subagents = discoverClaudeSubagentsForSession(
        parentSession,
        foundTranscript?.projectDir ?? null,
        mappedStatus === 'working' || mappedStatus === 'waiting',
        transcript.inlinePendingSubagents
      );
      if (subagents.length > 0 && parentSession.hierarchy) {
        parentSession.hierarchy.subagentIds = subagents.map((s) => s.id);
        parentSession.hierarchy.subagentCount = subagents.length;
      }

      sessions.push(parentSession, ...subagents);
    }

    return {
      sessions,
      ok: true,
      detail: `${sessions.length} live Claude session${sessions.length === 1 ? '' : 's'}`,
    };
  } catch (err) {
    return {
      sessions: [],
      ok: false,
      detail: err instanceof Error ? truncate(err.message, 120) : 'Claude CLI unavailable',
    };
  }
}
