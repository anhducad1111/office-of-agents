import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSeniorCoordinatorPrompt,
  parseSeniorOrchestrationActions,
} from '../../dist-server/server/orchestrator/seniorOrchestrator.js';
import { computeAgentPlacements } from '../../dist-server/shared/roomLayoutMath.js';

test('parseSeniorOrchestrationActions extracts spawn_middle and resume_middle blocks cleanly', () => {
  const reply = [
    'Delegating backend audit and resuming historical parser investigation.',
    '```orchestrate',
    JSON.stringify({
      action: 'spawn_middle',
      provider: 'claude',
      name: 'Backend Auditor',
      role: 'API Engineer',
      cwd: 'c:\\repos\\personal\\office-of-agents',
      allowEdits: true,
      prompt: 'Check Express route error handling.',
    }),
    '```',
    '```orchestrate',
    '{ malformed json here }',
    '```',
    '```orchestrate',
    JSON.stringify({
      action: 'resume_middle',
      provider: 'gemini',
      rawId: 'conv-1234-5678',
      prompt: 'Finish Step 3 tests.',
    }),
    '```',
  ].join('\n');

  const parsed = parseSeniorOrchestrationActions(reply);
  assert.equal(parsed.actions.length, 2);
  assert.equal(parsed.actions[0].action, 'spawn_middle');
  assert.equal(parsed.actions[0].name, 'Backend Auditor');
  assert.equal(parsed.actions[1].action, 'resume_middle');
  if (parsed.actions[1].action === 'resume_middle') {
    assert.equal(parsed.actions[1].rawId, 'conv-1234-5678');
  }
  assert.ok(parsed.cleanedText.includes('Delegating backend audit'));
});

test('buildSeniorCoordinatorPrompt embeds active repo, history, and user request', () => {
  const prompt = buildSeniorCoordinatorPrompt({
    senior: {
      id: 'managed:claude:senior-claude-main',
      rawId: 'senior-claude-main',
      provider: 'claude',
      name: 'Claude Main',
      role: 'Senior Coordinator',
      status: 'idle',
      source: 'managed',
      sourceLabel: 'Pinned Senior Lead',
      cwd: 'c:\\repos\\sensa-app',
      repoName: 'sensa-app',
      updatedAt: new Date().toISOString(),
      canReceiveMessages: true,
      isLiveProcess: true,
      isManaged: true,
      inMeeting: false,
      zone: 'desk',
      inactiveHours: 0,
      recentActivity: [],
    },
    userMessage: 'Recall the LoRaWAN decoder work and continue it.',
    workspaces: ['c:\\repos\\sensa-app', 'c:\\repos\\personal\\office-of-agents'],
    activeAgents: [],
    recentHistory: [
      {
        id: 'claude:abc-123',
        rawId: 'abc-123',
        provider: 'claude',
        title: 'LoRaWAN decoder investigation',
        preview: 'Checked Tektelic codecs',
        cwd: 'c:\\repos\\sensa-app',
        repoName: 'sensa-app',
        updatedAt: new Date().toISOString(),
        nestingDepth: 0,
        subagentCount: 1,
        resumable: true,
        quotaMode: 'local-read-only',
      },
    ],
  });

  assert.ok(prompt.includes('Active repository (cwd): c:\\repos\\sensa-app'));
  assert.ok(prompt.includes('rawId="abc-123"'));
  assert.ok(prompt.includes('Recall the LoRaWAN decoder work and continue it.'));
});

test('RoomStore auto-boots Claude Main and AGY Main in Tier 1 and supports setAgentCwd', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-of-agents-senior-boot-'));
  const targetRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-of-agents-repo-'));
  const prevDataDir = process.env.OFFICE_OF_AGENTS_DATA_DIR;
  process.env.OFFICE_OF_AGENTS_DATA_DIR = tmpDataDir;

  try {
    const { RoomStore } = await import(
      `../../dist-server/server/scrum/roomStore.js?ts=${Date.now()}`
    );
    const store = new RoomStore();
    const agents = store.getAgents();

    const claudeMain = agents.find((a) => a.hierarchy?.seniorSlot === 'claude-main');
    const agyMain = agents.find((a) => a.hierarchy?.seniorSlot === 'agy-main');
    assert.ok(claudeMain);
    assert.ok(agyMain);
    assert.equal(claudeMain.hierarchy?.tier, 1);
    assert.equal(agyMain.hierarchy?.tier, 1);
    assert.equal(claudeMain.zone, 'desk');
    assert.equal(agyMain.zone, 'desk');

    const updated = store.setAgentCwd(claudeMain.id, targetRepoDir);
    assert.ok(updated);
    assert.equal(updated.cwd.toLowerCase(), targetRepoDir.toLowerCase());

    const layout = computeAgentPlacements(store.getAgents());
    assert.equal(layout.pinnedSeniorDesks.length, 2);
    assert.ok(layout.pinnedSeniorDesks.every((d) => d.position.z < 0));
    store.dispose();
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.OFFICE_OF_AGENTS_DATA_DIR;
    } else {
      process.env.OFFICE_OF_AGENTS_DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(targetRepoDir, { recursive: true, force: true });
  }
});
