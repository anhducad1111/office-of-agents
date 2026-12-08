import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ActivityEntry, AgentSession, AgentSource, AgentStatus } from '../../shared/types.js';
import {
  execFileAsync,
  normalizeFileUri,
  normalizeWorkspacePath,
  readFileTail,
  repoNameFromPath,
  resolveExecutableOnPath,
  safeIso,
  truncate,
  truncateMarkdown,
} from './helpers.js';
import {
  classifyToolAction,
  formatSystemMessageEntry,
  unquoteArg,
} from './traceInspector.js';

export const AGY_DATA_DIR =
  process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');

const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);

export function getAgyBin(): string | null {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return resolveExecutableOnPath('agy', [
    process.env.AGY_BIN || '',
    path.join(localAppData, 'agy', 'bin', 'agy.exe'),
    path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
    '~/.gemini/bin/agy',
    '~/.gemini/antigravity/bin/agy',
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
  ]);
}

export function getGeminiCliBin(): string | null {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return resolveExecutableOnPath('gemini', [
    process.env.GEMINI_BIN || '',
    path.join(appData, 'npm', 'gemini.cmd'),
    '/opt/homebrew/bin/gemini',
    '/usr/local/bin/gemini',
    '~/.local/bin/gemini',
  ]);
}

interface AgySummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string;
  status: string;
  source: string;
  agent_name: string;
  parent_conversation_id: string;
  nesting_depth: number;
  not_fully_idle: number;
  killed: number;
}

export function parseWorkspaceUri(raw: string): string {
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      const normalized = arr
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((u) => normalizeFileUri(u))
        .filter(Boolean);
      const existing = normalized.find((p) => fs.existsSync(p));
      return existing || normalized[0] || '';
    }
  } catch {
    if (typeof raw === 'string' && raw.trim().startsWith('file://')) {
      return normalizeFileUri(raw);
    }
  }
  return '';
}

function mapAgyStatus(
  status: string,
  notFullyIdle: number,
  effectiveAgeMs: number,
  transcriptAgeMs?: number
): AgentStatus {
  const s = (status || '').toUpperCase();
  if (s.includes('WAITING')) return 'waiting';
  const freshTranscriptWrite =
    typeof transcriptAgeMs === 'number' && transcriptAgeMs >= 0 && transcriptAgeMs < 90 * 1000;
  if (
    s.includes('RUNNING') ||
    freshTranscriptWrite ||
    (notFullyIdle === 1 && effectiveAgeMs >= 0 && effectiveAgeMs < 120 * 60 * 1000)
  ) {
    return 'working';
  }
  if (s.includes('ERROR') || s.includes('FAILED')) return 'error';
  return 'idle';
}

