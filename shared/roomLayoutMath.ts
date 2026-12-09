import type { AgentProvider, AgentSession, SeniorSlot } from './types.js';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface FloorBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export const BASE_FLOOR_BOUNDS: FloorBounds = {
  minX: -12.0,
  maxX: 12.0,
  minZ: -12.0,
  maxZ: 12.0,
};

export const COMMAND_DECK_ELEVATION = 0.52;

export interface DeskSlot {
  id: string;
  provider: AgentProvider;
  position: Vec3;
  rotationY: number;
  seatPosition: Vec3;
  decorIndex: number;
  variant?: 'senior' | 'standard' | 'junior-pod';
  squadColor?: string;
  seniorSlot?: SeniorSlot;
  label?: string;
}

export interface MeetingSeat {
  index: number;
  position: Vec3;
  rotationY: number;
}

export interface RestSpot {
  index: number;
  position: Vec3;
  rotationY: number;
  seated: boolean;
}

export const PROVIDER_COLORS: Record<
  AgentProvider,
  { primary: string; shirt: string; dark: string; label: string }
> = {
  claude: {
    primary: '#d97757',
    shirt: '#d97757',
    dark: '#241a17',
    label: 'Claude',
  },
  codex: {
    primary: '#3fa896',
    shirt: '#2f9686',
    dark: '#16211f',
    label: 'Codex',
  },
  gemini: {
    primary: '#6b95e8',
    shirt: '#4b79d8',
    dark: '#181e28',
    label: 'Gemini',
  },
};

export const STATUS_COLORS: Record<string, string> = {
  working: '#4ade80',
  waiting: '#fbbf24',
  idle: '#71717a',
  error: '#f87171',
  offline: '#52525b',
};

// Back-Left Quadrant: Compact Glass War Room (x: -11.6..-3.4, z: -11.6..-5.4)
export const MEETING_TABLE_CENTER: Vec3 = { x: -7.5, y: 0, z: -8.5 };
export const MEETING_DOORWAY_OUTSIDE: Vec3 = { x: -5.2, y: 0, z: -4.5 };
export const MEETING_DOORWAY_INSIDE: Vec3 = { x: -5.2, y: 0, z: -6.2 };

// Back-Right Quadrant: Compact Split-Level Director Command Deck (x: 3.4..11.6, z: -11.6..-5.6, y = +0.52)
export const GM_DESK_POS: Vec3 = { x: 7.4, y: COMMAND_DECK_ELEVATION, z: -8.1 };
export const GM_SEAT_POS: Vec3 = { x: 7.4, y: COMMAND_DECK_ELEVATION, z: -9.4 };
export const GM_CORNER_EXIT: Vec3 = { x: 2.8, y: 0, z: -5.8 };

// Front-Right Quadrant: Open Atrium Rest Lounge & Espresso Bar (x: 5.4..11.6, z: 0.4..11.4)
export const REST_ROOM_CENTER: Vec3 = { x: 8.6, y: 0, z: 5.8 };
export const REST_DOORWAY_OUTSIDE: Vec3 = { x: 4.8, y: 0, z: 5.2 };
export const REST_DOORWAY_INSIDE: Vec3 = { x: 6.4, y: 0, z: 5.2 };

// Front-Left Entrance Portal
export const OFFICE_ENTRANCE_OUTSIDE: Vec3 = { x: -10.0, y: 0, z: 12.4 };
export const OFFICE_ENTRANCE_INSIDE: Vec3 = { x: -10.0, y: 0, z: 10.4 };
export const OFFICE_ENTRANCE_HALL: Vec3 = { x: -8.0, y: 0, z: 9.6 };

// Front-Center-Right Review / Attention Bay (south of the 3 x 8 Junior Lab)
export const ATTENTION_CORNER_CENTER: Vec3 = { x: 3.4, y: 0, z: 10.6 };
export const ATTENTION_CORNER_SPOTS: Array<{ position: Vec3; rotationY: number }> = [
  { position: { x: 4.3, y: 0, z: 10.7 }, rotationY: Math.PI / 5 },
  { position: { x: 2.9, y: 0, z: 10.7 }, rotationY: Math.PI / 5 },
  { position: { x: 1.5, y: 0, z: 10.7 }, rotationY: Math.PI / 5 },
  { position: { x: 0.1, y: 0, z: 10.7 }, rotationY: Math.PI / 5 },
  { position: { x: -1.3, y: 0, z: 10.7 }, rotationY: Math.PI / 5 },
  { position: { x: -2.7, y: 0, z: 10.7 }, rotationY: Math.PI / 5 },
];

