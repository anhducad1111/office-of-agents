import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActivityEntry,
  AgentProvider,
  AgentSession,
  AgentStatus,
  AgentTraceDetails,
  ToolCallTraceItem,
  TracePlanStep,
} from '../../shared/types.js';
import { readFileHead, readFileTail, safeIso, truncate, truncateMarkdown } from './helpers.js';

const DEFAULT_AGY_DIR =
  process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
const DEFAULT_CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const DEFAULT_CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

/**
 * Filter or compact raw harness `<SYSTEM_MESSAGE>` notifications so internal prompts
 * never flood user-facing transcripts while concise task completions remain readable.
 */
export function formatSystemMessageEntry(raw: string): {
  skip: boolean;
  label: string;
  summary: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { skip: true, label: 'System', summary: '' };

  if (
    /\[plan review(?:\s+due)?\]|Plan mode is (?:on|off):|RESUMING MY OWN TASK|<system-reminder>|<USER_SETTINGS_CHANGE>/i.test(
      trimmed
    )
  ) {
    return { skip: true, label: 'System', summary: '' };
  }

  const taskMatch = /Task id\s+"[^"]*?([^/"\\]+)"\s+finished with result:/i.exec(trimmed);
  if (taskMatch) {
    const taskId = taskMatch[1];
    const exitMatch = /Command exited with code\s+(\d+)/i.exec(trimmed);
    return {
      skip: false,
      label: 'Task',
      summary: exitMatch ? `${taskId} finished (exit ${exitMatch[1]})` : `${taskId} finished`,
    };
  }

  const cleaned = trimmed
    .replace(
      /The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[\s\S]*?(?=<SYSTEM_MESSAGE>|\[Message\]|$)/gi,
      ''
    )
    .replace(/<\/?SYSTEM_MESSAGE>/gi, '')
    .replace(/\[Message\]\s*timestamp=\S+\s*sender=\S+\s*priority=\S+\s*content=/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return { skip: true, label: 'System', summary: '' };
  return {
    skip: false,
    label: 'System',
    summary: truncate(cleaned, 160),
  };
}

/**
 * Unwrap Antigravity JSON-encoded string args (e.g. "\"c:\\\\repos\\\\foo.ts\"") into clean text.
 */
export function unquoteArg(v: unknown): string {
  if (typeof v !== 'string') return '';
  let s = v.trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      s = s.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\"/g, '"');
    }
  }
  return s.trim();
}

function strVal(v: unknown): string {
  return unquoteArg(v);
}

function numVal(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(unquoteArg(v));
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export interface ClassifiedToolAction {
  category: NonNullable<ToolCallTraceItem['category']>;
  verb: string;
  target: string;
  fileExt?: string;
  summary: string;
  fullInput?: string;
  addedLines?: number;
  removedLines?: number;
}

export function extractToolResultText(content: unknown, maxChars = 2000): string {
  if (typeof content === 'string') {
    return truncate(content.trim(), maxChars);
  }
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.content === 'string') return rec.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
    return joined ? truncate(joined, maxChars) : '';
  }
  return '';
}

function fileExtBadge(filePath: string): string | undefined {
  const ext = path.extname(filePath).replace(/^\./, '').toUpperCase();
  if (!ext || ext.length > 5) return undefined;
  return ext;
}

function countDiffLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

function safeJsonArgs(input: unknown): Record<string, unknown> | null {
  if (!input) return null;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(unquoteArg(input) || input);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return typeof input === 'object' ? (input as Record<string, unknown>) : null;
}