function getAgyTranscriptMtimeMs(conversationId: string): number | undefined {
  const primaryPath = path.join(
    AGY_DATA_DIR,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const cliFallbackPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const logPath = fs.existsSync(primaryPath) ? primaryPath : fs.existsSync(cliFallbackPath) ? cliFallbackPath : null;
  if (!logPath) return undefined;
  try {
    return fs.statSync(logPath).mtimeMs;
  } catch {
    return undefined;
  }
}

function mapAgySource(sourceField: string): { source: AgentSource; label: string } {
  const s = (sourceField || '').toLowerCase();
  if (s.includes('cli') || s.includes('terminal')) {
    return { source: 'terminal', label: 'Antigravity CLI' };
  }
  if (s.includes('vscode')) {
    return { source: 'vscode', label: 'VS Code Extension' };
  }
  return { source: 'antigravity-app', label: 'Antigravity IDE' };
}

function extractAgyContent(raw: unknown): string {
  let out = '';
  if (typeof raw === 'string') {
    out = raw;
  } else if (Array.isArray(raw)) {
    out = raw
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          return String((part as Record<string, unknown>).text);
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  if (!out) return '';
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(out);
  return reqMatch ? reqMatch[1].trim() : out;
}

export function parseAgyTranscript(conversationId: string): {
  currentTask: string;
  lastMessage: string;
  currentAction?: string;
  model?: string;
  startedAt?: string;
  toolCallCount: number;
  totalTokens: number;
  activity: ActivityEntry[];
} {
  const primaryPath = path.join(
    AGY_DATA_DIR,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const cliFallbackPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const logPath = fs.existsSync(primaryPath) ? primaryPath : cliFallbackPath;
  const tail = readFileTail(logPath, 160 * 1024);
  if (!tail) {
    return { currentTask: '', lastMessage: '', toolCallCount: 0, totalTokens: 0, activity: [] };
  }

  let currentTask = '';
  let lastMessage = '';
  let currentAction: string | undefined;
  let model: string | undefined;
  let startedAt: string | undefined;
  let toolCallCount = 0;
  let totalTokens = 0;
  const activity: ActivityEntry[] = [];

  for (const line of tail.split('\n')) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    const tsRaw =
      typeof ev.created_at === 'string'
        ? ev.created_at
        : typeof ev.timestamp === 'string'
          ? ev.timestamp
          : typeof ev.createdAt === 'string'
            ? ev.createdAt
            : undefined;
    const ts = safeIso(tsRaw);
    if (!startedAt && tsRaw) startedAt = ts;
    const evType = String(ev.type || '').toUpperCase();
    const role = String(ev.role || ev.type || '').toLowerCase();

    if (typeof ev.model === 'string' && ev.model.trim()) {
      model = ev.model.trim();
    }
    if (typeof ev.input_tokens === 'number') totalTokens += ev.input_tokens;
    if (typeof ev.output_tokens === 'number') totalTokens += ev.output_tokens;
    if (typeof ev.cache_read_tokens === 'number') totalTokens += ev.cache_read_tokens;

    const textCandidate =
      extractAgyContent(ev.text) ||
      extractAgyContent(ev.content) ||
      extractAgyContent(ev.summary) ||
      extractAgyContent(ev.message);

    if (evType === 'USER_INPUT' || (!evType && role.includes('user'))) {
      if (!textCandidate.trim()) continue;
      if (
        !/<USER_REQUEST>/i.test(typeof ev.content === 'string' ? ev.content : '') &&
        /^(?:The following is a <SYSTEM_MESSAGE>|<SYSTEM_MESSAGE>)/i.test(textCandidate.trim())
      ) {
        const sysEntry = formatSystemMessageEntry(textCandidate);
        if (!sysEntry.skip) {
          activity.push({
            id: `gs-${activity.length}`,
            timestamp: ts,
            kind: 'system',
            label: sysEntry.label,
            text: sysEntry.summary,
          });
        }
        continue;
      }
      currentTask = truncate(textCandidate, 180);
      activity.push({
        id: `gu-${activity.length}`,
        timestamp: ts,
        kind: 'user',
        label: 'Prompt',
        text: truncateMarkdown(textCandidate, 800),
      });
    } else if (evType === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
      for (const tc of toolCalls) {
        if (!tc || typeof tc !== 'object') continue;
        const rec = tc as Record<string, unknown>;
        const name = typeof rec.name === 'string' ? rec.name : 'tool';
        const lower = name.toLowerCase();
        if (lower === 'update_focus' && rec.args && typeof rec.args === 'object') {
          const focus = unquoteArg((rec.args as Record<string, unknown>).focus);
          if (focus) currentAction = truncate(focus, 120);
          continue;
        }
        if (lower === 'update_steps') continue;
        toolCallCount += 1;
        const classified = classifyToolAction(name, rec.args);
        const line = `${classified.verb} ${classified.target}`.trim();
        currentAction = truncate(line, 120);
        lastMessage = truncate(line, 200);
        activity.push({
          id: `gt-${activity.length}`,
          timestamp: ts,
          kind: 'tool',
          label: classified.verb,
          text: truncate(classified.target || classified.summary || name, 180),
        });
      }
      if (textCandidate.trim()) {
        lastMessage = truncate(textCandidate, 220);
        activity.push({
          id: `ga-${activity.length}`,
          timestamp: ts,
          kind: 'assistant',
          label: model || 'Gemini / Antigravity',
          text: truncateMarkdown(textCandidate, 800),
        });
      }
    } else if (evType === 'GENERIC') {
      // Raw tool output belongs inside tool call details (/trace), never as assistant chat spam
      continue;
    } else if (role.includes('tool')) {
      if (!textCandidate.trim()) continue;
      toolCallCount += 1;
      currentAction = truncate(textCandidate, 120);
      lastMessage = truncate(textCandidate, 200);
      activity.push({
        id: `gt-${activity.length}`,
        timestamp: ts,
        kind: 'tool',
        label: 'Tool',
        text: truncate(textCandidate, 180),
      });
    } else if (evType === 'SYSTEM_MESSAGE') {
      const sysEntry = formatSystemMessageEntry(textCandidate);
      if (sysEntry.skip) continue;
      lastMessage = sysEntry.summary;
      activity.push({
        id: `gs-${activity.length}`,
        timestamp: ts,
        kind: 'system',
        label: sysEntry.label,
        text: sysEntry.summary,
      });
    } else if (role.includes('assistant') || role.includes('model') || role.includes('agent')) {
      if (!textCandidate.trim()) continue;
      lastMessage = truncate(textCandidate, 220);
      activity.push({
        id: `ga-${activity.length}`,
        timestamp: ts,
        kind: 'assistant',
        label: model || 'Gemini / Antigravity',
        text: truncateMarkdown(textCandidate, 800),
      });
    }
  }

  return {
    currentTask,
    lastMessage,
    currentAction,
    model,
    startedAt,
    toolCallCount,
    totalTokens,
    activity: activity.slice(-14),
  };
}

function isStandaloneGeminiCommand(cmd: string): boolean {
  const normalized = cmd.replace(/\\/g, '/');
  return (
    /(^|\/)gemini(\.exe)?(\s|$)/i.test(normalized) &&
    !normalized.includes('Antigravity.app') &&
    !normalized.includes('Antigravity.exe') &&
    !normalized.includes('.gemini/antigravity') &&
    !normalized.includes('--hub') &&
    !normalized.includes('language_server') &&
    !normalized.includes('node_modules')
  );
}

async function detectTerminalGeminiProcesses(): Promise<AgentSession[]> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name='gemini.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
        ],
        { timeout: 2500, windowsHide: true }
      );
      const trimmed = stdout.trim();
      if (!trimmed) return [];
      const parsed = JSON.parse(trimmed) as
        | { ProcessId?: number; CommandLine?: string }
        | Array<{ ProcessId?: number; CommandLine?: string }>;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const found: AgentSession[] = [];
      for (const item of list) {
        const pid = Number(item.ProcessId);
        const cmd = String(item.CommandLine || '');
        if (!Number.isFinite(pid) || !cmd || !isStandaloneGeminiCommand(cmd)) continue;
        found.push({
          id: `gemini:pid-${pid}`,
          rawId: String(pid),
          provider: 'gemini',
          name: `Gemini CLI (${pid})`,
          role: 'Gemini Terminal Agent',
          status: 'working',
          source: 'terminal',
          sourceLabel: 'Terminal CLI',
          cwd: '',
          repoName: 'terminal',
          model: 'Gemini CLI',
          pid,
          updatedAt: new Date().toISOString(),
          currentTask: truncate(cmd, 140),
          canReceiveMessages: false,
          messagingNote: 'Observed external Gemini terminal process',
          isLiveProcess: true,
          isManaged: false,
          inMeeting: false,
          zone: 'desk',
          inactiveHours: 0,
          recentActivity: [],
          quotaMode: 'local-read-only',
        });
      }
      return found;
    }

    const { stdout } = await execFileAsync('ps', ['-axo', 'pid,etime,command'], { timeout: 2000 });
    const found: AgentSession[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(\S+)\s+(.+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const cmd = match[3];
      if (isStandaloneGeminiCommand(cmd)) {
        found.push({
          id: `gemini:pid-${pid}`,
          rawId: String(pid),
          provider: 'gemini',
          name: `Gemini CLI (${pid})`,
          role: 'Gemini Terminal Agent',
          status: 'working',
          source: 'terminal',
          sourceLabel: 'Terminal CLI',
          cwd: '',
          repoName: 'terminal',
          model: 'Gemini CLI',
          pid,
          updatedAt: new Date().toISOString(),
          currentTask: truncate(cmd, 140),
          canReceiveMessages: false,
          messagingNote: 'Observed external Gemini terminal process',
          isLiveProcess: true,
          isManaged: false,
          inMeeting: false,
          zone: 'desk',
          inactiveHours: 0,
          recentActivity: [],
          quotaMode: 'local-read-only',
        });
      }
    }
    return found;
  } catch {
    return [];
  }
}