// Back-Center Command Alcove: Tier 1 Pinned Senior Command Islands (between War Room & Command Deck)
export const SENIOR_PINNED_SLOTS: Record<SeniorSlot, DeskSlot> = {
  'claude-main': {
    id: 'senior-claude-main',
    provider: 'claude',
    position: { x: -1.55, y: 0, z: -7.8 },
    rotationY: 0,
    seatPosition: { x: -1.55, y: 0, z: -6.75 },
    decorIndex: 0,
    variant: 'senior',
    squadColor: '#d97757',
    seniorSlot: 'claude-main',
    label: 'Claude Main',
  },
  'agy-main': {
    id: 'senior-agy-main',
    provider: 'gemini',
    position: { x: 1.55, y: 0, z: -7.8 },
    rotationY: 0,
    seatPosition: { x: 1.55, y: 0, z: -6.75 },
    decorIndex: 1,
    variant: 'senior',
    squadColor: '#6b95e8',
    seniorSlot: 'agy-main',
    label: 'AGY Main',
  },
};

// Main Engineering Floor: 12 Pre-Spawned Workstations in a 2 x 6 Studio Grid
const MIDDLE_WORKFLOOR_SLOTS: Array<{ x: number; z: number; rot: number; squadHint?: 'claude' | 'gemini' }> = [
  // Row 1 (North row — 6 desks: left 3 Claude, right 3 AGY/Shared)
  { x: -10.0, z: -2.4, rot: 0, squadHint: 'claude' },
  { x: -7.4, z: -2.4, rot: 0, squadHint: 'claude' },
  { x: -4.8, z: -2.4, rot: 0, squadHint: 'claude' },
  { x: -2.2, z: -2.4, rot: 0, squadHint: 'gemini' },
  { x: 0.4, z: -2.4, rot: 0, squadHint: 'gemini' },
  { x: 3.0, z: -2.4, rot: 0, squadHint: 'gemini' },
  // Row 2 (South row — 6 desks: left 3 Claude, right 3 AGY/Shared)
  { x: -10.0, z: 0.8, rot: 0, squadHint: 'claude' },
  { x: -7.4, z: 0.8, rot: 0, squadHint: 'claude' },
  { x: -4.8, z: 0.8, rot: 0, squadHint: 'claude' },
  { x: -2.2, z: 0.8, rot: 0, squadHint: 'gemini' },
  { x: 0.4, z: 0.8, rot: 0, squadHint: 'gemini' },
  { x: 3.0, z: 0.8, rot: 0, squadHint: 'gemini' },
];

// Remaining Workfloor: 24 Pre-Spawned Junior Lab Pods in a 3 x 8 Grid
const JUNIOR_BASE_POD_SLOTS: Array<{ x: number; z: number }> = [
  // Row 1 (8 pods)
  { x: -10.25, z: 4.0 },
  { x: -8.4, z: 4.0 },
  { x: -6.55, z: 4.0 },
  { x: -4.7, z: 4.0 },
  { x: -2.85, z: 4.0 },
  { x: -1.0, z: 4.0 },
  { x: 0.85, z: 4.0 },
  { x: 2.7, z: 4.0 },
  // Row 2 (8 pods)
  { x: -10.25, z: 6.2 },
  { x: -8.4, z: 6.2 },
  { x: -6.55, z: 6.2 },
  { x: -4.7, z: 6.2 },
  { x: -2.85, z: 6.2 },
  { x: -1.0, z: 6.2 },
  { x: 0.85, z: 6.2 },
  { x: 2.7, z: 6.2 },
  // Row 3 (8 pods)
  { x: -10.25, z: 8.4 },
  { x: -8.4, z: 8.4 },
  { x: -6.55, z: 8.4 },
  { x: -4.7, z: 8.4 },
  { x: -2.85, z: 8.4 },
  { x: -1.0, z: 8.4 },
  { x: 0.85, z: 8.4 },
  { x: 2.7, z: 8.4 },
];