export function classifyToolAction(toolName: string, input: unknown): ClassifiedToolAction {
  const lower = toolName.trim().toLowerCase();
  const rec = safeJsonArgs(input) || {};
  const filePath =
    strVal(rec.Path) ||
    strVal(rec.file_path) ||
    strVal(rec.TargetFile) ||
    strVal(rec.AbsolutePath) ||
    strVal(rec.File) ||
    strVal(rec.SearchPath) ||
    strVal(rec.SearchDirectory);
  const baseFile = filePath ? path.basename(filePath) || filePath : '';
  const startLine = numVal(rec.StartLine) || numVal(rec.offset);
  const endLine = numVal(rec.EndLine);
  const lineRange =
    startLine > 0 && endLine >= startLine
      ? `#L${startLine}-${endLine}`
      : startLine > 0
        ? `#L${startLine}`
        : '';

  if (lower === 'read_file' || lower === 'read' || lower === 'view_file') {
    const target = baseFile ? (lineRange ? `${baseFile} ${lineRange}` : baseFile) : '';
    return {
      category: 'analyze',
      verb: 'Analyzed',
      target: target || toolName,
      fileExt: filePath ? fileExtBadge(filePath) : undefined,
      summary: baseFile && startLine > 0 && endLine >= startLine ? `${baseFile}:${startLine}-${endLine}` : baseFile || '',
    };
  }

  if (
    lower === 'edit_file' ||
    lower === 'edit' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  ) {
    return {
      category: 'edit',
      verb: 'Edited',
      target: baseFile || toolName,
      fileExt: filePath ? fileExtBadge(filePath) : undefined,
      summary: baseFile || '',
    };
  }

  if (lower === 'write_file' || lower === 'write' || lower === 'write_to_file') {
    const content = strVal(rec.Content) || strVal(rec.content) || strVal(rec.CodeContent);
    const added = content ? countDiffLines(content) : undefined;
    return {
      category: 'create',
      verb: 'Created',
      target: baseFile || toolName,
      fileExt: filePath ? fileExtBadge(filePath) : undefined,
      summary: baseFile || '',
      addedLines: added,
    };
  }

  if (lower === 'run_command' || lower === 'bash' || lower === 'powershell' || lower === 'pwsh') {
    const cmd = (strVal(rec.CommandLine) || strVal(rec.command) || strVal(rec.cmd)).trim();
    const desc = strVal(rec.description).trim();
    const summary = truncate(cmd.replace(/\r?\n+/g, ' ').trim(), 78);
    const target = truncate((desc || cmd).replace(/\r?\n+/g, ' ').trim(), 78);
    const isPwsh = lower === 'powershell' || lower === 'pwsh';
    return {
      category: 'command',
      verb: isPwsh ? 'pwsh' : 'Ran',
      target: target || 'command',
      fileExt: isPwsh ? undefined : 'SH',
      summary,
      fullInput: cmd ? truncate(cmd, 2400) : undefined,
    };
  }

  if (
    lower === 'grep_search' ||
    lower === 'grep' ||
    lower === 'find_by_name' ||
    lower === 'glob' ||
    lower === 'websearch' ||
    lower === 'search_web'
  ) {
    const q = strVal(rec.query) || strVal(rec.Query) || strVal(rec.pattern) || strVal(rec.Pattern) || strVal(rec.q);
    const target = truncate(q || baseFile || '', 78);
    return {
      category: 'search',
      verb: 'Searched',
      target: target || toolName,
      summary: target,
      fullInput: Object.keys(rec).length > 0 ? truncate(JSON.stringify(rec, null, 2), 1200) : q || undefined,
    };
  }

  if (lower === 'webfetch') {
    const url = strVal(rec.url) || strVal(rec.Url);
    return {
      category: 'web',
      verb: 'Fetched',
      target: truncate(url || toolName, 78),
      summary: truncate(url, 84),
    };
  }

  if (lower === 'invoke_subagent' || lower === 'agent' || lower === 'task') {
    const role = strVal(rec.Role) || strVal(rec.subagent_type) || strVal(rec.description) || strVal(rec.TypeName);
    return {
      category: 'subagent',
      verb: 'Delegated',
      target: truncate(role || toolName, 76),
      summary: truncate(role, 76),
    };
  }

  const summary = formatToolArgSummary(toolName, input);
  return {
    category: 'other',
    verb: toolName,
    target: summary || toolName,
    fileExt: filePath ? fileExtBadge(filePath) : undefined,
    summary,
  };
}

/**
 * Format tool arguments into a concise single-line summary for step timelines and hover cards.
 */
export function formatToolArgSummary(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') {
    return typeof input === 'string' ? truncate(input, 80) : '';
  }
  const rec = input as Record<string, unknown>;

  const filePath =
    strVal(rec.Path) ||
    strVal(rec.file_path) ||
    strVal(rec.TargetFile) ||
    strVal(rec.AbsolutePath) ||
    strVal(rec.File) ||
    strVal(rec.SearchPath) ||
    strVal(rec.SearchDirectory);
  if (filePath) {
    const startLine = numVal(rec.StartLine) || numVal(rec.offset);
    const endLine = numVal(rec.EndLine);
    const base = path.basename(filePath) || filePath;
    if (startLine > 0 && endLine >= startLine) {
      return `${base}:${startLine}-${endLine}`;
    }
    return truncate(filePath, 76);
  }

  const command = strVal(rec.CommandLine) || strVal(rec.command) || strVal(rec.cmd);
  if (command) {
    return truncate(command, 80);
  }

  const query =
    strVal(rec.query) ||
    strVal(rec.Query) ||
    strVal(rec.pattern) ||
    strVal(rec.Pattern) ||
    strVal(rec.q);
  if (query) {
    return truncate(query, 80);
  }

  const url = strVal(rec.url) || strVal(rec.Url);
  if (url) {
    return truncate(url, 84);
  }

  const skill = strVal(rec.skill);
  if (skill) return skill;

  const description = strVal(rec.description) || strVal(rec.Role) || strVal(rec.Prompt);
  if (description) {
    return truncate(description, 76);
  }

  const rawName = toolName.trim();
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string' && v.trim()) {
      return truncate(`${k}: ${v.trim()}`, 76);
    }
    if (typeof v === 'number' || typeof v === 'boolean') {
      return `${k}=${String(v)}`;
    }
  }
  return rawName ? '' : '';
}

