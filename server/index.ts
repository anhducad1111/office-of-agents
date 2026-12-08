#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  AgentProvider,
  DelegateTaskRequest,
  DispatchRequest,
  MeetingMode,
  MeetingRoleSpec,
  ReasoningEffort,
  ResumeMiddleRequest,
  SeniorSlot,
  ServerWsEvent,
  SpawnAgentRequest,
  TaskStatus,
} from '../shared/types.js';
import {
  buildPairedUiUrl,
  isAllowedBridgeOrigin,
  isAuthorizedBridgeRequest,
  parseBridgeCliArgs,
} from './bridgeAuth.js';
import { checkAllProvidersHealth, discoverProviderModels } from './discovery/modelCatalog.js';
import { normalizeWorkspacePath } from './discovery/helpers.js';
import { startLiveDiscoveryWatcher } from './discovery/liveWatcher.js';
import { loadAgentTraceDetails } from './discovery/traceInspector.js';
import {
  createLsConversation,
  getLsConnectionInfo,
  listLsConversations,
} from './orchestrator/agyConversationService.js';
import { MeetingAlreadyActiveError, RoomStore } from './scrum/roomStore.js';
import { resolveSafeUploadPath, saveUploadedImage } from './uploads.js';

const cli = parseBridgeCliArgs(process.argv.slice(2), process.env);
const PORT = cli.port;
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 2500);

const app = express();

// Strict CORS + Chrome Private Network Access (PNA) headers so a Vercel HTTPS frontend
// can securely talk directly to http://127.0.0.1:4310 with zero cloud server in between.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedBridgeOrigin(origin, cli.extraOrigins)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: '15mb' }));

const store = new RoomStore();
const liveWatcher = startLiveDiscoveryWatcher(() => {
  store.refreshDiscovery().catch(() => {
    // non-fatal watcher refresh failure
  });
});

// Lightweight public health probe (exposes no session or path data when token auth is enabled)
app.get('/api/health', (req, res) => {
  const authorized = isAuthorizedBridgeRequest(cli.token, req);
  if (cli.token && !authorized) {
    res.json({
      ok: true,
      bridgeMode: cli.bridgeMode,
      requiresToken: true,
      authorized: false,
    });
    return;
  }
  const snap = store.getSnapshot();
  res.json({
    ok: true,
    bridgeMode: cli.bridgeMode,
    requiresToken: Boolean(cli.token),
    authorized: true,
    liveWatch: liveWatcher.active,
    cwd: normalizeWorkspacePath(process.cwd()),
    agents: snap.agents.length,
    health: snap.health,
  });
});

// Enforce pairing token auth on all other /api/* endpoints when enabled
app.use('/api', (req, res, next) => {
  if (!isAuthorizedBridgeRequest(cli.token, req)) {
    res.status(401).json({
      ok: false,
      code: 'bridge_unauthorized',
      detail: 'Valid local bridge pairing token is required.',
    });
    return;
  }
  next();
});

// REST Endpoints

app.get('/api/snapshot', (_req, res) => {
  res.json(store.getSnapshot());
});

app.post('/api/refresh', async (_req, res) => {
  const snap = await store.refreshDiscovery();
  res.json(snap);
});

// Local Workspace Folder Helpers (protected by /api bridge token auth)
app.post('/api/system/ensure-folder', (req, res) => {
  const body = (req.body || {}) as { path?: string; createIfMissing?: boolean };
  const raw = (body.path || '').trim();
  if (!raw) {
    res.status(400).json({ ok: false, detail: 'Folder path is required' });
    return;
  }
  const expanded =
    raw === '~'
      ? os.homedir()
      : raw.startsWith('~/') || raw.startsWith('~\\')
        ? path.join(os.homedir(), raw.slice(2))
        : raw;
  const resolved = normalizeWorkspacePath(path.resolve(expanded));
  try {
    if (fs.existsSync(resolved)) {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        res.status(400).json({ ok: false, detail: `Path exists but is not a directory: ${resolved}` });
        return;
      }
      res.json({ ok: true, path: resolved, created: false });
      return;
    }
    if (!body.createIfMissing) {
      res.status(404).json({
        ok: false,
        code: 'folder_not_found',
        detail: `Folder does not exist yet: ${resolved}. Enable "Create if new" to create it.`,
      });
      return;
    }
    fs.mkdirSync(resolved, { recursive: true });
    res.status(201).json({ ok: true, path: resolved, created: true });
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Could not access or create folder',
    });
  }
});

