import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentProvider,
  HistoricalContextDigest,
  HistoricalConversationSummary,
  HistoryQueryParams,
  HistoryQueryResult,
} from '../../shared/types.js';
import {
  normalizeFileUri,
  normalizeWorkspacePath,
  readFileHead,
  readFileTail,
  repoNameFromPath,
  safeIso,
  truncate,
} from './helpers.js';
import { AGY_DATA_DIR, getAgyBin, parseWorkspaceUri } from './geminiAdapter.js';
import { CLAUDE_HOME, extractTextFromClaudeContent, findClaudeTranscript } from './claudeAdapter.js';
import { CODEX_HOME } from './codexAdapter.js';

const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);

interface ClaudeHistoryCacheEntry {
  mtimeMs: number;
  size: number;
  record: HistoricalConversationSummary;
}

const claudeSummaryCache = new Map<string, ClaudeHistoryCacheEntry>();

export function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/["*^():\\/-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' AND ');
}

function normalizePathCompare(p: string): string {
  return p.replace(/[\\/]+$/, '').toLowerCase();
}

export function queryGeminiHistory(
  params: HistoryQueryParams,
  agyDataDir = AGY_DATA_DIR
): {
  items: HistoricalConversationSummary[];
  total: number;
  available: boolean;
  detail?: string;
} {
  const dbPath = path.join(agyDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) {
    return { items: [], total: 0, available: false, detail: `No Antigravity DB at ${dbPath}` };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500;');
    const includeSubagents = Boolean(params.includeSubagents) ? 1 : 0;
    const includeKilled = Boolean(params.includeKilled) ? 1 : 0;
    const parentRawId = (params.parentRawId || '').trim();
    const cwdFilter = params.cwd ? normalizePathCompare(params.cwd) : '';
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));
    const offset = Math.max(0, params.offset ?? 0);
    const agyInstalled = Boolean(getAgyBin());

    const rawQ = (params.q || '').trim();
    const ftsQuery = rawQ ? sanitizeFtsQuery(rawQ) : '';

    interface RawAgyRow {
      conversation_id: string;
      title: string;
      preview: string;
      step_count: number;
      last_modified_time: string;
      workspace_uris: string;
      status: string;
      source: string;
      project_id: string;
      agent_name: string;
      parent_conversation_id: string;
      nesting_depth: number;
      killed: number;
      last_user_input_time: string;
    }

    let rows: RawAgyRow[] = [];
    let total = 0;

    if (ftsQuery) {
      try {
        const ftsMatches = db
          .prepare(
            `SELECT DISTINCT conversation_id
             FROM conversations_fts
             WHERE conversations_fts MATCH ?`
          )
          .all(ftsQuery) as Array<{ conversation_id: string }>;

        if (ftsMatches.length > 0) {
          const allMatchedIds = new Set(ftsMatches.map((m) => m.conversation_id));
          const allRows = db
            .prepare(
              `SELECT conversation_id, title, preview, step_count, last_modified_time,
                      workspace_uris, status, source, project_id, agent_name,
                      parent_conversation_id, nesting_depth, killed, last_user_input_time
               FROM conversation_summaries
               WHERE (? = 1 OR killed = 0)
                 AND (? = 1 OR (parent_conversation_id = '' OR parent_conversation_id IS NULL))
                 AND (? = '' OR parent_conversation_id = ?)
               ORDER BY last_modified_time DESC`
            )
            .all(includeKilled, includeSubagents, parentRawId, parentRawId) as unknown as RawAgyRow[];
          const filtered = allRows.filter((r) => allMatchedIds.has(r.conversation_id));
          total = filtered.length;
          rows = filtered.slice(offset, offset + limit);
        }
      } catch {
        // Fallback to LIKE below
      }
    }

    if (!ftsQuery || (rows.length === 0 && total === 0 && rawQ)) {
      const likePattern = rawQ ? `%${rawQ}%` : '';
      const countRow = db
        .prepare(
          `SELECT COUNT(*) as cnt
           FROM conversation_summaries
           WHERE (? = 1 OR killed = 0)
             AND (? = 1 OR (parent_conversation_id = '' OR parent_conversation_id IS NULL))
             AND (? = '' OR parent_conversation_id = ?)
             AND (? = '' OR title LIKE ? OR preview LIKE ? OR workspace_uris LIKE ? OR agent_name LIKE ?)`
        )
        .get(
          includeKilled,
          includeSubagents,
          parentRawId,
          parentRawId,
          likePattern,
          likePattern,
          likePattern,
          likePattern,
          likePattern
        ) as { cnt: number };
      total = Number(countRow?.cnt || 0);

      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, status, source, project_id, agent_name,
                  parent_conversation_id, nesting_depth, killed, last_user_input_time
           FROM conversation_summaries
           WHERE (? = 1 OR killed = 0)
             AND (? = 1 OR (parent_conversation_id = '' OR parent_conversation_id IS NULL))
             AND (? = '' OR parent_conversation_id = ?)
             AND (? = '' OR title LIKE ? OR preview LIKE ? OR workspace_uris LIKE ? OR agent_name LIKE ?)
           ORDER BY last_modified_time DESC
           LIMIT ? OFFSET ?`
        )
        .all(
          includeKilled,
          includeSubagents,
          parentRawId,
          parentRawId,
          likePattern,
          likePattern,
          likePattern,
          likePattern,
          likePattern,
          limit,
          offset
        ) as unknown as RawAgyRow[];
    }

    const subCountRows = db
      .prepare(
        `SELECT parent_conversation_id, COUNT(*) as cnt
         FROM conversation_summaries
         WHERE parent_conversation_id != '' AND parent_conversation_id IS NOT NULL AND killed = 0
         GROUP BY parent_conversation_id`
      )
      .all() as Array<{ parent_conversation_id: string; cnt: number }>;
    const subCounts = new Map<string, number>();
    for (const sc of subCountRows) {
      subCounts.set(sc.parent_conversation_id, Number(sc.cnt || 0));
    }

    const items: HistoricalConversationSummary[] = [];
    for (const row of rows) {
      const updatedIso = safeIso(row.last_modified_time);
      const updatedMs = new Date(updatedIso).getTime();
      if (!Number.isFinite(updatedMs) || updatedMs < MIN_VALID_EPOCH_MS) continue;
      const cwd = normalizeWorkspacePath(parseWorkspaceUri(row.workspace_uris));
      if (cwdFilter && !normalizePathCompare(cwd).includes(cwdFilter)) continue;

      const parentId = (row.parent_conversation_id || '').trim();
      const depth =
        typeof row.nesting_depth === 'number' && row.nesting_depth > 0
          ? row.nesting_depth
          : parentId
            ? 1
            : 0;
      const isSubagent = Boolean(parentId) || depth > 0;
      const title =
        (row.title || '').trim() ||
        (row.agent_name ? `${row.agent_name} subagent` : '') ||
        truncate(row.preview || '', 64) ||
        `antigravity-${row.conversation_id.slice(0, 8)}`;

      items.push({
        id: `gemini:${row.conversation_id}`,
        rawId: row.conversation_id,
        provider: 'gemini',
        title: truncate(title, 100),
        preview: truncate(row.preview || title, 220),
        agentName: row.agent_name || undefined,
        cwd,
        repoName: repoNameFromPath(cwd),
        projectId: row.project_id || undefined,
        status: row.status || undefined,
        source: row.source || undefined,
        updatedAt: updatedIso,
        lastUserInputAt: row.last_user_input_time ? safeIso(row.last_user_input_time) : undefined,
        stepCount: row.step_count,
        nestingDepth: depth,
        parentRawId: parentId || undefined,
        subagentCount: subCounts.get(row.conversation_id) || 0,
        killed: Boolean(row.killed),
        resumable: agyInstalled && !isSubagent,
        quotaMode: 'local-read-only',
      });
    }

    return { items, total, available: true };
  } catch (err) {
    return {
      items: [],
      total: 0,
      available: false,
      detail: err instanceof Error ? truncate(err.message, 120) : 'Antigravity history query failed',
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function summarizeClaudeJsonlBounded(
  filePath: string,
  sessionId: string,
  fallbackCwd = ''
): HistoricalConversationSummary | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const cached = claudeSummaryCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.record;
  }

  const head = readFileHead(filePath, 32 * 1024) || '';
  const tail = stat.size > 32 * 1024 ? readFileTail(filePath, 128 * 1024) || '' : '';
  const combinedLines = `${head}\n${tail}`.split('\n');

  let title = '';
  let preview = '';
  let cwd = normalizeWorkspacePath(fallbackCwd);
  let model: string | undefined;
  let updatedAt = stat.mtime.toISOString();
  let firstPrompt = '';
  let lastPrompt = '';

  for (const line of combinedLines) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof ev.cwd === 'string' && ev.cwd.trim()) {
      cwd = normalizeWorkspacePath(ev.cwd);
    }
    if (typeof ev.timestamp === 'string') {
      const iso = safeIso(ev.timestamp);
      if (new Date(iso).getTime() >= MIN_VALID_EPOCH_MS) {
        updatedAt = iso;
      }
    }
    if (ev.type === 'ai-title' && typeof ev.aiTitle === 'string' && ev.aiTitle.trim()) {
      title = ev.aiTitle.trim();
    } else if (ev.type === 'last-prompt' && typeof ev.lastPrompt === 'string' && ev.lastPrompt.trim()) {
      lastPrompt = ev.lastPrompt.trim();
    } else if (ev.type === 'user' && !ev.isMeta && !ev.isSidechain) {
      const msg = ev.message as Record<string, unknown> | undefined;
      const { text } = extractTextFromClaudeContent(msg?.content);
      const trimmed = text.trim();
      if (
        trimmed &&
        !trimmed.startsWith('<command-') &&
        !trimmed.startsWith('<task-notification>') &&
        !trimmed.startsWith('<system-reminder>')
      ) {
        if (!firstPrompt) firstPrompt = trimmed;
        preview = trimmed;
      }
    } else if (ev.type === 'assistant' && !ev.isSidechain) {
      const msg = ev.message as Record<string, unknown> | undefined;
      if (typeof msg?.model === 'string') {
        model = msg.model;
      }
    }
  }

  const subagentsDir = path.join(path.dirname(filePath), sessionId, 'subagents');
  let subagentCount = 0;
  if (fs.existsSync(subagentsDir)) {
    try {
      subagentCount = fs
        .readdirSync(subagentsDir)
        .filter((f) => f.endsWith('.meta.json')).length;
    } catch {
      // ignore
    }
  }

  const effectiveTitle = title || truncate(firstPrompt || lastPrompt || `claude-${sessionId.slice(0, 8)}`, 96);
  const effectivePreview = truncate(lastPrompt || preview || firstPrompt || effectiveTitle, 220);

  const record: HistoricalConversationSummary = {
    id: `claude:${sessionId}`,
    rawId: sessionId,
    provider: 'claude',
    title: truncate(effectiveTitle, 100),
    preview: effectivePreview,
    cwd,
    repoName: repoNameFromPath(cwd),
    updatedAt,
    nestingDepth: 0,
    subagentCount,
    model,
    resumable: true,
    quotaMode: 'local-read-only',
  };

  if (claudeSummaryCache.size > 400) {
    const firstKey = claudeSummaryCache.keys().next().value;
    if (firstKey) claudeSummaryCache.delete(firstKey);
  }
  claudeSummaryCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    record,
  });

  return record;
}

export function queryClaudeHistory(
  params: HistoryQueryParams,
  claudeHome = CLAUDE_HOME
): {
  items: HistoricalConversationSummary[];
  total: number;
  available: boolean;
  detail?: string;
} {
  const projectsDir = path.join(claudeHome, 'projects');
  if (!fs.existsSync(projectsDir)) {
    return { items: [], total: 0, available: false, detail: `No Claude projects dir at ${projectsDir}` };
  }

  const candidates: Array<{ filePath: string; sessionId: string; mtimeMs: number }> = [];
  try {
    const projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
    for (const pEntry of projectEntries) {
      if (!pEntry.isDirectory()) continue;
      if (pEntry.name.includes('observer-sessions') || pEntry.name.includes('.claude-mem')) continue;
      const projPath = path.join(projectsDir, pEntry.name);
      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(projPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const sessionId = f.name.slice(0, -'.jsonl'.length);
        const full = path.join(projPath, f.name);
        try {
          const stat = fs.statSync(full);
          candidates.push({ filePath: full, sessionId, mtimeMs: stat.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    return {
      items: [],
      total: 0,
      available: false,
      detail: err instanceof Error ? truncate(err.message, 120) : 'Claude history scan failed',
    };
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const rawQ = (params.q || '').trim().toLowerCase();
  const cwdFilter = params.cwd ? normalizePathCompare(params.cwd) : '';
  const limit = Math.min(100, Math.max(1, params.limit ?? 25));
  const offset = Math.max(0, params.offset ?? 0);

  // Bound full scan to 120 newest sessions for snappy local recall
  const boundedCandidates = candidates.slice(0, 120);
  const matched: HistoricalConversationSummary[] = [];

  for (const cand of boundedCandidates) {
    const summary = summarizeClaudeJsonlBounded(cand.filePath, cand.sessionId);
    if (!summary) continue;
    if (cwdFilter && !normalizePathCompare(summary.cwd).includes(cwdFilter)) continue;
    if (rawQ) {
      const hay = `${summary.title} ${summary.preview} ${summary.cwd} ${summary.repoName} ${summary.rawId}`.toLowerCase();
      if (!hay.includes(rawQ)) continue;
    }
    matched.push(summary);
  }

  return {
    items: matched.slice(offset, offset + limit),
    total: matched.length,
    available: true,
  };
}

export function queryCodexHistory(
  params: HistoryQueryParams,
  codexHome = CODEX_HOME
): {
  items: HistoricalConversationSummary[];
  total: number;
  available: boolean;
  detail?: string;
} {
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) {
    return { items: [], total: 0, available: false, detail: `No Codex DB at ${dbPath}` };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rawQ = (params.q || '').trim();
    const likeQ = rawQ ? `%${rawQ}%` : '';
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));
    const offset = Math.max(0, params.offset ?? 0);
    const cwdFilter = params.cwd ? normalizePathCompare(params.cwd) : '';

    const rows = db
      .prepare(
        `SELECT id, name, title, cwd, updated_at_ms, model, first_user_message
         FROM threads
         WHERE archived = 0
           AND (? = '' OR name LIKE ? OR title LIKE ? OR first_user_message LIKE ? OR cwd LIKE ?)
         ORDER BY updated_at_ms DESC`
      )
      .all(likeQ, likeQ, likeQ, likeQ, likeQ) as Array<{
      id: string;
      name: string | null;
      title: string | null;
      cwd: string | null;
      updated_at_ms: number | null;
      model: string | null;
      first_user_message: string | null;
    }>;

    const filtered = rows.filter((r) => {
      if (!cwdFilter) return true;
      return normalizePathCompare(r.cwd || '').includes(cwdFilter);
    });

    const items: HistoricalConversationSummary[] = filtered
      .slice(offset, offset + limit)
      .map((r) => {
        const cwd = normalizeWorkspacePath(r.cwd || '');
        const title = (r.name || r.title || '').trim() || truncate(r.first_user_message || '', 80) || `codex-${r.id.slice(0, 8)}`;
        return {
          id: `codex:${r.id}`,
          rawId: r.id,
          provider: 'codex',
          title: truncate(title, 100),
          preview: truncate(r.first_user_message || title, 220),
          cwd,
          repoName: repoNameFromPath(cwd),
          updatedAt: safeIso(r.updated_at_ms || 0),
          nestingDepth: 0,
          subagentCount: 0,
          model: r.model || undefined,
          resumable: true,
          quotaMode: 'local-read-only',
        };
      });

    return { items, total: filtered.length, available: true };
  } catch (err) {
    return {
      items: [],
      total: 0,
      available: false,
      detail: err instanceof Error ? truncate(err.message, 120) : 'Codex history query failed',
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function searchHistoricalConversations(
  params: HistoryQueryParams = {}
): Promise<HistoryQueryResult> {
  const provider = params.provider || 'all';
  const limit = Math.min(100, Math.max(1, params.limit ?? 25));
  const offset = Math.max(0, params.offset ?? 0);

  const geminiRes =
    provider === 'all' || provider === 'gemini'
      ? queryGeminiHistory({ ...params, limit: limit + offset, offset: 0 })
      : { items: [], total: 0, available: true };

  const claudeRes =
    provider === 'all' || provider === 'claude'
      ? queryClaudeHistory({ ...params, limit: limit + offset, offset: 0 })
      : { items: [], total: 0, available: true };

  const codexRes =
    provider === 'all' || provider === 'codex'
      ? queryCodexHistory({ ...params, limit: limit + offset, offset: 0 })
      : { items: [], total: 0, available: true };

  const merged = [...geminiRes.items, ...claudeRes.items, ...codexRes.items].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );

  const total = geminiRes.total + claudeRes.total + codexRes.total;
  const page = merged.slice(offset, offset + limit);

  return {
    items: page,
    total,
    hasMore: offset + page.length < total,
    sources: {
      gemini: { available: geminiRes.available, total: geminiRes.total, detail: geminiRes.detail },
      claude: { available: claudeRes.available, total: claudeRes.total, detail: claudeRes.detail },
      codex: { available: codexRes.available, total: codexRes.total, detail: codexRes.detail },
    },
  };
}

/**
 * Deterministic extractive local summary (0 LLM tokens, account-agnostic).
 */
export function summarizeHistoricalConversation(
  provider: AgentProvider,
  rawId: string,
  opts?: { agyDataDir?: string; claudeHome?: string }
): HistoricalContextDigest | null {
  if (provider === 'gemini') {
    const agyDir = opts?.agyDataDir || AGY_DATA_DIR;
    const dbPath = path.join(agyDir, 'conversation_summaries.db');
    let title = `Antigravity ${rawId.slice(0, 8)}`;
    let cwd = '';
    let updatedAt = new Date().toISOString();
    let preview = '';
    const subagents: HistoricalContextDigest['subagents'] = [];

    if (fs.existsSync(dbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 1500;');
        const row = db
          .prepare(
            `SELECT title, preview, last_modified_time, workspace_uris
             FROM conversation_summaries
             WHERE conversation_id = ?`
          )
          .get(rawId) as
          | { title?: string; preview?: string; last_modified_time?: string; workspace_uris?: string }
          | undefined;
        if (row) {
          title = (row.title || '').trim() || title;
          preview = (row.preview || '').trim();
          cwd = row.workspace_uris ? parseWorkspaceUri(row.workspace_uris) : '';
          if (row.last_modified_time) updatedAt = safeIso(row.last_modified_time);
        }

        const childRows = db
          .prepare(
            `SELECT conversation_id, title, preview, agent_name, last_modified_time
             FROM conversation_summaries
             WHERE parent_conversation_id = ? AND killed = 0
             ORDER BY last_modified_time DESC
             LIMIT 12`
          )
          .all(rawId) as Array<{
          conversation_id: string;
          title?: string;
          preview?: string;
          agent_name?: string;
          last_modified_time?: string;
        }>;
        for (const ch of childRows) {
          subagents.push({
            id: `gemini:${ch.conversation_id}`,
            rawId: ch.conversation_id,
            agentType: ch.agent_name || undefined,
            summary: truncate(ch.title || ch.preview || ch.agent_name || 'Subagent run', 160),
            updatedAt: safeIso(ch.last_modified_time),
          });
        }
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    const transcriptPath = path.join(
      agyDir,
      'brain',
      rawId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    const tail = readFileTail(transcriptPath, 196 * 1024) || '';
    const userPrompts: string[] = [];
    const assistantOutputs: string[] = [];
    const toolSet = new Set<string>();

    for (const line of tail.split('\n')) {
      if (!line.trim()) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const evType = String(ev.type || '').toUpperCase();
      if (evType === 'USER_INPUT' && typeof ev.content === 'string' && ev.content.trim()) {
        userPrompts.push(truncate(ev.content, 280));
      } else if (evType === 'PLANNER_RESPONSE') {
        if (Array.isArray(ev.tool_calls)) {
          for (const tc of ev.tool_calls) {
            if (tc && typeof tc === 'object' && typeof (tc as Record<string, unknown>).name === 'string') {
              toolSet.add(String((tc as Record<string, unknown>).name));
            }
          }
        }
        if (typeof ev.content === 'string' && ev.content.trim()) {
          assistantOutputs.push(truncate(ev.content, 360));
        }
      }
    }

    if (assistantOutputs.length === 0 && preview) {
      assistantOutputs.push(truncate(preview, 360));
    }

    const digestLines = [
      `### Historical Session: ${title} (Antigravity \`${rawId}\`)`,
      cwd ? `- **Workspace:** ${cwd}` : '',
      `- **Updated:** ${updatedAt}`,
      userPrompts.length > 0 ? `- **Recent User Prompts:**\n${userPrompts.slice(-4).map((p) => `  - ${p}`).join('\n')}` : '',
      assistantOutputs.length > 0
        ? `- **Latest Outcomes:**\n${assistantOutputs.slice(-3).map((o) => `  - ${o}`).join('\n')}`
        : '',
      toolSet.size > 0 ? `- **Tools Used:** ${Array.from(toolSet).slice(0, 12).join(', ')}` : '',
      subagents.length > 0
        ? `- **Child Subagents (${subagents.length}):**\n${subagents.map((s) => `  - [${s.agentType || 'subagent'}] ${s.summary}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      id: `gemini:${rawId}`,
      rawId,
      provider: 'gemini',
      title,
      cwd,
      updatedAt,
      userPrompts: userPrompts.slice(-5),
      assistantOutputs: assistantOutputs.slice(-4),
      touchedFilesOrTools: Array.from(toolSet).slice(0, 16),
      subagents,
      digestMarkdown: truncate(digestLines, 4000),
      quotaMode: 'local-read-only',
    };
  }

  if (provider === 'claude') {
    const claudeHome = opts?.claudeHome || CLAUDE_HOME;
    const found = findClaudeTranscript(rawId);
    if (!found) {
      return null;
    }
    const summary = summarizeClaudeJsonlBounded(found.transcriptFile, rawId);
    const tail = readFileTail(found.transcriptFile, 196 * 1024) || '';
    const userPrompts: string[] = [];
    const assistantOutputs: string[] = [];
    const toolSet = new Set<string>();

    for (const line of tail.split('\n')) {
      if (!line.trim()) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.isSidechain) continue;
      if (ev.type === 'user' && !ev.isMeta) {
        const msg = ev.message as Record<string, unknown> | undefined;
        const { text } = extractTextFromClaudeContent(msg?.content);
        const cleaned = text.trim();
        if (cleaned && !cleaned.startsWith('<command-') && !cleaned.startsWith('<system-reminder>')) {
          userPrompts.push(truncate(cleaned, 280));
        }
      } else if (ev.type === 'assistant') {
        const msg = ev.message as Record<string, unknown> | undefined;
        const { text, tools } = extractTextFromClaudeContent(msg?.content);
        for (const t of tools) toolSet.add(t);
        if (text.trim()) assistantOutputs.push(truncate(text, 360));
      }
    }

    const subagents: HistoricalContextDigest['subagents'] = [];
    const subDir = path.join(found.projectDir, rawId, 'subagents');
    if (fs.existsSync(subDir)) {
      try {
        for (const f of fs.readdirSync(subDir)) {
          if (!f.endsWith('.meta.json')) continue;
          const agentId = f.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(subDir, f), 'utf8')) as {
              agentType?: string;
              description?: string;
            };
            subagents.push({
              id: `claude:${rawId}:subagent:${agentId}`,
              rawId: `${rawId}:${agentId}`,
              agentType: meta.agentType || 'subagent',
              summary: truncate(meta.description || agentId, 160),
              updatedAt: summary?.updatedAt || new Date().toISOString(),
            });
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    const title = summary?.title || `Claude ${rawId.slice(0, 8)}`;
    const cwd = summary?.cwd || '';
    const updatedAt = summary?.updatedAt || new Date().toISOString();
    const digestLines = [
      `### Historical Session: ${title} (Claude Code \`${rawId}\`)`,
      cwd ? `- **Workspace:** ${cwd}` : '',
      `- **Updated:** ${updatedAt}`,
      userPrompts.length > 0 ? `- **Recent Prompts:**\n${userPrompts.slice(-4).map((p) => `  - ${p}`).join('\n')}` : '',
      assistantOutputs.length > 0
        ? `- **Latest Outcomes:**\n${assistantOutputs.slice(-3).map((o) => `  - ${o}`).join('\n')}`
        : '',
      toolSet.size > 0 ? `- **Tools & Files:** ${Array.from(toolSet).slice(0, 12).join(', ')}` : '',
      subagents.length > 0
        ? `- **Subagents (${subagents.length}):**\n${subagents.map((s) => `  - [${s.agentType || 'subagent'}] ${s.summary}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      id: `claude:${rawId}`,
      rawId,
      provider: 'claude',
      title,
      cwd,
      updatedAt,
      userPrompts: userPrompts.slice(-5),
      assistantOutputs: assistantOutputs.slice(-4),
      touchedFilesOrTools: Array.from(toolSet).slice(0, 16),
      subagents,
      digestMarkdown: truncate(digestLines, 4000),
      quotaMode: 'local-read-only',
    };
  }

  // Codex fallback
  const codex = queryCodexHistory({ limit: 50 }).items.find((item) => item.rawId === rawId);
  if (!codex) return null;
  return {
    id: codex.id,
    rawId: codex.rawId,
    provider: 'codex',
    title: codex.title,
    cwd: codex.cwd,
    updatedAt: codex.updatedAt,
    userPrompts: [codex.preview],
    assistantOutputs: [],
    touchedFilesOrTools: [],
    subagents: [],
    digestMarkdown: `### Historical Session: ${codex.title} (Codex \`${rawId}\`)\n- **Workspace:** ${codex.cwd}\n- **Preview:** ${codex.preview}`,
    quotaMode: 'local-read-only',
  };
}

export function normalizeHistoryPath(uriOrPath: string): string {
  return uriOrPath.startsWith('file://') ? normalizeFileUri(uriOrPath) : uriOrPath;
}
