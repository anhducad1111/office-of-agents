import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_FLOOR_BOUNDS,
  computeAgentPlacements,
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