app.post('/api/system/pick-folder', (_req, res) => {
  if (process.platform !== 'darwin') {
    res.status(400).json({
      ok: false,
      detail: 'Native folder picker is supported on macOS; enter or paste a folder path directly.',
    });
    return;
  }
  execFile(
    'osascript',
    ['-e', 'POSIX path of (choose folder with prompt "Select working directory for Office of Agents")'],
    { timeout: 60_000 },
    (err, stdout) => {
      if (err) {
        const msg = String(err.message || '');
        if (msg.includes('-128') || msg.toLowerCase().includes('canceled')) {
          res.json({ ok: false, canceled: true });
          return;
        }
        res.status(500).json({ ok: false, detail: 'Could not open macOS folder picker' });
        return;
      }
      const picked = stdout.trim().replace(/\/+$/, '') || '/';
      res.json({ ok: true, path: picked });
    }
  );
});

app.get('/api/providers/models', async (req, res) => {
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    const catalog = await discoverProviderModels(forceRefresh);
    res.json(catalog);
  } catch (err) {
    res.status(500).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to discover provider models',
    });
  }
});

app.get('/api/providers/health', async (req, res) => {
  const forceRefresh = req.query.refresh !== '0' && req.query.refresh !== 'false';
  try {
    const report = await checkAllProvidersHealth(forceRefresh);
    res.json(report);
  } catch (err) {
    res.status(500).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to run CLI healthcheck',
    });
  }
});

app.post('/api/agents/dispatch', async (req, res) => {
  const body = req.body as Partial<DispatchRequest>;
  if (!body.agentId || !body.message?.trim()) {
    res.status(400).json({ ok: false, detail: 'agentId and message are required' });
    return;
  }
  const result = await store.dispatchMessage({
    agentId: body.agentId,
    message: body.message.trim(),
    dryRun: Boolean(body.dryRun),
    expectReply: body.expectReply,
    waitSeconds: body.waitSeconds,
  });
  res.json(result);
});

app.post('/api/agents/spawn', async (req, res) => {
  const body = req.body as Partial<SpawnAgentRequest>;
  if (!body.provider) {
    res.status(400).json({ ok: false, detail: 'provider is required' });
    return;
  }
  const launchMode = body.launchMode || 'managed';
  if (launchMode === 'terminal') {
    const out = await store.launchTerminalSession({
      provider: body.provider,
      name: body.name || '',
      role: body.role || 'Engineer',
      cwd: body.cwd || process.cwd(),
      prompt: (body.prompt || '').trim(),
      model: body.model,
      launchMode: 'terminal',
    });
    res.status(out.ok ? 201 : 400).json(out);
    return;
  }
  if (!body.prompt?.trim()) {
    res.status(400).json({ ok: false, detail: 'prompt is required for managed sessions' });
    return;
  }
  const agent = store.spawnManagedAgent({
    provider: body.provider,
    name: (body.name || '').trim(),
    role: body.role || 'Specialist',
    cwd: body.cwd || process.cwd(),
    prompt: body.prompt.trim(),
    model: body.model,
    effort: body.effort,
    persona: body.persona,
    launchMode: 'managed',
    allowEdits: Boolean(body.allowEdits),
    autoMode: Boolean(body.autoMode),
  });
  res.status(201).json({ ok: true, agent });
});

app.patch('/api/agents/:id', (req, res) => {
  const body = req.body as { name?: string; role?: string };
  const agentId = decodeURIComponent(req.params.id);
  const updated = store.renameAgent(agentId, body.name ?? '', body.role);
  res.json({ ok: true, agent: updated });
});

app.post('/api/agents/:id/allow-edits', (req, res) => {
  const body = (req.body || {}) as { allowEdits?: boolean };
  const ok = store.setAgentAllowEdits(decodeURIComponent(req.params.id), Boolean(body.allowEdits));
  res.status(ok ? 200 : 404).json({ ok, allowEdits: Boolean(body.allowEdits) });
});

