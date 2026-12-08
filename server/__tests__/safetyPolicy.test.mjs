import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SafetyPolicyGuard } from '../../dist-server/server/orchestrator/safetyPolicy.js';
import { getLsConnectionInfo } from '../../dist-server/server/orchestrator/agyConversationService.js';
import { sanitizeCliModelArg } from '../../dist-server/server/orchestrator/managedAgents.js';

test('SafetyPolicyGuard enforces consumer OAuth concurrency, cooldown, and 429/auth circuit breaker', () => {
  const guard = new SafetyPolicyGuard({
    oauthMaxConcurrent: 2,
    oauthCooldownMs: 5000,
    circuitBreakerMs: 60_000,
  });

  const t0 = 1_700_000_000_000;
  // Concurrency limit check for oauth_consumer (max 2)
  const ok1 = guard.checkDispatchAllowed({
    provider: 'claude',
    authMode: 'oauth_consumer',
    activeWorkingCount: 1,
    isNewSpawn: true,
    nowMs: t0,
  });
  assert.equal(ok1.allowed, true);
  guard.recordDispatchStart('claude', t0);

  // Cooldown check (2s after dispatch < 5s)
  const cooldownBlocked = guard.checkDispatchAllowed({
    provider: 'claude',
    authMode: 'oauth_consumer',
    activeWorkingCount: 1,
    isNewSpawn: true,
    nowMs: t0 + 2000,
  });
  assert.equal(cooldownBlocked.allowed, false);
  assert.equal(cooldownBlocked.code, 'cooldown');

  // Concurrency cap (2 active >= 2 max)
  const concurrencyBlocked = guard.checkDispatchAllowed({
    provider: 'claude',
    authMode: 'oauth_consumer',
    activeWorkingCount: 2,
    isNewSpawn: false,
    nowMs: t0 + 6000,
  });
  assert.equal(concurrencyBlocked.allowed, false);
  assert.equal(concurrencyBlocked.code, 'concurrency_limit');

  // API key allows higher concurrency
  const apiAllowed = guard.checkDispatchAllowed({
    provider: 'claude',
    authMode: 'api_key',
    activeWorkingCount: 3,
    isNewSpawn: false,
    nowMs: t0 + 6000,
  });
  assert.equal(apiAllowed.allowed, true);

  // Circuit breaker on 429 / recertify
  const trip = guard.inspectOutputForAbuseOrRateLimit(
    'gemini',
    'HTTP 429: Please recertify your Antigravity usage limits',
    1,
    t0 + 6000
  );
  assert.equal(trip.tripped, true);
  const blockedByBreaker = guard.checkDispatchAllowed({
    provider: 'gemini',
    authMode: 'oauth_consumer',
    activeWorkingCount: 0,
    nowMs: t0 + 7000,
  });
  assert.equal(blockedByBreaker.allowed, false);
  assert.equal(blockedByBreaker.code, 'circuit_open');

  // Manual reset restores dispatchability
  guard.resetCircuitBreaker('gemini');
  const afterReset = guard.checkDispatchAllowed({
    provider: 'gemini',
    authMode: 'oauth_consumer',
    activeWorkingCount: 0,
    nowMs: t0 + 8000,
  });
  assert.equal(afterReset.allowed, true);
});

test('getLsConnectionInfo relies strictly on env vars and never reads daemon hub files', () => {
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    const info = getLsConnectionInfo();
    assert.equal(info.available, false);
    assert.equal(info.source, 'none');
    assert.equal(info.lsAddress, null);
  } finally {
    if (prevAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
  }
});

test('RoomStore queues Senior orchestration actions for human approval without auto-spawning', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-of-agents-safety-store-'));
  const prevDataDir = process.env.OFFICE_OF_AGENTS_DATA_DIR;
  process.env.OFFICE_OF_AGENTS_DATA_DIR = tmpDataDir;

  try {
    const { RoomStore } = await import(
      `../../dist-server/server/scrum/roomStore.js?ts=${Date.now()}`
    );
    const store = new RoomStore();
    const beforeCount = store.getAgents().length;
    const claudeMain = store
      .getAgents()
      .find((a) => a.hierarchy?.seniorSlot === 'claude-main');
    const agyMain = store
      .getAgents()
      .find((a) => a.hierarchy?.seniorSlot === 'agy-main');
    assert.ok(claudeMain);
    assert.ok(agyMain);
    assert.equal(claudeMain.autoMode, true);
    assert.equal(agyMain.autoMode, true);

    const replyWithOrchestrate = [
      'Here is my proposed worker plan:',
      '```orchestrate',
      JSON.stringify({
        action: 'spawn_middle',
        provider: 'claude',
        name: 'Test Worker',
        role: 'Verifier',
        autoMode: true,
        prompt: 'Verify repo health safely.',
      }),
      '```',
    ].join('\n');

    const queued = store.enqueueSeniorOrchestrationForApproval(
      claudeMain.id,
      replyWithOrchestrate
    );
    assert.equal(queued.length, 1);
    assert.equal(queued[0].status, 'pending');
    // Must NOT auto-spawn any agent before Duke approves
    assert.equal(store.getAgents().length, beforeCount);
    assert.equal(store.getSnapshot().pendingApprovals?.length, 1);

    // Rejecting clears the pending queue cleanly
    assert.equal(store.rejectOrchestration(queued[0].id, 'Not needed'), true);
    assert.equal(store.getSnapshot().pendingApprovals?.length, 0);
    store.dispose();
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.OFFICE_OF_AGENTS_DATA_DIR;
    } else {
      process.env.OFFICE_OF_AGENTS_DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('managedAgents and cliCommandBuilder use official agy --mode auto and never --dangerously-skip-permissions', () => {
  const managedPath = path.resolve(
    process.cwd(),
    'dist-server',
    'server',
    'orchestrator',
    'managedAgents.js'
  );
  const builderPath = path.resolve(
    process.cwd(),
    'dist-server',
    'server',
    'orchestrator',
    'cliCommandBuilder.js'
  );
  const managedCode = fs.readFileSync(managedPath, 'utf8');
  const builderCode = fs.readFileSync(builderPath, 'utf8');
  assert.equal(managedCode.includes('--dangerously-skip-permissions'), false);
  assert.equal(builderCode.includes('--dangerously-skip-permissions'), false);
  assert.ok(builderCode.includes("'--mode', 'auto'") || builderCode.includes('"--mode", "auto"'));
});

test('sanitizeCliModelArg rejects display placeholders while preserving real CLI model slugs', () => {
  assert.equal(sanitizeCliModelArg('Claude Code CLI'), undefined);
  assert.equal(sanitizeCliModelArg('Antigravity / Gemini'), undefined);
  assert.equal(sanitizeCliModelArg('Codex CLI'), undefined);
  assert.equal(sanitizeCliModelArg('Default'), undefined);
  assert.equal(sanitizeCliModelArg('invalid model name'), undefined);
  assert.equal(sanitizeCliModelArg('claude-sonnet-4-6'), 'claude-sonnet-4-6');
  assert.equal(sanitizeCliModelArg('sonnet'), 'sonnet');
  assert.equal(sanitizeCliModelArg('gemini-4-neon-high'), 'gemini-4-neon-high');
});