// Open Atrium Rest Lounge & Espresso Bar Spots
export const REST_LOUNGE_SPOTS: RestSpot[] = [
  { index: 0, position: { x: 9.8, y: 0, z: 1.2 }, rotationY: -Math.PI / 2, seated: true },
  { index: 1, position: { x: 9.8, y: 0, z: 2.6 }, rotationY: -Math.PI / 2, seated: true },
  { index: 2, position: { x: 10.1, y: 0, z: 5.4 }, rotationY: -Math.PI / 2, seated: true },
  { index: 3, position: { x: 10.1, y: 0, z: 7.0 }, rotationY: -Math.PI / 2, seated: true },
  { index: 4, position: { x: 8.6, y: 0, z: 9.2 }, rotationY: Math.PI, seated: true },
  { index: 5, position: { x: 7.0, y: 0, z: 9.2 }, rotationY: Math.PI, seated: true },
  { index: 6, position: { x: 6.8, y: 0, z: 6.2 }, rotationY: Math.PI / 2.2, seated: true },
  { index: 7, position: { x: 7.4, y: 0, z: 3.4 }, rotationY: Math.PI / 3, seated: false },
  { index: 8, position: { x: 8.6, y: 0, z: 4.4 }, rotationY: -Math.PI / 4, seated: false },
  { index: 9, position: { x: 6.6, y: 0, z: 1.8 }, rotationY: Math.PI / 2, seated: false },
];

export function buildMeetingSeats(total = 8): MeetingSeat[] {
  const count = Math.max(7, Math.min(11, total));
  const seats: MeetingSeat[] = [];
  const radius = 1.88;
  for (let i = 0; i < count; i++) {
    const angle = -Math.PI / 2 + (i / count) * Math.PI * 2;
    const x = MEETING_TABLE_CENTER.x + Math.cos(angle) * radius;
    const z = MEETING_TABLE_CENTER.z + Math.sin(angle) * radius;
    const rotationY = Math.atan2(MEETING_TABLE_CENTER.x - x, MEETING_TABLE_CENTER.z - z);
    seats.push({
      index: i,
      position: { x, y: 0, z },
      rotationY,
    });
  }
  return seats;
}

export interface AgentPlacement {
  agent: AgentSession;
  deskSlot?: DeskSlot;
  meetingSeat?: MeetingSeat;
  restSpot?: RestSpot;
  targetPosition: Vec3;
  targetRotationY: number;
}

function stableSortAgents(a: AgentSession, b: AgentSession): number {
  const ta = a.startedAt ? Date.parse(a.startedAt) || 0 : 0;
  const tb = b.startedAt ? Date.parse(b.startedAt) || 0 : 0;
  if (ta !== tb) return ta - tb;
  return a.id.localeCompare(b.id);
}

interface StickySeatMemory {
  middle: Map<string, number>;
  junior: Map<string, number>;
  rest: Map<string, number>;
  attention: Map<string, number>;
  meeting: Map<string, number>;
}

const defaultSeatMemory: StickySeatMemory = {
  middle: new Map(),
  junior: new Map(),
  rest: new Map(),
  attention: new Map(),
  meeting: new Map(),
};

export function resetSeatMemory(): void {
  defaultSeatMemory.middle.clear();
  defaultSeatMemory.junior.clear();
  defaultSeatMemory.rest.clear();
  defaultSeatMemory.attention.clear();
  defaultSeatMemory.meeting.clear();
}

function assignStickySlots<T extends { id: string }>(
  items: T[],
  memory: Map<string, number>,
  pickPreferredFree?: (item: T, used: Set<number>) => number
): Array<{ item: T; slotIndex: number }> {
  const used = new Set<number>();
  const assigned = new Map<string, number>();

  // Pass 1: Preserve existing seat assignments so agents never shuffle when others enter/leave
  for (const item of items) {
    const prev = memory.get(item.id);
    if (prev !== undefined && prev >= 0 && !used.has(prev)) {
      used.add(prev);
      assigned.set(item.id, prev);
    }
  }

  // Pass 2: Assign newly arrived agents to the first free (or preferred free) seat
  for (const item of items) {
    if (assigned.has(item.id)) continue;
    let chosen = pickPreferredFree ? pickPreferredFree(item, used) : -1;
    if (chosen < 0 || used.has(chosen)) {
      chosen = 0;
      while (used.has(chosen)) chosen++;
    }
    used.add(chosen);
    assigned.set(item.id, chosen);
    memory.set(item.id, chosen);
  }

  // Bound memory size to avoid unbounded growth over long sessions
  if (memory.size > 512) {
    const activeIds = new Set(items.map((i) => i.id));
    for (const key of memory.keys()) {
      if (!activeIds.has(key)) {
        memory.delete(key);
        if (memory.size <= 256) break;
      }
    }
  }

  return items.map((item) => ({ item, slotIndex: assigned.get(item.id)! }));
}