app.post('/api/agents/:id/auto-mode', (req, res) => {
  const body = (req.body || {}) as { autoMode?: boolean };
  const ok = store.setAgentAutoMode(decodeURIComponent(req.params.id), Boolean(body.autoMode));
  res.status(ok ? 200 : 404).json({ ok, autoMode: Boolean(body.autoMode) });
});

app.post('/api/agents/:id/stop', (req, res) => {
  const ok = store.stopManagedAgent(decodeURIComponent(req.params.id));
  res.json({ ok });
});

app.post('/api/agents/restore-dismissed', (_req, res) => {
  const restored = store.restoreDismissedAgents();
  res.json({ ok: true, restored });
});

app.post('/api/agents/dismiss-resting', (_req, res) => {
  const dismissed = store.dismissAllRestingAgents();
  res.json({ ok: true, dismissed });
});

app.delete('/api/agents/:id', (req, res) => {
  const ok = store.removeManagedAgent(decodeURIComponent(req.params.id));
  res.json({ ok });
});

// Meeting Room & Scrum API
app.post('/api/meeting/start', (req, res) => {
  const body = req.body as {
    mode?: MeetingMode;
    topic?: string;
    agenda?: string;
    cwd?: string;
    roles?: MeetingRoleSpec[];
    participantIds?: string[];
    roleAssignments?: Record<string, string>;
    autoStartRound?: boolean;
    dryRun?: boolean;
  };
  try {
    const meeting = store.startMeeting({
      mode: body.mode || 'planning',
      topic: body.topic || 'Engineering Solution Meeting',
      agenda: body.agenda || '',
      cwd: body.cwd,
      roles: Array.isArray(body.roles) ? body.roles : undefined,
      participantIds: Array.isArray(body.participantIds) ? body.participantIds : [],
      roleAssignments: body.roleAssignments || {},
      autoStartRound: body.autoStartRound,
      dryRun: Boolean(body.dryRun),
    });
    res.json({ ok: true, meeting });
  } catch (err) {
    if (err instanceof MeetingAlreadyActiveError) {
      res.status(409).json({ ok: false, code: 'meeting_already_active', detail: err.message });
      return;
    }
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to start meeting',
    });
  }
});

