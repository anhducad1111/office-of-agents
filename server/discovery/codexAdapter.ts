import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ActivityEntry, AgentSession, AgentSource, AgentStatus } from '../../shared/types.js';
import {
  execFileAsync,
  execFileCrossPlatform,
  normalizeWorkspacePath,
  readFileTail,
  repoNameFromPath,
  resolveExecutableOnPath,
  safeIso,
  truncate,
} from './helpers.js';

export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

export function getCodexQueueBin(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return (
    resolveExecutableOnPath('codex', [
      process.env.CODEX_QUEUE_BIN || '',
      path.join(appData, 'npm', 'codex.cmd'),
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      '~/.local/bin/codex',
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
    ]) || 'codex'
  );
}

export function getCodexCliBin(): string {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return (
    resolveExecutableOnPath('codex', [
      process.env.CODEX_BIN || '',
      path.join(appData, 'npm', 'codex.cmd'),
      '~/.local/bin/codex',
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    ]) || 'codex'
  );
}

interface CodexThreadRow {
  id: string;
  name: string | null;
  title: string | null;
  cwd: string | null;
  rollout_path: string | null;
  updated_at_ms: number | null;
  model: string | null;
  reasoning_effort: string | null;
  originator: string | null;
  first_user_message: string | null;
}

function mapCodexSource(originator?: string | null): { source: AgentSource; label: string } {
  const o = (originator || '').toLowerCase();
  if (o.includes('desktop') || o.includes('chatgpt') || o.includes('app')) {
    return { source: 'codex-app', label: 'Codex Desktop App' };
  }
  if (o.includes('vscode') || o.includes('ide') || o.includes('cursor')) {
    return { source: 'vscode', label: 'VS Code Extension' };
  }
  if (o.includes('exec')) {
    return { source: 'managed', label: 'Codex Headless' };
  }
  return { source: 'terminal', label: 'Codex Terminal CLI' };
}

function parseCodexRollout(rolloutPath: string | null): {
  status: AgentStatus;
  currentTask: string;
  lastMessage: string;
  activity: ActivityEntry[];
} {
  if (!rolloutPath) {
    return { status: 'idle', currentTask: '', lastMessage: '', activity: [] };
  }
  const tail = readFileTail(rolloutPath, 220 * 1024);
  if (!tail) {
    return { status: 'idle', currentTask: '', lastMessage: '', activity: [] };
  }

  let status: AgentStatus = 'idle';
  let currentTask = '';
  let lastMessage = '';
  const activity: ActivityEntry[] = [];

  for (const line of tail.split('\n')) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = safeIso(typeof ev.timestamp === 'string' ? ev.timestamp : undefined);
    const payload = (ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) as Record<string, unknown>;

    if (ev.type === 'event_msg') {
      const kind = payload.type;
      if (kind === 'task_started') {
        status = 'working';
      } else if (kind === 'exec_approval_request' || kind === 'request_user_input' || kind === 'ask_user') {
        status = 'waiting';
      } else if (kind === 'task_complete' || kind === 'turn_aborted') {
        status = 'idle';
      } else if (kind === 'user_message' && typeof payload.message === 'string') {
        currentTask = truncate(payload.message, 180);
        activity.push({
          id: `u-${activity.length}-${ts}`,
          timestamp: ts,
          kind: 'user',
          label: 'Prompt',
          text: truncate(payload.message, 280),
        });
      } else if (kind === 'agent_message' && typeof payload.message === 'string') {
        lastMessage = truncate(payload.message, 220);
        activity.push({
          id: `a-${activity.length}-${ts}`,
          timestamp: ts,
          kind: 'assistant',
          label: 'Codex',
          text: truncate(payload.message, 300),
        });
      }
    } else if (ev.type === 'response_item') {
      const role = payload.role;
      const itemType = payload.type;
      if (itemType === 'function_call' && typeof payload.name === 'string') {
        const toolText = `${payload.name}(${truncate(String(payload.arguments || ''), 60)})`;
        lastMessage = `Tool: ${payload.name}`;
        activity.push({
          id: `t-${activity.length}-${ts}`,
          timestamp: ts,
          kind: 'tool',
          label: 'Tool Call',
          text: truncate(toolText, 220),
        });
      } else if (itemType === 'message' && Array.isArray(payload.content)) {
        const texts = (payload.content as Array<Record<string, unknown>>)
          .filter((c) => typeof c?.text === 'string')
          .map((c) => String(c.text));
        const joined = texts.join(' ').trim();
        if (joined && role === 'user') {
          if (!joined.startsWith('# AGENTS.md') && !joined.startsWith('<environment_context>')) {
            currentTask = truncate(joined, 180);
          }
        } else if (joined && role === 'assistant') {
          lastMessage = truncate(joined, 220);
          activity.push({
            id: `m-${activity.length}-${ts}`,
            timestamp: ts,
            kind: 'assistant',
            label: 'Codex',
            text: truncate(joined, 300),
          });
        }
      }
    }
  }

  return { status, currentTask, lastMessage, activity: activity.slice(-16) };
}

