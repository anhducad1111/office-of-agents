import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ReasoningEffort } from '../../shared/types.js';
import { resolveAgyModelArgs } from '../discovery/modelCatalog.js';

const PLACEHOLDER_MODEL_RE =
  /^(?:claude\s+code\s+cli|codex\s+cli|antigravity\s*\/\s*gemini|gemini\s*\/\s*antigravity|default)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Compute Claude Code's project folder slug for a workspace directory.
 * Non-alphanumeric characters (such as `:` and `\` / `/`) map to `-`.
 */
export function claudeProjectSlug(cwd: string): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  return cleaned.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Verify whether `<CLAUDE_HOME>/projects/<slug>/<sessionId>.jsonl` exists for `cwd`
 * before passing `--resume <id>` to `claude` (handles Windows drive-letter casing).
 */
export function claudeSessionExistsForCwd(
  sessionId?: string,
  cwd?: string,
  claudeHome?: string
): boolean {
  const cleanId = (sessionId || '').trim();
  const cleanCwd = (cwd || '').trim();
  if (!cleanId || !cleanCwd) return false;
  try {
    const home =
      claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const projectsDir = path.join(home, 'projects');
    if (!fs.existsSync(projectsDir)) return false;

    const slug = claudeProjectSlug(cleanCwd);
    const fileName = `${cleanId}.jsonl`;
    if (fs.existsSync(path.join(projectsDir, slug, fileName))) {
      return true;
    }

    const lowerSlug = slug.toLowerCase();
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.toLowerCase() === lowerSlug) {
        if (fs.existsSync(path.join(projectsDir, entry.name, fileName))) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Reject UI placeholder labels ("Claude Code CLI", "Default", etc.) or whitespace-laden text
 * so `--model` / `-m` flags only receive genuine CLI model slugs.
 */
export function sanitizeCliModelArg(model?: string): string | undefined {
  const cleaned = (model || '').trim();
  if (!cleaned) return undefined;
  if (PLACEHOLDER_MODEL_RE.test(cleaned)) return undefined;
  if (/\s/.test(cleaned)) return undefined;
  return cleaned;
}

export function isValidUuid(val?: string): boolean {
  return Boolean(val && UUID_RE.test(val.trim()));
}

/**
 * Deduplicate directory paths before passing repeatable `--add-dir` flags.
 */
function buildAddDirArgs(cwd?: string, extraDirs?: string[]): string[] {
  const seen = new Set<string>();
  const args: string[] = [];
  for (const dir of [cwd, ...(extraDirs || [])]) {
    const clean = (dir || '').trim();
    if (!clean) continue;
    const key = process.platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    args.push('--add-dir', clean);
  }
  return args;
}

/**
 * Build verified `claude` CLI arguments matching `claude --help`.
 */
export function buildClaudeTurnArgs(params: {
  prompt: string;
  cwd: string;
  extraDirs?: string[];
  name?: string;
  cliSessionId?: string;
  isFollowUp: boolean;
  model?: string;
  effort?: ReasoningEffort;
  allowEdits: boolean;
  autoMode: boolean;
  outputFormat?: 'text' | 'json' | 'stream-json';
}): string[] {
  const validModel = sanitizeCliModelArg(params.model);
  const modelArgs = validModel ? ['--model', validModel] : [];
  const claudeSupportsEffort = !validModel || !/^claude-haiku-4-5/i.test(validModel);
  const effortArgs =
    params.effort && claudeSupportsEffort ? ['--effort', params.effort] : [];
  const permArgs = params.autoMode
    ? ['--permission-mode', 'auto', '--permission-prompts', 'none']
    : params.allowEdits
      ? ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']
      : ['--permission-prompts', 'none'];
  const dirArgs = buildAddDirArgs(params.cwd, params.extraDirs);
  const format = params.outputFormat || 'text';
  const formatArgs =
    format === 'stream-json'
      ? ['--output-format', 'stream-json', '--verbose', '--include-partial-messages']
      : ['--output-format', format];

  if (params.isFollowUp && params.cliSessionId) {
    return [
      '--resume',
      params.cliSessionId,
      ...dirArgs,
      ...modelArgs,
      ...effortArgs,
      ...permArgs,
      '-p',
      params.prompt,
      ...formatArgs,
    ];
  }

  const sessionArgs = isValidUuid(params.cliSessionId)
    ? ['--session-id', params.cliSessionId!]
    : [];
  const nameArgs = params.name?.trim() ? ['--name', params.name.trim()] : [];
  return [
    ...sessionArgs,
    ...nameArgs,
    ...dirArgs,
    ...modelArgs,
    ...effortArgs,
    ...permArgs,
    '-p',
    params.prompt,
    ...formatArgs,
  ];
}

export type ClaudeStreamEvent =
  | { kind: 'init'; sessionId?: string; model?: string }
  | { kind: 'text_delta'; text: string }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; output?: string }
  | { kind: 'assistant_text'; text: string; model?: string }
  | { kind: 'result'; text: string; sessionId?: string; isError: boolean };

function extractStreamResultText(content: unknown, maxChars = 2000): string | undefined {
  let raw = '';
  if (typeof content === 'string') {
    raw = content.trim();
  } else if (Array.isArray(content)) {
    raw = content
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
  }
  if (!raw) return undefined;
  return raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw;
}

/**
 * Parse one NDJSON line produced by `claude -p --output-format stream-json --verbose --include-partial-messages`.
 */
export function parseClaudeStreamLine(line: string): ClaudeStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return [];
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return [];
    obj = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const events: ClaudeStreamEvent[] = [];
  if (obj.type === 'system' && obj.subtype === 'init') {
    events.push({
      kind: 'init',
      sessionId: typeof obj.session_id === 'string' ? obj.session_id.trim() : undefined,
      model: typeof obj.model === 'string' ? obj.model.trim() : undefined,
    });
    return events;
  }

  if (obj.type === 'stream_event' && obj.event && typeof obj.event === 'object') {
    const inner = obj.event as Record<string, unknown>;
    const delta = inner.delta && typeof inner.delta === 'object'
      ? (inner.delta as Record<string, unknown>)
      : null;
    if (
      inner.type === 'content_block_delta' &&
      delta?.type === 'text_delta' &&
      typeof delta.text === 'string' &&
      delta.text.length > 0
    ) {
      events.push({ kind: 'text_delta', text: delta.text });
    }
    return events;
  }

  if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    const model = typeof msg.model === 'string' ? msg.model.trim() : undefined;
    const content = msg.content;
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const b = rawBlock as Record<string, unknown>;
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          events.push({
            kind: 'tool_use',
            id: typeof b.id === 'string' ? b.id : '',
            name: b.name,
            input: b.input,
          });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          texts.push(b.text);
        }
      }
      if (texts.length > 0) {
        events.push({ kind: 'assistant_text', text: texts.join('\n'), model });
      }
    }
    return events;
  }

  if (obj.type === 'user' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    if (Array.isArray(msg.content)) {
      for (const rawBlock of msg.content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const b = rawBlock as Record<string, unknown>;
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          const output = extractStreamResultText(b.content, 2000);
          events.push({
            kind: 'tool_result',
            toolUseId: b.tool_use_id,
            isError: b.is_error === true,
            ...(output !== undefined ? { output } : {}),
          });
        }
      }
    }
    return events;
  }

  if (obj.type === 'result') {
    events.push({
      kind: 'result',
      text: typeof obj.result === 'string' ? obj.result : '',
      sessionId: typeof obj.session_id === 'string' ? obj.session_id.trim() : undefined,
      isError: obj.is_error === true,
    });
  }

  return events;
}

/**
 * Build verified `agy` CLI arguments matching `agy --help` using official `--mode auto` / `--mode accept-edits`.
 */
export function buildAgyTurnArgs(params: {
  prompt: string;
  cwd: string;
  extraDirs?: string[];
  cliSessionId?: string;
  isFollowUp: boolean;
  model?: string;
  effort?: ReasoningEffort;
  allowEdits: boolean;
  autoMode: boolean;
  outputFormat?: 'text' | 'json' | 'stream-json';
  printTimeoutSec?: number;
}): string[] {
  const validModel = sanitizeCliModelArg(params.model);
  const agyModelAndEffortArgs = resolveAgyModelArgs(validModel, params.effort);
  const modeArgs = params.autoMode
    ? ['--mode', 'auto']
    : params.allowEdits
      ? ['--mode', 'accept-edits']
      : [];
  const dirArgs = buildAddDirArgs(params.cwd, params.extraDirs);
  const convArgs =
    params.isFollowUp && params.cliSessionId ? ['--conversation', params.cliSessionId] : [];
  const timeoutArgs =
    params.printTimeoutSec && params.printTimeoutSec > 0
      ? ['--print-timeout', `${Math.round(params.printTimeoutSec)}s`]
      : [];
  const format = params.outputFormat || 'json';

  return [
    ...dirArgs,
    ...convArgs,
    ...agyModelAndEffortArgs,
    ...modeArgs,
    ...timeoutArgs,
    '-p',
    params.prompt,
    '--output-format',
    format,
  ];
}

/**
 * Parse `agy -p ... --output-format json` stdout into `{ conversationId, response, status }`.
 * Handles optional non-JSON preamble cleanly and degrades gracefully to raw text.
 */
export function parseAgyJsonEnvelope(stdout: string): {
  conversationId?: string;
  response?: string;
  status?: string;
  parsed: boolean;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { parsed: false };

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const obj = JSON.parse(candidate);
      return obj && typeof obj === 'object' ? (obj as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(trimmed);
  if (!obj) {
    const startIdx = trimmed.indexOf('{');
    const endIdx = trimmed.lastIndexOf('}');
    if (startIdx >= 0 && endIdx > startIdx) {
      obj = tryParse(trimmed.slice(startIdx, endIdx + 1));
    }
  }
  if (!obj) {
    return { response: trimmed, parsed: false };
  }

  const conversationId =
    typeof obj.conversation_id === 'string' && obj.conversation_id.trim()
      ? obj.conversation_id.trim()
      : typeof obj.conversationId === 'string' && obj.conversationId.trim()
        ? obj.conversationId.trim()
        : undefined;
  const responseRaw =
    typeof obj.response === 'string'
      ? obj.response
      : typeof obj.result === 'string'
        ? obj.result
        : typeof obj.text === 'string'
          ? obj.text
          : '';
  const status = typeof obj.status === 'string' ? obj.status.trim() : undefined;

  return {
    conversationId,
    response: responseRaw.trim() || undefined,
    status,
    parsed: true,
  };
}

/**
 * Build verified `codex exec` arguments. Enforces Codex's rule that `--approve-for-me`
 * MUST NOT be combined with `--sandbox` or `-c sandbox_mode=...`, and places options before `resume`.
 */
export function buildCodexTurnArgs(params: {
  prompt: string;
  cwd: string;
  imagePaths?: string[];
  cliSessionId?: string;
  isFollowUp: boolean;
  model?: string;
  effort?: ReasoningEffort;
  allowEdits: boolean;
  autoMode: boolean;
}): string[] {
  const validModel = sanitizeCliModelArg(params.model);
  const modelArgs = validModel ? ['-m', validModel] : [];
  const effortArgs = params.effort
    ? ['-c', `model_reasoning_effort="${params.effort}"`]
    : [];
  const sandboxMode = params.allowEdits ? 'workspace-write' : 'read-only';
  const imageArgs = (params.imagePaths || [])
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => ['-i', p]);

  if (params.isFollowUp && params.cliSessionId) {
    if (params.autoMode) {
      return [
        'exec',
        '--approve-for-me',
        'resume',
        params.cliSessionId,
        '--json',
        '--skip-git-repo-check',
        ...modelArgs,
        ...effortArgs,
        params.prompt,
      ];
    }
    return [
      'exec',
      'resume',
      params.cliSessionId,
      '--json',
      '--skip-git-repo-check',
      '-c',
      `sandbox_mode="${sandboxMode}"`,
      ...modelArgs,
      ...effortArgs,
      params.prompt,
    ];
  }

  if (params.autoMode) {
    return [
      'exec',
      '--json',
      '--approve-for-me',
      '--skip-git-repo-check',
      '-C',
      params.cwd,
      ...imageArgs,
      ...modelArgs,
      ...effortArgs,
      params.prompt,
    ];
  }

  return [
    'exec',
    '--json',
    '--sandbox',
    sandboxMode,
    '--skip-git-repo-check',
    '-C',
    params.cwd,
    ...imageArgs,
    ...modelArgs,
    ...effortArgs,
    params.prompt,
  ];
}