function readBoundedHeadAndTailLines(
  filePath: string,
  headBytes = 64 * 1024,
  tailBytes = 512 * 1024
): { headLines: string[]; tailLines: string[] } {
  let size = 0;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { headLines: [], tailLines: [] };
    size = stat.size;
  } catch {
    return { headLines: [], tailLines: [] };
  }

  if (size <= tailBytes) {
    const all = readFileTail(filePath, tailBytes) || '';
    const lines = all.split('\n').filter((l) => l.trim().length > 0);
    return { headLines: lines, tailLines: lines };
  }

  const headText = readFileHead(filePath, headBytes) || '';
  const tailText = readFileTail(filePath, tailBytes) || '';
  return {
    headLines: headText.split('\n').filter((l) => l.trim().length > 0),
    tailLines: tailText.split('\n').filter((l) => l.trim().length > 0),
  };
}

function cleanCoordinatorWrapper(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const match = /^\[SENIOR COORDINATOR CONTEXT:[^\]]*\][\s\S]*?Director Duke's message:\s*\r?\n([\s\S]*)$/i.exec(
    trimmed
  );
  return match ? match[1].trim() : trimmed;
}

function computeDurationMs(startedAt?: string, updatedAt?: string): number | undefined {
  if (!startedAt || !updatedAt) return undefined;
  const s = Date.parse(startedAt);
  const u = Date.parse(updatedAt);
  if (!Number.isFinite(s) || !Number.isFinite(u) || u < s) return undefined;
  return u - s;
}

function extractAgyContentText(raw: unknown): string {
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
  if (reqMatch) return reqMatch[1].trim();
  return out;
}

function mapAgyRawStatus(status?: string, notFullyIdle?: number): AgentStatus {
  const s = (status || '').toUpperCase();
  if (s.includes('WAITING')) return 'waiting';
  if (s.includes('RUNNING') || notFullyIdle === 1) return 'working';
  if (s.includes('ERROR') || s.includes('FAILED')) return 'error';
  return 'idle';
}