app.post('/api/meeting/resume', (req, res) => {
  const body = req.body as { meetingId?: string };
  if (!body.meetingId?.trim()) {
    res.status(400).json({ ok: false, detail: 'meetingId is required' });
    return;
  }
  try {
    const meeting = store.resumeMeeting(body.meetingId.trim());
    res.json({ ok: true, meeting });
  } catch (err) {
    if (err instanceof MeetingAlreadyActiveError) {
      res.status(409).json({ ok: false, code: 'meeting_already_active', detail: err.message });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Failed to resume meeting';
    const status = msg.includes('not found') ? 404 : 400;
    res.status(status).json({ ok: false, detail: msg });
  }
});

app.get('/api/meeting/conclusion-draft', (_req, res) => {
  res.json({
    ok: true,
    draft: store.generateMeetingConclusionDraft(),
    plannedActions: store.generateMeetingPlannedActions(),
  });
});

app.patch('/api/meeting/participants', (req, res) => {
  const body = req.body as { participantIds?: string[] };
  const meeting = store.updateMeetingParticipants(
    Array.isArray(body.participantIds) ? body.participantIds : []
  );
  if (!meeting) {
    res.status(404).json({ ok: false, detail: 'No active meeting' });
    return;
  }
  res.json({ ok: true, meeting });
});

app.post('/api/meeting/broadcast', async (req, res) => {
  const body = req.body as {
    message?: string;
    targetIds?: string[];
    dryRun?: boolean;
    expectReply?: boolean;
    createTasks?: boolean;
  };
  if (!body.message?.trim()) {
    res.status(400).json({ ok: false, detail: 'message is required' });
    return;
  }
  try {
    const out = await store.broadcastToMeeting({
      message: body.message.trim(),
      targetIds: body.targetIds,
      dryRun: Boolean(body.dryRun),
      expectReply: Boolean(body.expectReply),
      createTasks: Boolean(body.createTasks),
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Broadcast failed',
    });
  }
});

app.post('/api/meeting/roundtable', async (req, res) => {
  const body = req.body as {
    message?: string;
    targetIds?: string[];
    rounds?: number;
    dryRun?: boolean;
    createTasks?: boolean;
    perSpeakerTimeoutSec?: number;
  };
  try {
    const out = await store.startMeetingRoundtable({
      message: body.message,
      targetIds: body.targetIds,
      rounds: body.rounds,
      dryRun: Boolean(body.dryRun),
      createTasks: Boolean(body.createTasks),
      perSpeakerTimeoutSec: body.perSpeakerTimeoutSec,
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Roundtable failed',
    });
  }
});

app.post('/api/meeting/mute/:id', (req, res) => {
  const meeting = store.toggleMuteParticipant(decodeURIComponent(req.params.id));
  if (!meeting) {
    res.status(404).json({ ok: false, detail: 'No active meeting' });
    return;
  }
  res.json({ ok: true, meeting });
});

app.post('/api/meeting/roundtable/stop', (_req, res) => {
  const stopped = store.stopMeetingRoundtable();
  res.json({ ok: true, stopped });
});

app.post('/api/meeting/execute', async (req, res) => {
  const body = req.body as {
    agentOrder?: string[];
    stepPrompts?: Record<string, string>;
    note?: string;
    allowEdits?: boolean;
    dryRun?: boolean;
    perAgentTimeoutSec?: number;
  };
  try {
    const out = await store.startMeetingExecution({
      agentOrder: Array.isArray(body.agentOrder) ? body.agentOrder : undefined,
      stepPrompts:
        body.stepPrompts && typeof body.stepPrompts === 'object' ? body.stepPrompts : undefined,
      note: body.note,
      allowEdits: body.allowEdits,
      dryRun: Boolean(body.dryRun),
      perAgentTimeoutSec: body.perAgentTimeoutSec,
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to start scheduled execution',
    });
  }
});

app.post('/api/meeting/execute/stop', (_req, res) => {
  const stopped = store.stopMeetingExecution();
  res.json({ ok: true, stopped });
});

app.post('/api/meeting/execute/step/:agentId/retry', async (req, res) => {
  const body = (req.body || {}) as {
    customPrompt?: string;
    allowEdits?: boolean;
    dryRun?: boolean;
  };
  try {
    const out = await store.retryExecutionStep(decodeURIComponent(req.params.agentId), {
      customPrompt: body.customPrompt,
      allowEdits: body.allowEdits,
      dryRun: Boolean(body.dryRun),
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to retry execution step',
    });
  }
});

app.post('/api/meeting/execute/step/:agentId/skip', (req, res) => {
  try {
    const out = store.skipExecutionStep(decodeURIComponent(req.params.agentId));
    res.json(out);
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to skip execution step',
    });
  }
});

app.post('/api/meeting/end', (req, res) => {
  const body = (req.body || {}) as { conclusion?: string };
  const ended = store.endMeeting({ conclusion: body.conclusion });
  res.json({ ok: true, meeting: ended });
});

app.delete('/api/meeting/history/:id', (req, res) => {
  const ok = store.deleteMeetingRecord(decodeURIComponent(req.params.id));
  res.json({ ok });
});

// Sprint Tasks API
app.post('/api/tasks', (req, res) => {
  const body = req.body as {
    title?: string;
    description?: string;
    assigneeId?: string;
    assigneeRole?: string;
    provider?: AgentProvider;
    assigneeModel?: string;
    assigneeEffort?: 'low' | 'medium' | 'high';
    assigneePersona?: string;
    cwd?: string;
    priority?: 'low' | 'medium' | 'high';
    status?: TaskStatus;
  };
  if (!body.title?.trim()) {
    res.status(400).json({ ok: false, detail: 'title is required' });
    return;
  }
  const task = store.createTask({
    title: body.title,
    description: body.description,
    assigneeId: body.assigneeId,
    assigneeRole: body.assigneeRole,
    provider: body.provider,
    assigneeModel: body.assigneeModel,
    assigneeEffort: body.assigneeEffort,
    assigneePersona: body.assigneePersona,
    cwd: body.cwd,
    priority: body.priority,
    status: body.status,
  });
  res.status(201).json({ ok: true, task });
});

app.patch('/api/tasks/:id', (req, res) => {
  const updated = store.updateTask(req.params.id, req.body || {});
  if (!updated) {
    res.status(404).json({ ok: false, detail: 'Task not found' });
    return;
  }
  res.json({ ok: true, task: updated });
});