export async function discoverGeminiSessions(): Promise<{
  sessions: AgentSession[];
  ok: boolean;
  detail: string;
}> {
  const dbPath = path.join(AGY_DATA_DIR, 'conversation_summaries.db');
  const sessions: AgentSession[] = [];
  const agyBin = getAgyBin();

  if (fs.existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1500;');
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
                  status, source, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed
           FROM conversation_summaries
           WHERE killed = 0
             AND (
               status LIKE '%RUNNING%'
               OR status LIKE '%WAITING%'
               OR not_fully_idle = 1
               OR last_modified_time >= datetime('now', '-12 hours')
             )
           ORDER BY
             CASE WHEN status LIKE '%RUNNING%' OR status LIKE '%WAITING%' OR not_fully_idle = 1 THEN 0 ELSE 1 END ASC,
             last_modified_time DESC
           LIMIT 100`
        )
        .all() as unknown as AgySummaryRow[];

      const cwdByConversationId = new Map<string, string>();
      for (const row of rows) {
        const parsedCwd = parseWorkspaceUri(row.workspace_uris);
        if (parsedCwd) {
          cwdByConversationId.set(row.conversation_id, parsedCwd);
        }
      }

      const now = Date.now();
      const recentCutoffMs = 4 * 60 * 60 * 1000;

      for (const row of rows) {
        const dbUpdatedIso = safeIso(row.last_modified_time);
        const dbUpdatedMs = new Date(dbUpdatedIso).getTime();
        if (!Number.isFinite(dbUpdatedMs) || dbUpdatedMs < MIN_VALID_EPOCH_MS) {
          continue;
        }
        const txMtimeMs = getAgyTranscriptMtimeMs(row.conversation_id);
        const updatedMs = typeof txMtimeMs === 'number' ? Math.max(dbUpdatedMs, txMtimeMs) : dbUpdatedMs;
        const updatedIso = new Date(updatedMs).toISOString();
        const effectiveAgeMs = Math.max(0, now - updatedMs);
        const txAgeMs = typeof txMtimeMs === 'number' ? Math.max(0, now - txMtimeMs) : undefined;
        const status = mapAgyStatus(row.status, row.not_fully_idle, effectiveAgeMs, txAgeMs);
        const isRecent = now - updatedMs < recentCutoffMs;
        if (!isRecent && status !== 'working' && status !== 'waiting') continue;
        if (!row.title && !row.preview && status !== 'working') continue;

        const parentRawId = (row.parent_conversation_id || '').trim();
        const nestingDepth =
          typeof row.nesting_depth === 'number' && row.nesting_depth > 0
            ? row.nesting_depth
            : parentRawId
              ? 1
              : 0;
        const isSubagent = Boolean(parentRawId) || nestingDepth > 0;
        const cwd = normalizeWorkspacePath(
          parseWorkspaceUri(row.workspace_uris) ||
            (parentRawId ? cwdByConversationId.get(parentRawId) || '' : '')
        );
        const { source, label } = mapAgySource(row.source);
        const transcript = parseAgyTranscript(row.conversation_id);
        const agentType = (row.agent_name || '').trim();
        const fallbackLabel = isSubagent
          ? agentType
            ? `${agentType} subagent`
            : `subagent-${row.conversation_id.slice(0, 6)}`
          : `antigravity-${row.conversation_id.slice(0, 6)}`;
        const name =
          (row.title || '').trim() ||
          (isSubagent && agentType ? `${agentType} (${row.conversation_id.slice(0, 4)})` : '') ||
          truncate(row.preview || '', 36) ||
          fallbackLabel;

        const isCurrentConv = row.conversation_id === process.env.ANTIGRAVITY_CONVERSATION_ID;
        const isLive = status === 'working' || isCurrentConv || now - updatedMs < 2 * 60 * 60 * 1000;
        const parentAgentId = parentRawId ? `gemini:${parentRawId}` : undefined;

        sessions.push({
          id: `gemini:${row.conversation_id}`,
          rawId: row.conversation_id,
          provider: 'gemini',
          name: truncate(name, 44),
          role: isCurrentConv
            ? 'Lead Architect (This Session)'
            : isSubagent
              ? agentType
                ? `Subagent (${agentType})`
                : 'Antigravity Subagent'
              : 'Antigravity / Gemini Agent',
          status,
          source,
          sourceLabel: label,
          cwd,
          repoName: repoNameFromPath(cwd),
          model: transcript.model || 'Gemini / Antigravity',
          startedAt: transcript.startedAt,
          updatedAt: updatedIso,
          durationMs:
            transcript.startedAt && updatedMs >= Date.parse(transcript.startedAt)
              ? updatedMs - Date.parse(transcript.startedAt)
              : undefined,
          currentTask:
            transcript.currentTask ||
            truncate(row.title || row.preview || `Active in ${repoNameFromPath(cwd)}`, 180),
          currentAction: transcript.currentAction,
          toolCallCount: transcript.toolCallCount > 0 ? transcript.toolCallCount : undefined,
          totalTokens: transcript.totalTokens > 0 ? transcript.totalTokens : undefined,
          lastMessage: transcript.lastMessage || (row.preview ? truncate(row.preview, 220) : undefined),
          canReceiveMessages: Boolean(agyBin) && !isSubagent,
          messagingNote: isSubagent
            ? `Subagent of ${parentRawId ? parentRawId.slice(0, 8) : 'parent'} (read-only)`
            : agyBin
              ? 'Dispatchable via `agy --conversation <id> -p`'
              : 'Read-only monitoring (agy CLI not found)',
          isLiveProcess: isLive,
          isManaged: false,
          inMeeting: false,
          zone: 'desk',
          inactiveHours: 0,
          recentActivity:
            transcript.activity.length > 0
              ? transcript.activity
              : row.preview
                ? [
                    {
                      id: `preview-${row.conversation_id}`,
                      timestamp: updatedIso,
                      kind: 'assistant',
                      label: `Step ${row.step_count}`,
                      text: truncate(row.preview, 260),
                    },
                  ]
                : [],
          isSubagent,
          parentRawId: parentRawId || undefined,
          parentAgentId,
          nestingDepth,
          subagentType: agentType || undefined,
          stepCount: row.step_count,
          quotaMode: 'local-read-only',
          hierarchy: {
            tier: isSubagent ? 3 : 2,
            parentAgentId,
            parentRawId: parentRawId || undefined,
            rootAgentId: parentAgentId || `gemini:${row.conversation_id}`,
            nestingDepth,
            subagentType: agentType || undefined,
            resumable: Boolean(agyBin) && !isSubagent,
            resumeKind: agyBin && !isSubagent ? 'agy-conversation' : 'none',
          },
        });
      }
      // Keep parent conversation working at desk whenever any child subagent is active
      const activeParentIds = new Set(
        sessions
          .filter((s) => s.status === 'working' || s.status === 'waiting')
          .map((s) => s.parentAgentId)
          .filter((id): id is string => Boolean(id))
      );
      for (const s of sessions) {
        if (activeParentIds.has(s.id) && s.status === 'idle') {
          s.status = 'working';
          s.zone = 'desk';
          s.isLiveProcess = true;
          if (!s.currentAction) {
            s.currentAction = 'Waiting for subagent';
          }
        }
      }
    } catch (err) {
      return {
        sessions: [],
        ok: false,
        detail: err instanceof Error ? truncate(err.message, 120) : 'Failed to read Antigravity DB',
      };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const terminalGemini = await detectTerminalGeminiProcesses();
  sessions.push(...terminalGemini);

  return {
    sessions,
    ok: true,
    detail: `${sessions.length} Gemini / Antigravity session${sessions.length === 1 ? '' : 's'} tracked`,
  };
}