export function computeAgentPlacements(agents: AgentSession[]): {
  desks: DeskSlot[];
  pinnedSeniorDesks: DeskSlot[];
  meetingSeats: MeetingSeat[];
  placements: AgentPlacement[];
  floorBounds: FloorBounds;
} {
  const deskAgents = agents.filter((a) => a.zone === 'desk').sort(stableSortAgents);
  const meetingAgents = agents.filter((a) => a.zone === 'meeting');
  const restAgents = agents.filter((a) => a.zone === 'rest');
  const attentionAgents = agents.filter((a) => a.zone === 'attention');

  // 1. Pinned Tier 1 Senior desks are ALWAYS rendered
  const seniorDesksBySlot: Record<SeniorSlot, DeskSlot> = {
    'claude-main': { ...SENIOR_PINNED_SLOTS['claude-main'] },
    'agy-main': { ...SENIOR_PINNED_SLOTS['agy-main'] },
  };

  const seniorAgents = deskAgents.filter(
    (a) => a.hierarchy?.tier === 1 || a.isPinnedSenior || Boolean(a.hierarchy?.seniorSlot)
  );
  const juniorAgents = deskAgents.filter(
    (a) => !seniorAgents.includes(a) && (a.hierarchy?.tier === 3 || a.isSubagent)
  );
  const middleAgents = deskAgents.filter(
    (a) => !seniorAgents.includes(a) && !juniorAgents.includes(a)
  );

  const placements: AgentPlacement[] = [];
  const usedSeniorSlots = new Set<SeniorSlot>();

  for (const agent of seniorAgents) {
    const slot: SeniorSlot =
      agent.hierarchy?.seniorSlot || (agent.provider === 'claude' ? 'claude-main' : 'agy-main');
    if (!usedSeniorSlots.has(slot)) {
      usedSeniorSlots.add(slot);
      const deskSlot = seniorDesksBySlot[slot];
      placements.push({
        agent,
        deskSlot,
        targetPosition: deskSlot.seatPosition,
        targetRotationY: Math.PI,
      });
    } else {
      middleAgents.push(agent);
    }
  }

  // 2. Tier 2 Middle Workfloor (12 pre-spawned studio desks in 2x6 grid + sticky seat retention)
  const desks: DeskSlot[] = [];
  const middleSlotCount = MIDDLE_WORKFLOOR_SLOTS.length;

  for (let i = 0; i < middleSlotCount; i++) {
    const pos = MIDDLE_WORKFLOOR_SLOTS[i];
    desks.push({
      id: `middle-desk-${i}`,
      provider: pos.squadHint || (i % 2 === 0 ? 'claude' : 'gemini'),
      position: { x: pos.x, y: 0, z: pos.z },
      rotationY: pos.rot,
      seatPosition: { x: pos.x, y: 0, z: pos.z + 1.05 },
      decorIndex: i,
      variant: 'standard',
    });
  }

  const middleAssignments = assignStickySlots(
    middleAgents,
    defaultSeatMemory.middle,
    (agent, used) => {
      // Prefer a free squad-matching lane within the 12 base desks
      const preferredIdx = MIDDLE_WORKFLOOR_SLOTS.findIndex(
        (s, sIdx) =>
          !used.has(sIdx) &&
          ((agent.provider === 'claude' && s.squadHint === 'claude') ||
            (agent.provider === 'gemini' && s.squadHint === 'gemini'))
      );
      if (preferredIdx >= 0) return preferredIdx;
      return MIDDLE_WORKFLOOR_SLOTS.findIndex((_, sIdx) => !used.has(sIdx));
    }
  );

  let maxMiddleOverflowIdx = -1;
  for (const { item: agent, slotIndex } of middleAssignments) {
    let slot: DeskSlot;
    if (slotIndex < MIDDLE_WORKFLOOR_SLOTS.length) {
      slot = desks[slotIndex];
      slot.provider = agent.provider;
      slot.squadColor = agent.squadColor;
    } else {
      const overflowIdx = slotIndex - MIDDLE_WORKFLOOR_SLOTS.length;
      maxMiddleOverflowIdx = Math.max(maxMiddleOverflowIdx, overflowIdx);
      const col = overflowIdx % 4;
      const row = Math.floor(overflowIdx / 4);
      const x = -8.6 + col * 3.4;
      const z = 12.2 + row * 2.4;
      slot = {
        id: `middle-overflow-${overflowIdx}`,
        provider: agent.provider,
        position: { x, y: 0, z },
        rotationY: 0,
        seatPosition: { x, y: 0, z: z + 1.05 },
        decorIndex: slotIndex,
        variant: 'standard',
        squadColor: agent.squadColor,
      };
      desks.push(slot);
    }

    placements.push({
      agent,
      deskSlot: slot,
      targetPosition: slot.seatPosition,
      targetRotationY: Math.PI,
    });
  }

  // 3. Tier 3 Junior Subagent Pods (3x8 pre-spawned grid + sticky seat retention)
  const groupedJuniors = [...juniorAgents].sort((a, b) => {
    const pa = a.parentAgentId || a.hierarchy?.parentAgentId || '';
    const pb = b.parentAgentId || b.hierarchy?.parentAgentId || '';
    if (pa !== pb) return pa.localeCompare(pb);
    return stableSortAgents(a, b);
  });

  const middleOverflowRows =
    maxMiddleOverflowIdx >= 0 ? Math.floor(maxMiddleOverflowIdx / 4) + 1 : 0;
  const southStartZ = 12.6 + middleOverflowRows * 2.5;
  let maxOccupiedZ = BASE_FLOOR_BOUNDS.maxZ;

  // Always pre-spawn all 24 Junior Lab pods (3 x 8) across the remaining workfloor
  const preSpawnJuniorCount = JUNIOR_BASE_POD_SLOTS.length;
  const preSpawnedJuniorPods: DeskSlot[] = [];
  for (let i = 0; i < preSpawnJuniorCount; i++) {
    const pos = JUNIOR_BASE_POD_SLOTS[i];
    const pod: DeskSlot = {
      id: `junior-pod-${i}`,
      provider: i % 2 === 0 ? 'claude' : 'gemini',
      position: { x: pos.x, y: 0, z: pos.z },
      rotationY: 0,
      seatPosition: { x: pos.x, y: 0, z: pos.z + 0.78 },
      decorIndex: i,
      variant: 'junior-pod',
      squadColor: PROVIDER_COLORS[i % 2 === 0 ? 'claude' : 'gemini'].primary,
    };
    preSpawnedJuniorPods.push(pod);
    desks.push(pod);
  }

  const juniorAssignments = assignStickySlots(groupedJuniors, defaultSeatMemory.junior);
  for (const { item: agent, slotIndex } of juniorAssignments) {
    let pod: DeskSlot;
    if (slotIndex < preSpawnedJuniorPods.length) {
      pod = preSpawnedJuniorPods[slotIndex];
      pod.provider = agent.provider;
      pod.squadColor = agent.squadColor || PROVIDER_COLORS[agent.provider].primary;
    } else {
      const ov = slotIndex - JUNIOR_BASE_POD_SLOTS.length;
      const col = ov % 8;
      const row = Math.floor(ov / 8);
      const x = -10.25 + col * 1.85;
      const z = southStartZ + row * 2.2;
      maxOccupiedZ = Math.max(maxOccupiedZ, z + 2.4);
      pod = {
        id: `junior-pod-${slotIndex}`,
        provider: agent.provider,
        position: { x, y: 0, z },
        rotationY: 0,
        seatPosition: { x, y: 0, z: z + 0.78 },
        decorIndex: slotIndex,
        variant: 'junior-pod',
        squadColor: agent.squadColor || PROVIDER_COLORS[agent.provider].primary,
      };
      desks.push(pod);
    }

    placements.push({
      agent,
      deskSlot: pod,
      targetPosition: pod.seatPosition,
      targetRotationY: Math.PI,
    });
  }

  if (middleOverflowRows > 0) {
    maxOccupiedZ = Math.max(maxOccupiedZ, southStartZ + 1.5);
  }

  // 4. Meeting Room (sticky seats)
  const sortedMeetingAgents = [...meetingAgents].sort(stableSortAgents);
  const meetingSeats = buildMeetingSeats(Math.max(7, sortedMeetingAgents.length + 1));
  const agentSeatsCount = Math.max(1, meetingSeats.length - 1);
  const meetingAssignments = assignStickySlots(sortedMeetingAgents, defaultSeatMemory.meeting);
  for (const { item: agent, slotIndex } of meetingAssignments) {
    const seat = meetingSeats[1 + (slotIndex % agentSeatsCount)];
    placements.push({
      agent,
      meetingSeat: seat,
      targetPosition: seat.position,
      targetRotationY: seat.rotationY,
    });
  }

  // 5. Rest Lounge (sticky spots)
  const sortedRestAgents = [...restAgents].sort(stableSortAgents);
  const restAssignments = assignStickySlots(sortedRestAgents, defaultSeatMemory.rest);
  for (const { item: agent, slotIndex } of restAssignments) {
    const spot = REST_LOUNGE_SPOTS[slotIndex % REST_LOUNGE_SPOTS.length];
    const overflow = Math.floor(slotIndex / REST_LOUNGE_SPOTS.length);
    placements.push({
      agent,
      restSpot: spot,
      targetPosition: {
        x: spot.position.x - overflow * 0.7,
        y: 0,
        z: spot.position.z + overflow * 0.5,
      },
      targetRotationY: spot.rotationY,
    });
  }

  // 6. Attention Corner (sticky spots)
  const sortedAttentionAgents = [...attentionAgents].sort(stableSortAgents);
  const attentionAssignments = assignStickySlots(
    sortedAttentionAgents,
    defaultSeatMemory.attention
  );
  for (const { item: agent, slotIndex } of attentionAssignments) {
    const spot = ATTENTION_CORNER_SPOTS[slotIndex % ATTENTION_CORNER_SPOTS.length];
    const overflow = Math.floor(slotIndex / ATTENTION_CORNER_SPOTS.length);
    placements.push({
      agent,
      targetPosition: {
        x: spot.position.x - overflow * 1.1,
        y: 0,
        z: spot.position.z - overflow * 0.6,
      },
      targetRotationY: spot.rotationY,
    });
  }

  // Desk-to-desk visit only for explicit meeting/execution handoffs (delegation pulses keep pods tidy)
  for (const p of placements) {
    if (!p.agent.handoffTargetId) continue;
    const target = placements.find((other) => other.agent.id === p.agent.handoffTargetId);
    if (!target) continue;
    const standX = target.targetPosition.x + 1.15;
    const standZ = target.targetPosition.z + 0.35;
    p.targetPosition = { x: standX, y: 0, z: standZ };
    p.targetRotationY = Math.atan2(
      target.targetPosition.x - standX,
      target.targetPosition.z - standZ
    );
  }

  const pinnedSeniorDesks = [seniorDesksBySlot['claude-main'], seniorDesksBySlot['agy-main']];
  const floorBounds: FloorBounds = {
    ...BASE_FLOOR_BOUNDS,
    maxZ: maxOccupiedZ,
  };

  return { desks, pinnedSeniorDesks, meetingSeats, placements, floorBounds };
}