function resolveAgyTranscriptPath(agyDataDir: string, rawId: string): string {
  const primary = path.join(agyDataDir, 'brain', rawId, '.system_generated', 'logs', 'transcript.jsonl');
  if (fs.existsSync(primary)) return primary;
  const cliFallback = path.join(
    os.homedir(),
    '.gemini',
    'antigravity-cli',
    'brain',
    rawId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (fs.existsSync(cliFallback)) return cliFallback;
  return primary;
}

function loadGeminiTrace(
  rawId: string,
  agentId: string,
  agyDataDir: string,
  fallback?: AgentSession
): AgentTraceDetails | null {
  const transcriptPath = resolveAgyTranscriptPath(agyDataDir, rawId);
  const dbPath = path.join(agyDataDir, 'conversation_summaries.db');

  let title = fallback?.name || `Antigravity ${rawId.slice(0, 8)}`;
  let status: AgentStatus = fallback?.status || 'idle';
  let subagentType = fallback?.subagentType;
  let parentAgentId = fallback?.parentAgentId;
  let dbUpdatedAt = fallback?.updatedAt;

  if (fs.existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1500;');
      const row = db
        .prepare(
          `SELECT title, preview, status, agent_name, parent_conversation_id, not_fully_idle, last_modified_time
           FROM conversation_summaries
           WHERE conversation_id = ?`
        )
        .get(rawId) as
        | {
            title?: string;
            preview?: string;
            status?: string;
            agent_name?: string;
            parent_conversation_id?: string;
            not_fully_idle?: number;
            last_modified_time?: string;
          }
        | undefined;
      if (row) {
        title = (row.title || '').trim() || truncate(row.preview || '', 80) || title;
        status = fallback?.status || mapAgyRawStatus(row.status, row.not_fully_idle);
        if (row.agent_name?.trim()) subagentType = row.agent_name.trim();
        if (row.parent_conversation_id?.trim()) {
          parentAgentId = `gemini:${row.parent_conversation_id.trim()}`;
        }
        if (row.last_modified_time) {
          dbUpdatedAt = safeIso(row.last_modified_time);
        }
      }
    } catch {
      // ignore db read failure
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const hasTranscript = fs.existsSync(transcriptPath);
  if (!hasTranscript && !fallback) {
    return null;
  }

  let initialPrompt = '';
  let startedAt = fallback?.startedAt;
  let updatedAt = dbUpdatedAt || new Date().toISOString();
  let model = fallback?.model;
  let currentFocus: string | undefined;
  let planSteps: TracePlanStep[] | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  const toolCalls: ToolCallTraceItem[] = [];
  const transcript: ActivityEntry[] = [];

  if (hasTranscript) {
    const { headLines, tailLines } = readBoundedHeadAndTailLines(transcriptPath);

    for (const line of headLines) {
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
      if (tsRaw && !startedAt) {
        startedAt = safeIso(tsRaw);
      }
      const evType = String(ev.type || '').toUpperCase();
      if (!initialPrompt && evType === 'USER_INPUT') {
        const text = cleanCoordinatorWrapper(extractAgyContentText(ev.content || ev.text || ev.message));
        if (text) initialPrompt = text;
      }
      if (initialPrompt && startedAt) break;
    }

    for (const line of tailLines) {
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
      const ts = safeIso(tsRaw || updatedAt);
      if (tsRaw) updatedAt = ts;
      if (!startedAt) startedAt = ts;

      const stepIndex = typeof ev.step_index === 'number' ? ev.step_index : undefined;
      const evType = String(ev.type || '').toUpperCase();
      if (typeof ev.model === 'string' && ev.model.trim()) {
        model = ev.model.trim();
      }

      inputTokens += numVal(ev.input_tokens);
      outputTokens += numVal(ev.output_tokens);
      cacheReadTokens += numVal(ev.cache_read_tokens);

      const textCandidate =
        extractAgyContentText(ev.content) ||
        extractAgyContentText(ev.text) ||
        extractAgyContentText(ev.summary) ||
        extractAgyContentText(ev.message);

      if (evType === 'USER_INPUT') {
        const rawText = extractAgyContentText(ev.content || ev.text || ev.message);
        const trimmedRaw = cleanCoordinatorWrapper(rawText);
        const isRawHarnessSys =
          trimmedRaw &&
          !/<USER_REQUEST>/i.test(
            typeof ev.content === 'string'
              ? ev.content
              : typeof ev.text === 'string'
                ? ev.text
                : ''
          ) &&
          /^(?:The following is a <SYSTEM_MESSAGE>|<SYSTEM_MESSAGE>)/i.test(trimmedRaw);
        if (isRawHarnessSys) {
          const sysEntry = formatSystemMessageEntry(trimmedRaw);
          if (!sysEntry.skip) {
            transcript.push({
              id: `s-${stepIndex ?? transcript.length}`,
              timestamp: ts,
              kind: 'system',
              label: sysEntry.label,
              text: sysEntry.summary,
            });
          }
          continue;
        }
        if (!initialPrompt && trimmedRaw) {
          initialPrompt = trimmedRaw;
        }
        if (trimmedRaw) {
          transcript.push({
            id: `u-${stepIndex ?? transcript.length}`,
            timestamp: ts,
            kind: 'user',
            label: 'Prompt',
            text: truncateMarkdown(trimmedRaw, 4000),
          });
        }
      } else if (evType === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
        for (let ci = 0; ci < calls.length; ci++) {
          const tc = calls[ci];
          if (!tc || typeof tc !== 'object') continue;
          const rec = tc as Record<string, unknown>;
          const toolName = typeof rec.name === 'string' ? rec.name : 'tool';
          const lowerTool = toolName.toLowerCase();
          const argsObj = safeJsonArgs(rec.args);

          if (lowerTool === 'update_focus') {
            const focus = argsObj ? strVal(argsObj.focus) : '';
            if (focus) currentFocus = truncate(focus, 100);
            continue;
          }

          if (lowerTool === 'update_steps') {
            let stepsRaw: unknown = argsObj?.steps;
            if (typeof stepsRaw === 'string') {
              try {
                stepsRaw = JSON.parse(unquoteArg(stepsRaw) || stepsRaw);
              } catch {
                stepsRaw = undefined;
              }
            }
            if (Array.isArray(stepsRaw)) {
              const parsedSteps: TracePlanStep[] = [];
              for (const rawStep of stepsRaw) {
                if (!rawStep || typeof rawStep !== 'object') continue;
                const sr = rawStep as Record<string, unknown>;
                const titleStr = strVal(sr.title);
                const statusStr = strVal(sr.status) as TracePlanStep['status'];
                if (titleStr) {
                  parsedSteps.push({
                    title: titleStr,
                    status: ['pending', 'in_progress', 'done', 'skipped', 'failed'].includes(statusStr)
                      ? statusStr
                      : 'pending',
                  });
                }
              }
              if (parsedSteps.length > 0) planSteps = parsedSteps;
            }
            continue;
          }

          const classified = classifyToolAction(toolName, rec.args);
          const detail =
            classified.fullInput ||
            (rec.args ? truncate(JSON.stringify(rec.args, null, 2), 2000) : undefined);
          const evStatus = String(ev.status || '').toUpperCase();
          const itemStatus: ToolCallTraceItem['status'] =
            evStatus.includes('RUNNING') && ci === calls.length - 1 ? 'running' : 'done';
          const tcId = `tc-${stepIndex ?? toolCalls.length}-${ci}`;
          toolCalls.push({
            id: tcId,
            stepIndex,
            timestamp: ts,
            toolName,
            summary: classified.summary,
            detail,
            status: itemStatus,
            category: classified.category,
            verb: classified.verb,
            target: classified.target,
            fileExt: classified.fileExt,
            addedLines: classified.addedLines,
            removedLines: classified.removedLines,
          });
          transcript.push({
            id: `t-${stepIndex ?? transcript.length}-${ci}`,
            timestamp: ts,
            kind: 'tool',
            label: classified.verb,
            text: classified.target || classified.summary || toolName,
            toolCallId: tcId,
            toolInput: detail,
            toolStatus: itemStatus,
            fileExt: classified.fileExt,
          });
        }
        if (textCandidate.trim()) {
          transcript.push({
            id: `a-${stepIndex ?? transcript.length}`,
            timestamp: ts,
            kind: 'assistant',
            label: model || 'Antigravity',
            text: truncateMarkdown(textCandidate, 6000),
          });
        }
      } else if (evType === 'GENERIC') {
        const rawOut = textCandidate.trim();
        const lastTool = toolCalls[toolCalls.length - 1];
        if (rawOut && lastTool) {
          lastTool.output = truncate(rawOut, 2400);
          const diffMatch = /\(\+(\d+)\/-(\d+)\s+lines?\)/i.exec(rawOut);
          if (diffMatch) {
            lastTool.addedLines = Number(diffMatch[1]);
            lastTool.removedLines = Number(diffMatch[2]);
          }
          const exitMatch = /Command exited with code\s+(\d+)/i.exec(rawOut);
          if (exitMatch) {
            lastTool.status = Number(exitMatch[1]) === 0 ? 'done' : 'error';
          }
          for (let ti = transcript.length - 1; ti >= 0; ti -= 1) {
            if (transcript[ti].toolCallId === lastTool.id) {
              transcript[ti].toolOutput = lastTool.output;
              transcript[ti].toolStatus = lastTool.status;
              break;
            }
          }
        }
      } else if (evType === 'SYSTEM_MESSAGE') {
        const sysEntry = formatSystemMessageEntry(textCandidate);
        if (!sysEntry.skip) {
          transcript.push({
            id: `s-${stepIndex ?? transcript.length}`,
            timestamp: ts,
            kind: 'system',
            label: sysEntry.label,
            text: sysEntry.summary,
          });
        }
      }
    }
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  const lastTool = toolCalls[toolCalls.length - 1];
  const currentAction = lastTool
    ? `${lastTool.verb || lastTool.toolName} ${lastTool.target || lastTool.summary}`.trim()
    : currentFocus || fallback?.currentAction || fallback?.currentTask;

  return {
    agentId,
    provider: 'gemini',
    rawId,
    title,
    status,
    model,
    subagentType,
    parentAgentId,
    startedAt,
    updatedAt,
    durationMs: computeDurationMs(startedAt, updatedAt),
    totalTokens: totalTokens > 0 ? totalTokens : undefined,
    inputTokens: inputTokens > 0 ? inputTokens : undefined,
    outputTokens: outputTokens > 0 ? outputTokens : undefined,
    cacheReadTokens: cacheReadTokens > 0 ? cacheReadTokens : undefined,
    initialPrompt: initialPrompt || undefined,
    currentAction: currentAction ? truncate(currentAction, 120) : undefined,
    currentFocus,
    planSteps,
    toolCalls,
    transcript: transcript.slice(-200),
    transcriptPath: hasTranscript ? transcriptPath : undefined,
  };
}

function locateClaudeFile(
  rawId: string,
  claudeHome: string
): {
  filePath: string;
  metaPath?: string;
  isSubagent: boolean;
  parentSessionId?: string;
} | null {
  const projectsDir = path.join(claudeHome, 'projects');
  if (!fs.existsSync(projectsDir)) return null;

  const colonIdx = rawId.indexOf(':');
  const isSub = colonIdx > 0;
  const sessionId = isSub ? rawId.slice(0, colonIdx) : rawId;
  const subagentId = isSub ? rawId.slice(colonIdx + 1) : '';

  try {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const projDir = path.join(projectsDir, entry.name);
      if (isSub) {
        const subDir = path.join(projDir, sessionId, 'subagents');
        const jsonlPath = path.join(subDir, `agent-${subagentId}.jsonl`);
        const metaPath = path.join(subDir, `agent-${subagentId}.meta.json`);
        if (fs.existsSync(jsonlPath)) {
          return {
            filePath: jsonlPath,
            metaPath: fs.existsSync(metaPath) ? metaPath : undefined,
            isSubagent: true,
            parentSessionId: sessionId,
          };
        }
      } else {
        const mainPath = path.join(projDir, `${sessionId}.jsonl`);
        if (fs.existsSync(mainPath)) {
          return { filePath: mainPath, isSubagent: false };
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function loadClaudeTrace(
  rawId: string,
  agentId: string,
  claudeHome: string,
  fallback?: AgentSession
): AgentTraceDetails | null {
  const located = locateClaudeFile(rawId, claudeHome);
  if (!located && !fallback) return null;

  let title = fallback?.name || `Claude ${rawId.slice(0, 8)}`;
  let subagentType = fallback?.subagentType;
  const parentAgentId =
    fallback?.parentAgentId ||
    (located?.parentSessionId ? `claude:${located.parentSessionId}` : undefined);
  let model = fallback?.model;
  let status: AgentStatus = fallback?.status || 'idle';

  if (located?.metaPath) {
    try {
      const meta = JSON.parse(fs.readFileSync(located.metaPath, 'utf8')) as {
        agentType?: string;
        description?: string;
        model?: string;
        pickedEffortModel?: string;
        finished?: boolean;
      };
      if (meta.description?.trim()) title = meta.description.trim();
      if (meta.agentType?.trim()) subagentType = meta.agentType.trim();
      if (meta.pickedEffortModel || meta.model) {
        model = meta.pickedEffortModel || meta.model;
      }
      if (!fallback && meta.finished !== undefined) {
        status = meta.finished ? 'idle' : 'working';
      }
    } catch {
      // ignore
    }
  }

  let initialPrompt = '';
  let startedAt = fallback?.startedAt;
  let updatedAt = fallback?.updatedAt || new Date().toISOString();
  let planSteps: TracePlanStep[] | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  const toolCalls: ToolCallTraceItem[] = [];
  const toolById = new Map<string, ToolCallTraceItem>();
  const transcript: ActivityEntry[] = [];

  if (located) {
    try {
      updatedAt = fs.statSync(located.filePath).mtime.toISOString();
    } catch {
      // ignore
    }
    const { headLines, tailLines } = readBoundedHeadAndTailLines(located.filePath);

    for (const line of headLines) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'ai-title' && typeof ev.aiTitle === 'string' && ev.aiTitle.trim()) {
        title = ev.aiTitle.trim();
      }
      if (typeof ev.timestamp === 'string' && !startedAt) {
        startedAt = safeIso(ev.timestamp);
      }
      if (!initialPrompt && ev.type === 'user' && !ev.isMeta && (located.isSubagent || !ev.isSidechain)) {
        const msg = ev.message as Record<string, unknown> | undefined;
        const content = msg?.content;
        const text =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content
                  .filter((b): b is { type: string; text: string } => Boolean(b && b.type === 'text' && typeof b.text === 'string'))
                  .map((b) => b.text)
                  .join(' ')
              : '';
        const cleaned = cleanCoordinatorWrapper(text);
        if (
          cleaned &&
          !cleaned.startsWith('<command-') &&
          !cleaned.startsWith('<task-notification>') &&
          !cleaned.startsWith('<system-reminder>')
        ) {
          initialPrompt = cleaned;
        }
      }
    }

    for (const line of tailLines) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (!located.isSubagent && ev.isSidechain) continue;

      const ts = safeIso(typeof ev.timestamp === 'string' ? ev.timestamp : updatedAt);
      if (typeof ev.timestamp === 'string') updatedAt = ts;
      if (!startedAt) startedAt = ts;
      const uuid = typeof ev.uuid === 'string' ? ev.uuid : `${ts}-${transcript.length}`;

      if (ev.type === 'ai-title' && typeof ev.aiTitle === 'string' && ev.aiTitle.trim()) {
        title = ev.aiTitle.trim();
      } else if (ev.type === 'user' && !ev.isMeta) {
        const msg = ev.message as Record<string, unknown> | undefined;
        const content = msg?.content;
        const texts: string[] = [];
        if (typeof content === 'string') {
          texts.push(content);
        } else if (Array.isArray(content)) {
          for (const rawBlock of content) {
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const b = rawBlock as Record<string, unknown>;
            if (b.type === 'text' && typeof b.text === 'string') {
              texts.push(b.text);
            } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
              const target = toolById.get(b.tool_use_id);
              if (target) {
                target.status = b.is_error === true ? 'error' : 'done';
                const outText = extractToolResultText(b.content, 2000);
                if (outText) {
                  target.output = outText;
                }
                for (let ti = transcript.length - 1; ti >= 0; ti -= 1) {
                  if (transcript[ti].toolCallId === b.tool_use_id) {
                    transcript[ti].toolStatus = target.status;
                    if (target.output) transcript[ti].toolOutput = target.output;
                    break;
                  }
                }
              }
            }
          }
        }
        const cleaned = cleanCoordinatorWrapper(texts.join(' '));
        if (
          cleaned &&
          !cleaned.startsWith('<command-') &&
          !cleaned.startsWith('<task-notification>') &&
          !cleaned.startsWith('<system-reminder>')
        ) {
          if (!initialPrompt) initialPrompt = cleaned;
          transcript.push({
            id: uuid,
            timestamp: ts,
            kind: 'user',
            label: located.isSubagent ? 'Prompt' : 'User',
            text: truncateMarkdown(cleaned, 4000),
          });
        }
      } else if (ev.type === 'assistant') {
        const msg = ev.message as Record<string, unknown> | undefined;
        if (typeof msg?.model === 'string') model = msg.model;
        const usage = (msg?.usage && typeof msg.usage === 'object' ? msg.usage : null) as
          | Record<string, unknown>
          | null;
        if (usage) {
          inputTokens +=
            numVal(usage.input_tokens) + numVal(usage.cache_creation_input_tokens);
          cacheReadTokens += numVal(usage.cache_read_input_tokens);
          outputTokens += numVal(usage.output_tokens);
        }

        const content = msg?.content;
        const texts: string[] = [];
        if (typeof content === 'string') {
          texts.push(content);
        } else if (Array.isArray(content)) {
          for (const rawBlock of content) {
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const b = rawBlock as Record<string, unknown>;
            if (b.type === 'text' && typeof b.text === 'string') {
              texts.push(b.text);
            } else if (b.type === 'tool_use' && typeof b.name === 'string') {
              if (b.name.toLowerCase() === 'todowrite' && b.input && typeof b.input === 'object') {
                const todos = (b.input as Record<string, unknown>).todos;
                if (Array.isArray(todos)) {
                  planSteps = todos
                    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
                    .map((t) => {
                      const rawStatus = strVal(t.status);
                      const mapped: TracePlanStep['status'] =
                        rawStatus === 'completed'
                          ? 'done'
                          : rawStatus === 'in_progress'
                            ? 'in_progress'
                            : 'pending';
                      return {
                        title: strVal(t.content) || strVal(t.activeForm) || 'Task',
                        status: mapped,
                      };
                    });
                }
                continue;
              }
              const id = typeof b.id === 'string' ? b.id : `ct-${toolCalls.length}`;
              const classified = classifyToolAction(b.name, b.input);
              const detail =
                classified.fullInput ||
                (b.input ? truncate(JSON.stringify(b.input, null, 2), 2000) : undefined);
              const item: ToolCallTraceItem = {
                id,
                stepIndex: toolCalls.length + 1,
                timestamp: ts,
                toolName: b.name,
                summary: classified.summary,
                detail,
                status: 'running',
                category: classified.category,
                verb: classified.verb,
                target: classified.target,
                fileExt: classified.fileExt,
                addedLines: classified.addedLines,
                removedLines: classified.removedLines,
              };
              toolCalls.push(item);
              toolById.set(id, item);
              transcript.push({
                id: `${id}-tr`,
                timestamp: ts,
                kind: 'tool',
                label: classified.verb,
                text: classified.target || classified.summary || b.name,
                toolCallId: id,
                toolInput: detail,
                toolStatus: 'running',
                fileExt: classified.fileExt,
              });
            }
          }
        }
        const joined = texts.join(' ').trim();
        if (joined) {
          transcript.push({
            id: `${uuid}-a`,
            timestamp: ts,
            kind: 'assistant',
            label: model || 'Claude',
            text: truncateMarkdown(joined, 6000),
          });
        }
      }
    }

    // If session is idle, any lingering 'running' tool without a later result is treated as done
    if (status !== 'working') {
      for (const tc of toolCalls) {
        if (tc.status === 'running') tc.status = 'done';
      }
      for (const tr of transcript) {
        if (tr.kind === 'tool' && tr.toolStatus === 'running') {
          tr.toolStatus = 'done';
        }
      }
    }
  }

  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  const lastTool = toolCalls[toolCalls.length - 1];
  const currentAction = lastTool
    ? `${lastTool.verb || lastTool.toolName} ${lastTool.target || lastTool.summary}`.trim()
    : fallback?.currentAction || fallback?.currentTask;

  return {
    agentId,
    provider: 'claude',
    rawId,
    title,
    status,
    model,
    subagentType,
    parentAgentId,
    startedAt,
    updatedAt,
    durationMs: computeDurationMs(startedAt, updatedAt),
    totalTokens: totalTokens > 0 ? totalTokens : undefined,
    inputTokens: inputTokens > 0 ? inputTokens : undefined,
    outputTokens: outputTokens > 0 ? outputTokens : undefined,
    cacheReadTokens: cacheReadTokens > 0 ? cacheReadTokens : undefined,
    initialPrompt: initialPrompt || undefined,
    currentAction: currentAction ? truncate(currentAction, 120) : undefined,
    planSteps,
    toolCalls,
    transcript: transcript.slice(-200),
    transcriptPath: located?.filePath,
  };
}

function loadCodexTrace(
  rawId: string,
  agentId: string,
  codexHome: string,
  fallback?: AgentSession
): AgentTraceDetails | null {
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  let rolloutPath = '';
  let title = fallback?.name || `Codex ${rawId.slice(0, 8)}`;
  let initialPrompt = '';
  let model = fallback?.model;
  let updatedAt = fallback?.updatedAt || new Date().toISOString();

  if (fs.existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare(
          `SELECT name, title, rollout_path, updated_at_ms, model, first_user_message
           FROM threads WHERE id = ?`
        )
        .get(rawId) as
        | {
            name?: string;
            title?: string;
            rollout_path?: string;
            updated_at_ms?: number;
            model?: string;
            first_user_message?: string;
          }
        | undefined;
      if (row) {
        title = (row.name || row.title || '').trim() || title;
        rolloutPath = row.rollout_path || '';
        if (row.model) model = row.model;
        if (row.first_user_message) initialPrompt = row.first_user_message;
        if (row.updated_at_ms) updatedAt = safeIso(row.updated_at_ms);
      }
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  if (!rolloutPath && !fallback) return null;

  const toolCalls: ToolCallTraceItem[] = [];
  const transcript: ActivityEntry[] = [];
  let startedAt = fallback?.startedAt;

  if (rolloutPath && fs.existsSync(rolloutPath)) {
    const tail = readFileTail(rolloutPath, 256 * 1024) || '';
    for (const line of tail.split('\n')) {
      if (!line.trim()) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = safeIso(typeof ev.timestamp === 'string' ? ev.timestamp : updatedAt);
      if (!startedAt) startedAt = ts;
      const payload = (ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) as Record<
        string,
        unknown
      >;
      if (ev.type === 'event_msg') {
        if (payload.type === 'user_message' && typeof payload.message === 'string') {
          if (!initialPrompt) initialPrompt = payload.message;
          transcript.push({
            id: `cu-${transcript.length}`,
            timestamp: ts,
            kind: 'user',
            label: 'Prompt',
            text: truncateMarkdown(payload.message, 4000),
          });
        } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
          transcript.push({
            id: `ca-${transcript.length}`,
            timestamp: ts,
            kind: 'assistant',
            label: model || 'Codex',
            text: truncateMarkdown(payload.message, 6000),
          });
        }
      } else if (ev.type === 'response_item' && payload.type === 'function_call') {
        const toolName = typeof payload.name === 'string' ? payload.name : 'function_call';
        let parsedArgs: unknown = payload.arguments;
        if (typeof payload.arguments === 'string') {
          try {
            parsedArgs = JSON.parse(payload.arguments);
          } catch {
            // keep string
          }
        }
        const summary = formatToolArgSummary(toolName, parsedArgs);
        const cxId = `cx-${toolCalls.length}`;
        const detail =
          typeof payload.arguments === 'string' ? truncate(payload.arguments, 2000) : undefined;
        toolCalls.push({
          id: cxId,
          stepIndex: toolCalls.length + 1,
          timestamp: ts,
          toolName,
          summary,
          detail,
          status: 'done',
        });
        transcript.push({
          id: `ct-${transcript.length}`,
          timestamp: ts,
          kind: 'tool',
          label: toolName,
          text: summary ? `${toolName}: ${summary}` : toolName,
          toolCallId: cxId,
          toolInput: detail,
          toolStatus: 'done',
        });
      }
    }
  }

  const lastTool = toolCalls[toolCalls.length - 1];
  const currentAction = lastTool
    ? `${lastTool.toolName}${lastTool.summary ? `: ${lastTool.summary}` : ''}`
    : fallback?.currentTask;

  return {
    agentId,
    provider: 'codex',
    rawId,
    title,
    status: fallback?.status || 'idle',
    model,
    parentAgentId: fallback?.parentAgentId,
    startedAt,
    updatedAt,
    durationMs: computeDurationMs(startedAt, updatedAt),
    initialPrompt: initialPrompt || undefined,
    currentAction: currentAction ? truncate(currentAction, 120) : undefined,
    toolCalls,
    transcript: transcript.slice(-200),
    transcriptPath: rolloutPath || undefined,
  };
}

function buildManagedSessionTrace(session: AgentSession): AgentTraceDetails {
  const toolCalls: ToolCallTraceItem[] = [];
  let initialPrompt = '';
  for (const ev of session.recentActivity) {
    if (ev.kind === 'user' && !initialPrompt) {
      initialPrompt = ev.text;
    } else if (ev.kind === 'tool') {
      toolCalls.push({
        id: ev.id,
        stepIndex: toolCalls.length + 1,
        timestamp: ev.timestamp,
        toolName: ev.label || 'Tool',
        summary: truncate(ev.text, 100),
        status: session.status === 'working' ? 'running' : 'done',
      });
    }
  }
  return {
    agentId: session.id,
    provider: session.provider,
    rawId: session.rawId,
    title: session.name,
    status: session.status,
    model: session.model,
    subagentType: session.subagentType,
    parentAgentId: session.parentAgentId,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    durationMs: computeDurationMs(session.startedAt, session.updatedAt),
    initialPrompt: initialPrompt || session.currentTask || undefined,
    currentAction: session.currentAction || session.currentTask,
    toolCalls,
    transcript: session.recentActivity,
  };
}

export function loadAgentTraceDetails(params: {
  provider: AgentProvider;
  rawId: string;
  agentId?: string;
  fallbackSession?: AgentSession;
  agyDataDir?: string;
  claudeHome?: string;
  codexHome?: string;
}): AgentTraceDetails | null {
  const { provider, rawId, fallbackSession } = params;
  const agentId = params.agentId || fallbackSession?.id || `${provider}:${rawId}`;

  if (fallbackSession?.isManaged) {
    let diskTrace: AgentTraceDetails | null = null;
    if (provider === 'claude') {
      diskTrace = loadClaudeTrace(rawId, agentId, params.claudeHome || DEFAULT_CLAUDE_HOME, fallbackSession);
    } else if (provider === 'gemini') {
      diskTrace = loadGeminiTrace(rawId, agentId, params.agyDataDir || DEFAULT_AGY_DIR, fallbackSession);
    }
    if (diskTrace?.transcriptPath && (diskTrace.toolCalls.length > 0 || diskTrace.transcript.length > 0)) {
      return {
        ...diskTrace,
        title: fallbackSession.name,
        status: fallbackSession.status,
        parentAgentId: fallbackSession.parentAgentId,
        currentAction: fallbackSession.currentAction || diskTrace.currentAction,
      };
    }
    return buildManagedSessionTrace(fallbackSession);
  }
  if (provider === 'gemini') {
    return loadGeminiTrace(rawId, agentId, params.agyDataDir || DEFAULT_AGY_DIR, fallbackSession);
  }
  if (provider === 'claude') {
    return loadClaudeTrace(rawId, agentId, params.claudeHome || DEFAULT_CLAUDE_HOME, fallbackSession);
  }
  return loadCodexTrace(rawId, agentId, params.codexHome || DEFAULT_CODEX_HOME, fallbackSession);
}
