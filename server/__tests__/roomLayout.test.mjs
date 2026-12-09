import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_FLOOR_BOUNDS,
  computeAgentPlacements,
  resetSeatMemory,
} from '../../dist-server/shared/roomLayoutMath.js';

function makeAgent(overrides) {
  return {
    id: overrides.id,
    rawId: overrides.id,
    provider: overrides.provider || 'claude',
    name: overrides.name || overrides.id,
    role: overrides.role || 'Engineer',
    status: 'working',
    source: 'managed',
    sourceLabel: 'Managed',
    cwd: 'C:\\repos\\personal\\office-of-agents',
    repoName: 'office-of-agents',
    updatedAt: '2026-12-07T05:00:00.000Z',
    currentTask: 'Implementing task',
    canReceiveMessages: true,
    isLiveProcess: true,
    isManaged: true,
    inMeeting: false,
    zone: 'desk',
    inactiveHours: 0,
    recentActivity: [],
    ...overrides,
  };
}

test('computeAgentPlacements places 25 active tiered agents without 10-desk truncation or collisions', () => {
  resetSeatMemory();
  const agents = [];

  // 2 Tier-1 Pinned Seniors
  agents.push(
    makeAgent({
      id: 'managed:claude:senior-claude-main',
      provider: 'claude',
      name: 'Claude Main',
      isPinnedSenior: true,
      hierarchy: { tier: 1, seniorSlot: 'claude-main', nestingDepth: 0, resumable: true, resumeKind: 'managed-turn' },
    }),
    makeAgent({
      id: 'managed:gemini:senior-agy-main',
      provider: 'gemini',
      name: 'AGY Main',
      isPinnedSenior: true,
      hierarchy: { tier: 1, seniorSlot: 'agy-main', nestingDepth: 0, resumable: true, resumeKind: 'managed-turn' },
    })
  );

  // 6 Tier-2 Middle Executors
  for (let i = 0; i < 6; i++) {
    agents.push(
      makeAgent({
        id: `middle-${i}`,
        provider: i % 2 === 0 ? 'claude' : 'gemini',
        name: `Middle-${i}`,
        hierarchy: { tier: 2, nestingDepth: 0, resumable: true, resumeKind: 'managed-turn' },
      })
    );
  }

  // 27 Tier-3 Junior Subagents (exceeds 24 base 3x8 Junior pods -> triggers Southward floor expansion)
  for (let i = 0; i < 27; i++) {
    const parentId = `middle-${i % 6}`;
    agents.push(
      makeAgent({
        id: `junior-${i}`,
        provider: i % 2 === 0 ? 'claude' : 'gemini',
        name: `Junior-${i}`,
        isSubagent: true,
        parentAgentId: parentId,
        nestingDepth: 1,
        hierarchy: {
          tier: 3,
          parentAgentId: parentId,
          nestingDepth: 1,
          resumable: false,
          resumeKind: 'none',
        },
      })
    );
  }

  const out = computeAgentPlacements(agents);
  assert.equal(out.placements.length, 35, 'All 35 active desk agents must receive placements');
  assert.equal(out.pinnedSeniorDesks.length, 2);

  // Verify every placement has unique non-overlapping coordinates
  const coords = new Set();
  for (const p of out.placements) {
    const key = `${p.targetPosition.x.toFixed(2)},${p.targetPosition.z.toFixed(2)}`;
    assert.equal(coords.has(key), false, `Duplicate seat coordinate at ${key} for ${p.agent.id}`);
    coords.add(key);
  }

  // Verify South floor expanded cleanly for overflow Junior pods
  assert.ok(
    out.floorBounds.maxZ > BASE_FLOOR_BOUNDS.maxZ,
    `Expected floorBounds.maxZ (${out.floorBounds.maxZ}) > BASE_FLOOR_BOUNDS.maxZ (${BASE_FLOOR_BOUNDS.maxZ})`
  );
});

test('computeAgentPlacements keeps existing agent seats sticky when agents enter or leave', () => {
  resetSeatMemory();
  const m1 = makeAgent({ id: 'mid-1', provider: 'claude', startedAt: '2026-12-09T01:00:00.000Z', hierarchy: { tier: 2, nestingDepth: 0, resumable: true, resumeKind: 'managed-turn' } });
  const m2 = makeAgent({ id: 'mid-2', provider: 'claude', startedAt: '2026-12-09T02:00:00.000Z', hierarchy: { tier: 2, nestingDepth: 0, resumable: true, resumeKind: 'managed-turn' } });
  const j1 = makeAgent({ id: 'jr-1', provider: 'gemini', isSubagent: true, parentAgentId: 'mid-1', startedAt: '2026-12-09T01:00:00.000Z', hierarchy: { tier: 3, parentAgentId: 'mid-1', nestingDepth: 1, resumable: false, resumeKind: 'none' } });
  const j2 = makeAgent({ id: 'jr-2', provider: 'gemini', isSubagent: true, parentAgentId: 'mid-2', startedAt: '2026-12-09T02:00:00.000Z', hierarchy: { tier: 3, parentAgentId: 'mid-2', nestingDepth: 1, resumable: false, resumeKind: 'none' } });
  const r1 = makeAgent({ id: 'rest-1', zone: 'rest', status: 'idle', startedAt: '2026-12-09T01:00:00.000Z' });
  const r2 = makeAgent({ id: 'rest-2', zone: 'rest', status: 'idle', startedAt: '2026-12-09T02:00:00.000Z' });

  const initial = computeAgentPlacements([m1, m2, j1, j2, r1, r2]);
  const posOf = (res, id) => {
    const p = res.placements.find((x) => x.agent.id === id);
    assert.ok(p, `Missing placement for ${id}`);
    return `${p.targetPosition.x},${p.targetPosition.z}`;
  };

  const m2Pos = posOf(initial, 'mid-2');
  const j2Pos = posOf(initial, 'jr-2');
  const r2Pos = posOf(initial, 'rest-2');

  // Remove m1, j1, r1 and add brand-new agents with EARLIER timestamps
  const mNew = makeAgent({ id: 'mid-0', provider: 'claude', startedAt: '2026-12-09T00:01:00.000Z', hierarchy: { tier: 2, nestingDepth: 0, resumable: true, resumeKind: 'managed-turn' } });
  const jNew = makeAgent({ id: 'jr-0', provider: 'gemini', isSubagent: true, parentAgentId: 'mid-0', startedAt: '2026-12-09T00:01:00.000Z', hierarchy: { tier: 3, parentAgentId: 'mid-0', nestingDepth: 1, resumable: false, resumeKind: 'none' } });
  const rNew = makeAgent({ id: 'rest-0', zone: 'rest', status: 'idle', startedAt: '2026-12-09T00:01:00.000Z' });

  const updated = computeAgentPlacements([mNew, m2, jNew, j2, rNew, r2]);
  assert.equal(posOf(updated, 'mid-2'), m2Pos, 'Middle agent mid-2 must not move when mid-1 leaves / mid-0 arrives');
  assert.equal(posOf(updated, 'jr-2'), j2Pos, 'Junior agent jr-2 must not move when jr-1 leaves / jr-0 arrives');
  assert.equal(posOf(updated, 'rest-2'), r2Pos, 'Resting agent rest-2 must not move when rest-1 leaves / rest-0 arrives');
});