app.post('/api/tasks/:id/run', async (req, res) => {
  const body = (req.body || {}) as { allowEdits?: boolean; dryRun?: boolean; cwd?: string };
  try {
    const out = await store.runTask(decodeURIComponent(req.params.id), {
      allowEdits: body.allowEdits,
      dryRun: Boolean(body.dryRun),
      cwd: body.cwd,
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to start task',
    });
  }
});

app.post('/api/tasks/:id/revise', async (req, res) => {
  const body = (req.body || {}) as {
    feedback?: string;
    allowEdits?: boolean;
    dryRun?: boolean;
  };
  if (!body.feedback?.trim()) {
    res.status(400).json({ ok: false, detail: 'feedback is required' });
    return;
  }
  try {
    const out = await store.reviseTask(decodeURIComponent(req.params.id), body.feedback, {
      allowEdits: body.allowEdits,
      dryRun: Boolean(body.dryRun),
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to request revision',
    });
  }
});

app.post('/api/tasks/:id/approve', (req, res) => {
  const task = store.approveTask(decodeURIComponent(req.params.id));
  if (!task) {
    res.status(404).json({ ok: false, detail: 'Task not found' });
    return;
  }
  res.json({ ok: true, task });
});

app.delete('/api/tasks/:id', (req, res) => {
  const ok = store.deleteTask(req.params.id);
  res.json({ ok });
});

// 4-Tier Hierarchy, Active Accounts, Historical Recall & Delegation API

app.get('/api/hierarchy', (_req, res) => {
  res.json({ ok: true, ...store.getHierarchyTree() });
});

app.get('/api/accounts/status', (req, res) => {
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  res.json({
    ok: true,
    accounts: store.getActiveAccounts(refresh),
    ls: getLsConnectionInfo(),
  });
});

app.post('/api/seniors/pin', (req, res) => {
  const body = (req.body || {}) as {
    slot?: SeniorSlot;
    agentId?: string;
    cwd?: string;
    model?: string;
    effort?: ReasoningEffort;
    cliSessionId?: string;
    autoResumeOnBoot?: boolean;
  };
  if (body.slot !== 'claude-main' && body.slot !== 'agy-main') {
    res.status(400).json({ ok: false, detail: 'slot must be "claude-main" or "agy-main"' });
    return;
  }
  const out = store.pinSenior({
    slot: body.slot,
    agentId: body.agentId,
    cwd: body.cwd,
    model: body.model,
    effort: body.effort,
    cliSessionId: body.cliSessionId,
    autoResumeOnBoot: body.autoResumeOnBoot,
  });
  res.json({ ok: true, binding: out.binding, agent: out.agent, snapshot: store.getSnapshot() });
});

app.delete('/api/seniors/:slot', (req, res) => {
  const slot = decodeURIComponent(req.params.slot);
  if (slot !== 'claude-main' && slot !== 'agy-main') {
    res.status(400).json({ ok: false, detail: 'slot must be "claude-main" or "agy-main"' });
    return;
  }
  const ok = store.unpinSenior(slot);
  res.json({ ok, snapshot: store.getSnapshot() });
});

app.patch('/api/agents/:id/parent', (req, res) => {
  const body = (req.body || {}) as { parentId?: string | null };
  const ok = store.reassignParent(decodeURIComponent(req.params.id), body.parentId ?? null);
  res.json({ ok });
});

app.patch('/api/agents/:id/cwd', (req, res) => {
  const body = (req.body || {}) as { cwd?: string };
  const cwdRaw = typeof body.cwd === 'string' ? body.cwd.trim() : '';
  if (!cwdRaw || !fs.existsSync(cwdRaw)) {
    res.status(400).json({ ok: false, detail: 'Valid existing directory path is required in cwd' });
    return;
  }
  const agent = store.setAgentCwd(decodeURIComponent(req.params.id), cwdRaw);
  if (!agent) {
    res.status(404).json({ ok: false, detail: 'Agent not found' });
    return;
  }
  res.json({ ok: true, agent, snapshot: store.getSnapshot() });
});

app.get('/api/safety/status', (_req, res) => {
  res.json({
    ok: true,
    safetyPolicy: store.getSafetyPolicySnapshot(),
    pendingApprovals: store.getSnapshot().pendingApprovals || [],
  });
});

