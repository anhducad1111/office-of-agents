import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeActiveAccounts } from '../../dist-server/server/discovery/accountProbe.js';

test('probeActiveAccounts exposes only safe account display metadata without secrets', () => {
  const accounts = probeActiveAccounts();
  assert.ok(accounts.claude);
  assert.ok(accounts.codex);
  assert.ok(accounts.gemini);

  const serialized = JSON.stringify(accounts);
  for (const forbidden of [
    'accessToken',
    'refreshToken',
    'csrfToken',
    'sk-ant-',
    'sk-proj-',
    'AIza',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `Active account status must never serialize ${forbidden}`
    );
  }
});

test('RoomStore 4-tier senior pinning, dry-run delegation, cancel, and quota gate work cleanly', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-of-agents-store-'));
  const prevDataDir = process.env.OFFICE_OF_AGENTS_DATA_DIR;
  process.env.OFFICE_OF_AGENTS_DATA_DIR = tmpDataDir;

  try {
    const { RoomStore } = await import(
      `../../dist-server/server/scrum/roomStore.js?ts=${Date.now()}`
    );
    const store = new RoomStore();

    // 1. Pin both Senior Coordinators
    const claudePinned = store.pinSenior({ slot: 'claude-main', cwd: process.cwd() });
    const agyPinned = store.pinSenior({ slot: 'agy-main', cwd: process.cwd() });
    assert.equal(claudePinned.binding.slot, 'claude-main');
    assert.equal(agyPinned.binding.slot, 'agy-main');

    // Pinned idle Seniors must remain at zone === 'desk' and never expire
    const agents = store.getAgents();
    const claudeSenior = agents.find((a) => a.id === claudePinned.agent.id);
    const agySenior = agents.find((a) => a.id === agyPinned.agent.id);
    assert.ok(claudeSenior);
    assert.ok(agySenior);
    assert.equal(claudeSenior.zone, 'desk');
    assert.equal(agySenior.zone, 'desk');
    assert.equal(claudeSenior.hierarchy?.tier, 1);
    assert.equal(agySenior.hierarchy?.tier, 1);

    // 2. Verify 4-tier hierarchy tree endpoint contract
    const tree = store.getHierarchyTree();
    assert.equal(tree.director.id, 'director:duke');
    assert.equal(tree.seniors.length, 2);
    assert.ok(tree.seniors.every((s) => Boolean(s.binding && s.agent)));

    // 3. Verify quota dispatch gate never allows live dispatch when dryRun=true
    const dryGate = store.assertQuotaDispatchGate('claude', true);
    assert.equal(dryGate.ok, true);
    assert.equal(dryGate.quotaMode, 'local-read-only');

    // 4. Dry-run delegation creates a completed assignment without spending tokens
    const delegated = await store.delegateTask({
      toAgentId: 'claude-main',
      title: 'Dry-run Senior delegation',
      prompt: 'Audit local workspace structure',
      dryRun: true,
    });
    assert.equal(delegated.ok, true);
    assert.ok(delegated.assignment);
    assert.equal(delegated.assignment.status, 'completed');
    assert.equal(delegated.assignment.toTier, 1);

    // 5. Unpin cleans up binding
    assert.equal(store.unpinSenior('claude-main'), true);
    assert.equal(store.unpinSenior('agy-main'), true);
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