export type CameraPreset =
  | 'overview'
  | 'command'
  | 'meeting'
  | 'desks'
  | 'juniors'
  | 'rest'
  | 'attention';

export const ISO_POLAR_ANGLE = Math.PI / 3.15;
export const ISO_BASE_AZIMUTH = Math.PI / 4;

export const CAMERA_PRESETS: Record<
  CameraPreset,
  { target: [number, number, number]; distance: number; azimuth: number }
> = {
  overview: { target: [0, 0.4, 0], distance: 37, azimuth: ISO_BASE_AZIMUTH },
  command: { target: [6.8, 0.7, -8.2], distance: 15, azimuth: ISO_BASE_AZIMUTH },
  meeting: {
    target: [MEETING_TABLE_CENTER.x, 0.4, MEETING_TABLE_CENTER.z],
    distance: 14.5,
    azimuth: ISO_BASE_AZIMUTH,
  },
  desks: { target: [-3.5, 0.4, -0.8], distance: 22, azimuth: ISO_BASE_AZIMUTH },
  juniors: { target: [-3.8, 0.4, 6.8], distance: 18, azimuth: ISO_BASE_AZIMUTH },
  rest: {
    target: [REST_ROOM_CENTER.x, 0.4, REST_ROOM_CENTER.z],
    distance: 18,
    azimuth: ISO_BASE_AZIMUTH,
  },
  attention: {
    target: [ATTENTION_CORNER_CENTER.x, 0.4, ATTENTION_CORNER_CENTER.z],
    distance: 15.5,
    azimuth: ISO_BASE_AZIMUTH,
  },
};