app.post('/api/approvals/:id/approve', async (req, res) => {
  const result = await store.approveOrchestration(decodeURIComponent(req.params.id));
  if (!result.ok) {
    res.status(400).json({ ok: false, detail: result.detail, snapshot: store.getSnapshot() });
    return;
  }
  res.json({ ok: true, agent: result.agent, detail: result.detail, snapshot: store.getSnapshot() });
});

app.post('/api/approvals/:id/reject', (req, res) => {
  const body = (req.body || {}) as { note?: string };
  const ok = store.rejectOrchestration(decodeURIComponent(req.params.id), body.note);
  if (!ok) {
    res.status(404).json({ ok: false, detail: 'Pending approval not found' });
    return;
  }
  res.json({ ok: true, snapshot: store.getSnapshot() });
});

app.post('/api/safety/reset/:provider', (req, res) => {
  const providerRaw = decodeURIComponent(req.params.provider);
  if (providerRaw !== 'claude' && providerRaw !== 'codex' && providerRaw !== 'gemini') {
    res.status(400).json({ ok: false, detail: 'provider must be claude, codex, or gemini' });
    return;
  }
  const safetyPolicy = store.resetProviderSafetyBreaker(providerRaw);
  res.json({ ok: true, safetyPolicy, snapshot: store.getSnapshot() });
});

app.get('/api/history/conversations', async (req, res) => {
  try {
    const providerRaw = typeof req.query.provider === 'string' ? req.query.provider : 'all';
    const provider =
      providerRaw === 'claude' || providerRaw === 'codex' || providerRaw === 'gemini'
        ? providerRaw
        : 'all';
    const result = await store.queryHistory({
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      provider,
      cwd: typeof req.query.cwd === 'string' ? req.query.cwd : undefined,
      parentRawId: typeof req.query.parentRawId === 'string' ? req.query.parentRawId : undefined,
      includeSubagents: req.query.includeSubagents === '1' || req.query.includeSubagents === 'true',
      includeKilled: req.query.includeKilled === '1' || req.query.includeKilled === 'true',
      limit: req.query.limit ? Number(req.query.limit) : 25,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to query historical conversations',
    });
  }
});

app.get('/api/agents/:id/trace', (req, res) => {
  const agentId = decodeURIComponent(req.params.id);
  const existing = store.getAgent(agentId);
  let provider = existing?.provider;
  let rawId = existing?.rawId;

  if (!provider || !rawId) {
    const colonIdx = agentId.indexOf(':');
    if (colonIdx > 0) {
      const p = agentId.slice(0, colonIdx);
      if (p === 'claude' || p === 'codex' || p === 'gemini') {
        provider = p;
        const rest = agentId.slice(colonIdx + 1);
        rawId = rest.includes(':subagent:') ? rest.replace(':subagent:', ':') : rest;
      }
    }
  }

  if (!provider || !rawId) {
    res.status(404).json({ ok: false, detail: 'Agent trace not found' });
    return;
  }

  const trace = loadAgentTraceDetails({
    provider,
    rawId,
    agentId,
    fallbackSession: existing,
  });
  if (!trace) {
    res.status(404).json({ ok: false, detail: 'Transcript not available locally' });
    return;
  }
  res.json({ ok: true, trace });
});

app.get('/api/history/conversations/:provider/:rawId/summary', (req, res) => {
  const provider = req.params.provider;
  if (provider !== 'claude' && provider !== 'codex' && provider !== 'gemini') {
    res.status(400).json({ ok: false, detail: 'Invalid provider' });
    return;
  }
  const digest = store.summarizeHistory(provider, decodeURIComponent(req.params.rawId));
  if (!digest) {
    res.status(404).json({ ok: false, detail: 'Historical conversation not found locally' });
    return;
  }
  res.json({ ok: true, digest });
});

app.get('/api/history/conversations/:provider/:rawId/trace', (req, res) => {
  const provider = req.params.provider;
  if (provider !== 'claude' && provider !== 'codex' && provider !== 'gemini') {
    res.status(400).json({ ok: false, detail: 'Invalid provider' });
    return;
  }
  const rawId = decodeURIComponent(req.params.rawId);
  const trace = loadAgentTraceDetails({ provider, rawId });
  if (!trace) {
    res.status(404).json({ ok: false, detail: 'Historical trace not available locally' });
    return;
  }
  res.json({ ok: true, trace });
});