async function isCodexProcessRunning(): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileCrossPlatform(
        'tasklist',
        ['/FO', 'CSV', '/NH'],
        { timeout: 2000 }
      );
      const lower = stdout.toLowerCase();
      return lower.includes('"codex.exe"') || lower.includes('"chatgpt.exe"');
    }
    const { stdout } = await execFileAsync('pgrep', ['-f', 'codex|ChatGPT'], { timeout: 2000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function discoverCodexSessions(): Promise<{
  sessions: AgentSession[];
  ok: boolean;
  detail: string;
}> {
  const dbPath = path.join(CODEX_HOME, 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) {
    return { sessions: [], ok: false, detail: `No Codex state database at ${dbPath}` };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, name, title, cwd, rollout_path, updated_at_ms, model, reasoning_effort, originator, first_user_message
         FROM threads
         WHERE archived = 0
         ORDER BY updated_at_ms DESC
         LIMIT 12`
      )
      .all() as unknown as CodexThreadRow[];

    const codexAlive = await isCodexProcessRunning();
    const now = Date.now();
    const recentCutoffMs = 4 * 60 * 60 * 1000; // Only include inactive sessions within last 4 hours

    const sessions: AgentSession[] = [];
    for (const row of rows) {
      const updatedMs = row.updated_at_ms || 0;
      const rollout = parseCodexRollout(row.rollout_path);
      const isRecent = now - updatedMs < recentCutoffMs;
      // Keep active/busy threads or recent threads that have actual content
      if (!isRecent && rollout.status !== 'working') continue;
      if (!row.name && !row.title && !row.first_user_message && rollout.activity.length === 0) {
        continue;
      }

      const cwd = normalizeWorkspacePath(row.cwd || '');
      const originatorRaw = (row.originator || '').trim();
      const firstMsg = (row.first_user_message || row.title || '').trim();
      const isPeerRelay =
        firstMsg.startsWith('[From Claude Code session') ||
        firstMsg.startsWith('[AI Agent Room —');
      const isHeadless = !originatorRaw || originatorRaw.toLowerCase() === 'codex_exec';

      // Skip finished one-shot peer-to-peer `codex exec` threads (e.g. Claude -> Codex reviews)
      // and unnamed throwaway headless threads once they are no longer actively working
      if (rollout.status !== 'working') {
        if (isPeerRelay && isHeadless) continue;
        if (!originatorRaw && !row.name) continue;
      }

      const { source, label } = mapCodexSource(row.originator);
      const displayName =
        (row.name || row.title || '').trim() ||
        truncate(row.first_user_message || '', 36) ||
        `codex-${row.id.slice(0, 6)}`;

      const isLive = rollout.status === 'working' || (codexAlive && now - updatedMs < 4 * 60 * 60 * 1000);

      sessions.push({
        id: `codex:${row.id}`,
        rawId: row.id,
        provider: 'codex',
        name: truncate(displayName, 44),
        role: 'Codex Engineer',
        status: rollout.status,
        source,
        sourceLabel: label,
        cwd,
        repoName: repoNameFromPath(cwd),
        model: row.model
          ? row.reasoning_effort
            ? `${row.model} (${row.reasoning_effort})`
            : row.model
          : 'Codex',
        updatedAt: safeIso(updatedMs),
        currentTask:
          rollout.currentTask ||
          truncate(row.first_user_message || row.title || `Session in ${repoNameFromPath(cwd)}`, 180),
        lastMessage: rollout.lastMessage || undefined,
        canReceiveMessages: !isHeadless,
        messagingNote: isHeadless
          ? 'Headless thread (resumable via codex exec)'
          : 'Native delivery via `codex queue --thread`',
        isLiveProcess: isLive,
        isManaged: false,
        inMeeting: false,
        zone: 'desk',
        inactiveHours: 0,
        recentActivity: rollout.activity,
        isSubagent: false,
        nestingDepth: 0,
        quotaMode: 'local-read-only',
        hierarchy: {
          tier: 2,
          rootAgentId: `codex:${row.id}`,
          nestingDepth: 0,
          resumable: true,
          resumeKind: 'codex-resume',
        },
      });
    }

    return {
      sessions,
      ok: true,
      detail: `${sessions.length} Codex session${sessions.length === 1 ? '' : 's'} tracked`,
    };
  } catch (err) {
    return {
      sessions: [],
      ok: false,
      detail: err instanceof Error ? truncate(err.message, 120) : 'Failed to read Codex SQLite',
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