app.get('/api/agy/ls/conversations', async (req, res) => {
  const out = await listLsConversations({
    projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
    parentConversationId:
      typeof req.query.parentConversationId === 'string'
        ? req.query.parentConversationId
        : undefined,
    includeArchived: req.query.includeArchived === '1' || req.query.includeArchived === 'true',
    pageSize: req.query.pageSize ? Number(req.query.pageSize) : 25,
  });
  res.status(out.ok ? 200 : 503).json(out);
});

app.post('/api/agy/ls/conversations', async (req, res) => {
  const body = (req.body || {}) as {
    title?: string;
    projectId?: string;
    model?: string;
    tags?: string[];
    promptText?: string;
    dryRun?: boolean;
  };
  const hasPrompt = Boolean(body.promptText?.trim());
  const gate = store.assertQuotaDispatchGate('gemini', Boolean(body.dryRun) || !hasPrompt);
  if (hasPrompt && !body.dryRun && !gate.ok) {
    res.status(412).json({ ok: false, code: 'provider_auth_required', detail: gate.detail });
    return;
  }
  if (body.dryRun) {
    res.json({ ok: true, dryRun: true, detail: 'Dry-run validated ConversationService/CreateConversation' });
    return;
  }
  const out = await createLsConversation(body);
  res.status(out.ok ? 201 : 503).json(out);
});

app.post('/api/middle/resume', async (req, res) => {
  const body = (req.body || {}) as Partial<ResumeMiddleRequest>;
  if (!body.provider || !body.rawId?.trim()) {
    res.status(400).json({ ok: false, detail: 'provider and rawId are required' });
    return;
  }
  const out = await store.resumeMiddleSession({
    provider: body.provider,
    rawId: body.rawId.trim(),
    prompt: body.prompt,
    cwd: body.cwd,
    assignedSeniorId: body.assignedSeniorId,
    transport: body.transport,
    allowEdits: body.allowEdits,
    autoMode: body.autoMode,
    model: body.model,
    effort: body.effort,
    targetTier: body.targetTier,
    parentAgentId: body.parentAgentId,
    dryRun: Boolean(body.dryRun),
  });
  res.status(out.ok ? 200 : 400).json(out);
});

app.post('/api/delegate', async (req, res) => {
  const body = (req.body || {}) as Partial<DelegateTaskRequest>;
  if (!body.toAgentId?.trim() || !body.prompt?.trim()) {
    res.status(400).json({ ok: false, detail: 'toAgentId and prompt are required' });
    return;
  }
  const out = await store.delegateTask({
    fromAgentId: body.fromAgentId,
    toAgentId: body.toAgentId.trim(),
    title: body.title,
    prompt: body.prompt.trim(),
    cwd: body.cwd,
    attachHistoryIds: Array.isArray(body.attachHistoryIds) ? body.attachHistoryIds : undefined,
    allowEdits: body.allowEdits,
    autoMode: body.autoMode,
    expectReply: body.expectReply,
    waitSeconds: body.waitSeconds,
    dryRun: Boolean(body.dryRun),
  });
  res.status(out.ok ? 201 : 400).json(out);
});

app.get('/api/assignments', (req, res) => {
  const status = typeof req.query.status === 'string' ? (req.query.status as DelegateTaskRequest extends never ? never : 'queued' | 'running' | 'completed' | 'failed' | 'cancelled') : undefined;
  const toAgentId = typeof req.query.toAgentId === 'string' ? req.query.toAgentId : undefined;
  res.json({ ok: true, assignments: store.listAssignments({ status, toAgentId }) });
});

app.post('/api/assignments/:id/cancel', (req, res) => {
  const assignment = store.cancelAssignment(decodeURIComponent(req.params.id));
  if (!assignment) {
    res.status(404).json({ ok: false, detail: 'Assignment not found' });
    return;
  }
  res.json({ ok: true, assignment });
});

app.post('/api/uploads/image', (req, res) => {
  const body = (req.body || {}) as { name?: string; dataUrl?: string };
  if (!body.dataUrl || typeof body.dataUrl !== 'string') {
    res.status(400).json({ ok: false, detail: 'dataUrl is required' });
    return;
  }
  try {
    const attachment = saveUploadedImage({
      name: typeof body.name === 'string' ? body.name : undefined,
      dataUrl: body.dataUrl,
    });
    res.status(201).json({ ok: true, attachment });
  } catch (err) {
    res.status(400).json({
      ok: false,
      detail: err instanceof Error ? err.message : 'Failed to save uploaded image',
    });
  }
});

app.get('/api/uploads/:filename', (req, res) => {
  const resolved = resolveSafeUploadPath(decodeURIComponent(req.params.filename || ''));
  if (!resolved) {
    res.status(404).json({ ok: false, detail: 'Upload not found' });
    return;
  }
  res.setHeader('Content-Type', resolved.mimeType);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(resolved.filePath);
});

// Serve built frontend if present
const distDir = path.resolve(process.cwd(), 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  verifyClient: (info, done) => {
    const origin = info.origin || info.req.headers.origin;
    if (!isAllowedBridgeOrigin(origin, cli.extraOrigins)) {
      done(false, 403, 'Origin not allowed');
      return;
    }
    if (!isAuthorizedBridgeRequest(cli.token, info.req)) {
      done(false, 401, 'Unauthorized bridge token');
      return;
    }
    done(true);
  },
});

function broadcastWs(event: ServerWsEvent) {
  const payload = JSON.stringify(event);
  for (const client of wss.clients) {
    // Skip clients that are not keeping up instead of buffering unboundedly in server memory.
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 8 * 1024 * 1024) {
      client.send(payload);
    }
  }
}

store.subscribe((snapshot) => {
  broadcastWs({ type: 'snapshot', payload: snapshot });
});

store.subscribeMeetingMessages((msg) => {
  broadcastWs({ type: 'meeting:message', payload: msg });
});

store.subscribeAssignments((assignment) => {
  broadcastWs({ type: 'assignment:updated', payload: assignment });
});

// Heartbeat: drop half-open sockets so dead tabs don't accumulate and get broadcast to forever.
const aliveClients = new WeakSet<WebSocket>();
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (!aliveClients.has(client)) {
      client.terminate();
      continue;
    }
    aliveClients.delete(client);
    client.ping();
  }
}, 30_000);
heartbeat.unref();

wss.on('connection', (ws) => {
  aliveClients.add(ws);
  ws.on('pong', () => aliveClients.add(ws));
  ws.on('error', () => ws.terminate());
  const initEvent: ServerWsEvent = {
    type: 'snapshot',
    payload: store.getSnapshot(),
  };
  ws.send(JSON.stringify(initEvent));
});

// Initial discovery + continuous polling
store.refreshDiscovery().catch((err) => {
  console.error('[discovery] initial scan error:', err);
});

const timer = setInterval(() => {
  store.refreshDiscovery().catch(() => {
    // non-fatal poll failure
  });
}, POLL_INTERVAL_MS);

function openUrlInBrowser(targetUrl: string) {
  const cmd =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', targetUrl] : [targetUrl];
  execFile(cmd, args, () => {
    // ignore open failure in headless environments
  });
}

server.listen(PORT, '127.0.0.1', () => {
  const localUrl = `http://127.0.0.1:${PORT}`;
  console.log(`[office-of-agents] API & WebSocket server listening on ${localUrl}`);
  if (cli.token) {
    console.log(`[office-of-agents] Bridge pairing token: ${cli.token}`);
  }
  if (cli.uiUrl) {
    const paired = buildPairedUiUrl(cli.uiUrl, localUrl, cli.token);
    console.log(`[office-of-agents] Paired hosted UI URL:\n  ${paired}`);
    if (cli.openBrowser) {
      openUrlInBrowser(paired);
    }
  } else if (cli.openBrowser) {
    openUrlInBrowser(localUrl);
  }
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[office-of-agents] ${signal} received, shutting down…`);
  clearInterval(timer);
  clearInterval(heartbeat);
  liveWatcher.close();
  store.dispose();
  for (const client of wss.clients) client.close(1001, 'Server shutting down');
  server.close(() => process.exit(0));
  // Don't hang on lingering keep-alive connections.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// A failed background task must not take the whole server (and every agent's state) down.
process.on('unhandledRejection', (reason) => {
  console.error('[office-of-agents] unhandled rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[office-of-agents] uncaught exception:', err);
  store.flushState();
});
