import React, { useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import type { AgentSession } from '../../shared/types';
import {
  MEETING_DOORWAY_INSIDE,
  MEETING_DOORWAY_OUTSIDE,
  OFFICE_ENTRANCE_HALL,
  OFFICE_ENTRANCE_INSIDE,
  OFFICE_ENTRANCE_OUTSIDE,
  PROVIDER_COLORS,
  REST_DOORWAY_INSIDE,
  REST_DOORWAY_OUTSIDE,
  STATUS_COLORS,
  type Vec3,
} from './roomLayout';

interface AgentAvatarProps {
  agent: AgentSession;
  targetPosition: Vec3;
  targetRotationY: number;
  selected: boolean;
  dimmed?: boolean;
  totalAgents?: number;
  isSpeaking?: boolean;
  enterFromDoor?: boolean;
  enterStagger?: number;
  departing?: boolean;
  departStagger?: number;
  onDeparted?: (agentId: string) => void;
  onSelect: (agentId: string) => void;
}

const _tmpVec = new THREE.Vector3();

type HairStyle = 'short' | 'ponytail' | 'bob' | 'curly' | 'spiky' | 'beanie';
type OutfitStyle = 'hoodie' | 'collar' | 'jacket' | 'sweater' | 'tee';
type Accessory = 'none' | 'glasses' | 'headphones' | 'lanyard';

const HAIR_COLORS = ['#2a1e17', '#1a191b', '#6b3e26', '#b6864c', '#4a3525', '#767a84'];
const SKIN_TONES = ['#f2d2b6', '#e6bd98', '#d29e74', '#a87451', '#f6dec8'];
const TOP_PALETTE = [
  '#d97757', // terracotta
  '#17a598', // teal
  '#2563eb', // cobalt
  '#6d5ba6', // muted plum
  '#4d8b6f', // sage green
  '#c95d63', // dusty rose
  '#3b7ea1', // steel blue
  '#c78c48', // ochre
  '#4f5d75', // slate jacket
  '#e08e45', // warm amber
];
const PANTS_PALETTE = ['#1f232a', '#2c3b52', '#47433c', '#333b38', '#3c2f2f'];
const SHOE_PALETTE = ['#e4e4e7', '#27272a', '#7c5c43', '#334155'];
const BEANIE_PALETTE = ['#c95d63', '#3b7ea1', '#4d8b6f', '#c78c48', '#3f3f46'];
const HAIR_STYLES: HairStyle[] = ['short', 'ponytail', 'bob', 'curly', 'spiky', 'beanie'];
const OUTFIT_STYLES: OutfitStyle[] = ['hoodie', 'collar', 'jacket', 'sweater', 'tee'];
const ACCESSORIES: Accessory[] = ['none', 'glasses', 'headphones', 'lanyard', 'glasses', 'none'];

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function shortestAngleDelta(current: number, target: number): number {
  let diff = ((target - current + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function formatFolderPath(cwd: string): string {
  if (!cwd) return 'No workspace folder';
  return cwd.replace(/^\/Users\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
}

function tierBadgeOf(agent: AgentSession): 'SR' | 'MID' | 'JR' {
  const tier = agent.hierarchy?.tier;
  if (tier === 1 || agent.isPinnedSenior) return 'SR';
  if (tier === 3 || agent.isSubagent) return 'JR';
  return 'MID';
}

function formatCompactMetrics(agent: AgentSession): string | null {
  const parts: string[] = [];
  if (typeof agent.durationMs === 'number' && agent.durationMs >= 1000) {
    const secs = Math.floor(agent.durationMs / 1000);
    if (secs >= 60) {
      parts.push(`${Math.floor(secs / 60)}m ${secs % 60}s`);
    } else {
      parts.push(`${secs}s`);
    }
  }
  if (typeof agent.totalTokens === 'number' && agent.totalTokens > 0) {
    parts.push(
      agent.totalTokens >= 1000
        ? `${(agent.totalTokens / 1000).toFixed(1)}k tok`
        : `${agent.totalTokens} tok`
    );
  }
  if (typeof agent.toolCallCount === 'number' && agent.toolCallCount > 0) {
    parts.push(`${agent.toolCallCount} tools`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function zoneLabel(zone: AgentSession['zone']): string {
  if (zone === 'attention') return 'Near Corner · Asking You';
  if (zone === 'meeting') return 'Meeting Room';
  if (zone === 'rest') return 'Rest Lounge';
  return 'PC Desk · Active';
}

function shortAgentStatus(agent: AgentSession): string {
  if (agent.inMeeting) return 'Meeting';
  if (agent.status === 'working') {
    const raw = (agent.currentAction || '').trim();
    if (raw) {
      return raw.length > 20 ? `${raw.slice(0, 19)}…` : raw;
    }
    return 'Working';
  }
  if (agent.status === 'waiting') return 'Waiting';
  if (agent.status === 'error') return 'Error';
  if (agent.zone === 'rest') return 'Resting';
  return 'Idle';
}

const AgentAvatarImpl: React.FC<AgentAvatarProps> = ({
  agent,
  targetPosition,
  targetRotationY,
  selected,
  dimmed = false,
  totalAgents = 0,
  isSpeaking = false,
  enterFromDoor = false,
  enterStagger = 0,
  departing = false,
  departStagger = 0,
  onDeparted,
  onSelect,
}) => {
  const groupRef = useRef<THREE.Group>(null);
  const bodyRef = useRef<THREE.Group>(null);
  const headRef = useRef<THREE.Group>(null);
  const leftArmRef = useRef<THREE.Mesh>(null);
  const rightArmRef = useRef<THREE.Mesh>(null);
  const leftLegRef = useRef<THREE.Mesh>(null);
  const rightLegRef = useRef<THREE.Mesh>(null);

  const [hovered, setHovered] = useState(false);

  const buildEntranceWaypoints = (zone: AgentSession['zone'], dest: Vec3): THREE.Vector3[] => {
    const path: THREE.Vector3[] = [
      new THREE.Vector3(OFFICE_ENTRANCE_INSIDE.x, 0, OFFICE_ENTRANCE_INSIDE.z),
      new THREE.Vector3(OFFICE_ENTRANCE_HALL.x, 0, OFFICE_ENTRANCE_HALL.z),
    ];
    if (zone === 'meeting') {
      path.push(
        new THREE.Vector3(MEETING_DOORWAY_OUTSIDE.x, 0, MEETING_DOORWAY_OUTSIDE.z),
        new THREE.Vector3(MEETING_DOORWAY_INSIDE.x, 0, MEETING_DOORWAY_INSIDE.z)
      );
    } else if (zone === 'rest') {
      path.push(
        new THREE.Vector3(REST_DOORWAY_OUTSIDE.x, 0, REST_DOORWAY_OUTSIDE.z),
        new THREE.Vector3(REST_DOORWAY_INSIDE.x, 0, REST_DOORWAY_INSIDE.z)
      );
    }
    path.push(new THREE.Vector3(dest.x, 0, dest.z));
    return path;
  };

  const buildExitWaypoints = (zone: AgentSession['zone']): THREE.Vector3[] => {
    const path: THREE.Vector3[] = [];
    if (zone === 'meeting') {
      path.push(
        new THREE.Vector3(MEETING_DOORWAY_INSIDE.x, 0, MEETING_DOORWAY_INSIDE.z),
        new THREE.Vector3(MEETING_DOORWAY_OUTSIDE.x, 0, MEETING_DOORWAY_OUTSIDE.z)
      );
    } else if (zone === 'rest') {
      path.push(
        new THREE.Vector3(REST_DOORWAY_INSIDE.x, 0, REST_DOORWAY_INSIDE.z),
        new THREE.Vector3(REST_DOORWAY_OUTSIDE.x, 0, REST_DOORWAY_OUTSIDE.z)
      );
    }
    path.push(
      new THREE.Vector3(OFFICE_ENTRANCE_HALL.x, 0, OFFICE_ENTRANCE_HALL.z),
      new THREE.Vector3(OFFICE_ENTRANCE_INSIDE.x, 0, OFFICE_ENTRANCE_INSIDE.z),
      new THREE.Vector3(OFFICE_ENTRANCE_OUTSIDE.x, 0, OFFICE_ENTRANCE_OUTSIDE.z + 0.8)
    );
    return path;
  };

  const currentPos = useRef(
    enterFromDoor
      ? new THREE.Vector3(
          OFFICE_ENTRANCE_OUTSIDE.x + (enterStagger % 2 === 0 ? -0.25 : 0.25),
          0,
          OFFICE_ENTRANCE_OUTSIDE.z + enterStagger * 0.9
        )
      : new THREE.Vector3(targetPosition.x, 0, targetPosition.z)
  );
  const currentRotY = useRef(enterFromDoor ? Math.PI : targetRotationY);
  const isRunningRef = useRef(enterFromDoor);
  const departedNotifiedRef = useRef(false);
  const departingActiveRef = useRef(false);
  const departWaveRemainingRef = useRef(0);
  const waypoints = useRef<THREE.Vector3[]>(
    enterFromDoor ? buildEntranceWaypoints(agent.zone, targetPosition) : []
  );
  const lastZone = useRef(agent.zone);

  useMemo(() => {
    if (departing) {
      if (!departingActiveRef.current) {
        departingActiveRef.current = true;
        departWaveRemainingRef.current = 0.85;
        isRunningRef.current = false;
        waypoints.current = buildExitWaypoints(lastZone.current);
      }
      return;
    }

    const dest = new THREE.Vector3(targetPosition.x, 0, targetPosition.z);
    if (lastZone.current !== agent.zone) {
      const path: THREE.Vector3[] = [];
      if (lastZone.current === 'rest' && agent.zone !== 'rest') {
        path.push(
          new THREE.Vector3(REST_DOORWAY_INSIDE.x, 0, REST_DOORWAY_INSIDE.z),
          new THREE.Vector3(REST_DOORWAY_OUTSIDE.x, 0, REST_DOORWAY_OUTSIDE.z)
        );
      } else if (lastZone.current === 'meeting' && agent.zone !== 'meeting') {
        path.push(
          new THREE.Vector3(MEETING_DOORWAY_INSIDE.x, 0, MEETING_DOORWAY_INSIDE.z),
          new THREE.Vector3(MEETING_DOORWAY_OUTSIDE.x, 0, MEETING_DOORWAY_OUTSIDE.z)
        );
      }
      if (agent.zone === 'rest' && lastZone.current !== 'rest') {
        path.push(
          new THREE.Vector3(REST_DOORWAY_OUTSIDE.x, 0, REST_DOORWAY_OUTSIDE.z),
          new THREE.Vector3(REST_DOORWAY_INSIDE.x, 0, REST_DOORWAY_INSIDE.z)
        );
      } else if (agent.zone === 'meeting' && lastZone.current !== 'meeting') {
        path.push(
          new THREE.Vector3(MEETING_DOORWAY_OUTSIDE.x, 0, MEETING_DOORWAY_OUTSIDE.z),
          new THREE.Vector3(MEETING_DOORWAY_INSIDE.x, 0, MEETING_DOORWAY_INSIDE.z)
        );
      }
      path.push(dest);
      waypoints.current = path;
      // Brisk run when gathering into a meeting or moving out of a meeting
      if (agent.zone === 'meeting' || lastZone.current === 'meeting') {
        isRunningRef.current = true;
      }
      lastZone.current = agent.zone;
    } else if (waypoints.current.length === 0) {
      if (currentPos.current.distanceTo(dest) > 0.05) {
        waypoints.current = [dest];
      }
    } else {
      waypoints.current[waypoints.current.length - 1] = dest;
    }
  }, [departing, agent.zone, targetPosition.x, targetPosition.z]);

  const palette = PROVIDER_COLORS[agent.provider];
  const statusColor = STATUS_COLORS[agent.status] || '#71717a';

  // Deterministic diverse character design per agent ID
  const appearance = useMemo(() => {
    const h1 = hashString(agent.id);
    const h2 = hashString(agent.id + ':style');
    const h3 = hashString(agent.id + ':acc');
    const hairStyle = HAIR_STYLES[h1 % HAIR_STYLES.length];
    const outfitStyle = OUTFIT_STYLES[h2 % OUTFIT_STYLES.length];
    const accessory = ACCESSORIES[h3 % ACCESSORIES.length];
    const topColor = TOP_PALETTE[(h1 >> 3) % TOP_PALETTE.length];
    const innerColor = (h2 & 1) === 0 ? '#f4f4f5' : '#e4e4e7';
    const heightScale = 0.95 + ((h3 % 11) / 100); // 0.95 .. 1.05

    return {
      hairColor: HAIR_COLORS[(h1 >> 5) % HAIR_COLORS.length],
      skin: SKIN_TONES[(h2 >> 3) % SKIN_TONES.length],
      hairStyle,
      outfitStyle,
      accessory: hairStyle === 'beanie' && accessory === 'headphones' ? 'glasses' : accessory,
      topColor,
      innerColor,
      pantsColor: PANTS_PALETTE[(h2 >> 6) % PANTS_PALETTE.length],
      shoeColor: SHOE_PALETTE[(h3 >> 4) % SHOE_PALETTE.length],
      beanieColor: BEANIE_PALETTE[(h3 >> 2) % BEANIE_PALETTE.length],
      stripeColor: '#f5f3ee',
      heightScale,
    };
  }, [agent.id]);

  useFrame(({ clock }, rawDelta) => {
    const delta = Math.min(rawDelta, 0.05);
    const t = clock.getElapsedTime();
    let walking = false;
    const isWavingBye = departing && departWaveRemainingRef.current > 0;
    if (isWavingBye) {
      departWaveRemainingRef.current = Math.max(0, departWaveRemainingRef.current - delta);
    }
    const running = isRunningRef.current;

    if (!isWavingBye && waypoints.current.length > 0) {
      const next = waypoints.current[0];
      _tmpVec.subVectors(next, currentPos.current);
      const dist = _tmpVec.length();
      const speed = departing
        ? 4.6 + (departStagger % 3) * 0.45
        : running
          ? 6.4
          : 4.4;
      if (dist <= speed * delta + 0.04) {
        currentPos.current.copy(next);
        waypoints.current.shift();
        if (waypoints.current.length === 0) {
          isRunningRef.current = false;
          if (departing && !departedNotifiedRef.current) {
            departedNotifiedRef.current = true;
            onDeparted?.(agent.id);
          }
        }
      } else {
        walking = true;
        _tmpVec.normalize().multiplyScalar(speed * delta);
        currentPos.current.add(_tmpVec);
        const moveYaw = Math.atan2(_tmpVec.x, _tmpVec.z);
        currentRotY.current +=
          shortestAngleDelta(currentRotY.current, moveYaw) * Math.min(1, delta * (running ? 14 : 10));
      }
    } else if (isWavingBye) {
      // Friendly goodbye wave in place before turning to walk out the front door
      isRunningRef.current = false;
      currentRotY.current +=
        shortestAngleDelta(currentRotY.current, 0.35) * Math.min(1, delta * 8);
    } else {
      isRunningRef.current = false;
      if (departing && !departedNotifiedRef.current) {
        departedNotifiedRef.current = true;
        onDeparted?.(agent.id);
      }
      currentRotY.current +=
        shortestAngleDelta(currentRotY.current, targetRotationY) * Math.min(1, delta * 8);
    }

    if (groupRef.current) {
      groupRef.current.position.set(currentPos.current.x, 0, currentPos.current.z);
      groupRef.current.rotation.y = currentRotY.current;
    }

    if (bodyRef.current) {
      if (walking && running) {
        bodyRef.current.position.y = 0.08 + Math.abs(Math.sin(t * 18)) * 0.13;
        bodyRef.current.rotation.x += (0.18 - bodyRef.current.rotation.x) * Math.min(1, delta * 12);
      } else if (walking) {
        bodyRef.current.position.y = 0.06 + Math.abs(Math.sin(t * 11)) * 0.08;
        bodyRef.current.rotation.x += (0.04 - bodyRef.current.rotation.x) * Math.min(1, delta * 10);
      } else if (agent.zone === 'attention' || agent.status === 'waiting') {
        bodyRef.current.position.y = 0.04 + Math.max(0, Math.sin(t * 5.2)) * 0.09;
        bodyRef.current.rotation.x += (0 - bodyRef.current.rotation.x) * Math.min(1, delta * 10);
      } else {
        bodyRef.current.position.y = 0.04 + Math.sin(t * 2 + currentPos.current.x) * 0.012;
        bodyRef.current.rotation.x += (0 - bodyRef.current.rotation.x) * Math.min(1, delta * 10);
      }
    }

    if (headRef.current) {
      if (agent.zone === 'attention' && !walking) {
        headRef.current.rotation.y = Math.sin(t * 2.4) * 0.08;
        headRef.current.rotation.x = -0.08;
      } else if (agent.inMeeting && !walking) {
        headRef.current.rotation.y = Math.sin(t * 1.3 + currentPos.current.z) * 0.16;
        headRef.current.rotation.x = 0;
      } else if (agent.status === 'working' && !walking) {
        headRef.current.rotation.y = Math.sin(t * 2.1) * 0.1;
        headRef.current.rotation.x = 0;
      } else {
        headRef.current.rotation.y = 0;
        headRef.current.rotation.x = 0;
      }
    }

    if (leftArmRef.current && rightArmRef.current) {
      if (walking && running) {
        leftArmRef.current.rotation.x = Math.sin(t * 18) * 1.05;
        rightArmRef.current.rotation.x = -Math.sin(t * 18) * 1.05;
        rightArmRef.current.rotation.z = 0;
      } else if (walking) {
        leftArmRef.current.rotation.x = Math.sin(t * 11) * 0.6;
        rightArmRef.current.rotation.x = -Math.sin(t * 11) * 0.6;
        rightArmRef.current.rotation.z = 0;
      } else if (isWavingBye || agent.zone === 'attention' || agent.status === 'waiting') {
        leftArmRef.current.rotation.x = -0.2;
        rightArmRef.current.rotation.x = -2.55;
        rightArmRef.current.rotation.z = -0.25 + Math.sin(t * 10) * 0.3;
      } else if ((isSpeaking || Boolean(agent.handoffLabel)) && !walking) {
        // Active speaker or desk-to-desk handoff gesturing
        leftArmRef.current.rotation.x = -0.65 + Math.sin(t * 5.2) * 0.22;
        rightArmRef.current.rotation.x = -0.8 + Math.cos(t * 5.8) * 0.25;
        rightArmRef.current.rotation.z = 0;
      } else if (agent.status === 'working' && !agent.inMeeting) {
        leftArmRef.current.rotation.x = -0.95 + Math.sin(t * 13) * 0.14;
        rightArmRef.current.rotation.x = -0.95 + Math.cos(t * 13) * 0.14;
        rightArmRef.current.rotation.z = 0;
      } else {
        leftArmRef.current.rotation.x = -0.35;
        rightArmRef.current.rotation.x = -0.35;
        rightArmRef.current.rotation.z = 0;
      }
    }

    if (leftLegRef.current && rightLegRef.current) {
      if (walking && running) {
        leftLegRef.current.rotation.x = -Math.sin(t * 18) * 0.92;
        rightLegRef.current.rotation.x = Math.sin(t * 18) * 0.92;
      } else if (walking) {
        leftLegRef.current.rotation.x = -Math.sin(t * 11) * 0.55;
        rightLegRef.current.rotation.x = Math.sin(t * 11) * 0.55;
      } else {
        leftLegRef.current.rotation.x = 0;
        rightLegRef.current.rotation.x = 0;
      }
    }
  });

  const isProminent =
    selected ||
    hovered ||
    Boolean(departing) ||
    agent.status === 'working' ||
    agent.status === 'waiting' ||
    agent.inMeeting;

  const armColor = appearance.outfitStyle === 'tee' ? appearance.skin : appearance.topColor;

  return (
    <group
      ref={groupRef}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(agent.id);
      }}
      onPointerOver={(e) => {
        e.stopPropagation();
        setHovered(true);
        document.body.style.cursor = 'pointer';
      }}
      onPointerOut={() => {
        setHovered(false);
        document.body.style.cursor = 'auto';
      }}
    >
      {/* Subtle Selection Ring */}
      {selected && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.03, 0]}>
          <ringGeometry args={[0.45, 0.58, 28]} />
          <meshBasicMaterial color={palette.primary} side={THREE.DoubleSide} />
        </mesh>
      )}

      {/* Speaking Ring in Meeting Room */}
      {isSpeaking && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.032, 0]}>
          <ringGeometry args={[0.44, 0.58, 28]} />
          <meshBasicMaterial color="#14b8a6" side={THREE.DoubleSide} />
        </mesh>
      )}

      {/* Attention Floor Ring when agent needs user input */}
      {(agent.zone === 'attention' || agent.status === 'waiting') && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.028, 0]}>
          <ringGeometry args={[0.42, 0.56, 28]} />
          <meshBasicMaterial color="#f59e0b" side={THREE.DoubleSide} />
        </mesh>
      )}

      {/* Diverse Stylized Voxel-Office Character */}
      <group ref={bodyRef} scale={[1, appearance.heightScale, 1]}>
        {/* Legs + Distinct Shoes */}
        <group position={[0, 0, 0]}>
          <mesh ref={leftLegRef} position={[-0.12, 0.34, 0]} castShadow>
            <boxGeometry args={[0.2, 0.46, 0.22]} />
            <meshStandardMaterial color={appearance.pantsColor} roughness={0.85} />
          </mesh>
          <mesh ref={rightLegRef} position={[0.12, 0.34, 0]} castShadow>
            <boxGeometry args={[0.2, 0.46, 0.22]} />
            <meshStandardMaterial color={appearance.pantsColor} roughness={0.85} />
          </mesh>
          {/* Sneakers */}
          <mesh position={[-0.12, 0.08, 0.03]} castShadow>
            <boxGeometry args={[0.21, 0.12, 0.28]} />
            <meshStandardMaterial color={appearance.shoeColor} roughness={0.75} />
          </mesh>
          <mesh position={[0.12, 0.08, 0.03]} castShadow>
            <boxGeometry args={[0.21, 0.12, 0.28]} />
            <meshStandardMaterial color={appearance.shoeColor} roughness={0.75} />
          </mesh>
        </group>

        {/* Torso & Varied Outfits */}
        <mesh position={[0, 0.9, 0]} castShadow>
          <boxGeometry args={[0.52, 0.66, 0.28]} />
          <meshStandardMaterial color={appearance.topColor} roughness={0.76} />
        </mesh>

        {/* Outfit Details */}
        {appearance.outfitStyle === 'hoodie' && (
          <>
            {/* Hood resting on upper back */}
            <mesh position={[0, 1.18, -0.15]} castShadow>
              <boxGeometry args={[0.4, 0.16, 0.16]} />
              <meshStandardMaterial color={appearance.topColor} roughness={0.82} />
            </mesh>
            {/* Front kangaroo pocket */}
            <mesh position={[0, 0.72, 0.15]}>
              <boxGeometry args={[0.32, 0.16, 0.03]} />
              <meshStandardMaterial color={appearance.topColor} roughness={0.88} />
            </mesh>
          </>
        )}

        {appearance.outfitStyle === 'jacket' && (
          /* Open jacket showing crisp inner shirt front */
          <mesh position={[0, 0.9, 0.145]}>
            <boxGeometry args={[0.22, 0.62, 0.025]} />
            <meshStandardMaterial color={appearance.innerColor} roughness={0.75} />
          </mesh>
        )}

        {appearance.outfitStyle === 'collar' && (
          <>
            {/* Crisp white shirt collar + subtle provider tie/accent */}
            <mesh position={[0, 1.2, 0.08]}>
              <boxGeometry args={[0.34, 0.09, 0.18]} />
              <meshStandardMaterial color="#f4f4f5" roughness={0.7} />
            </mesh>
            <mesh position={[0, 0.96, 0.15]}>
              <boxGeometry args={[0.08, 0.34, 0.02]} />
              <meshStandardMaterial color={palette.primary} roughness={0.65} />
            </mesh>
          </>
        )}

        {appearance.outfitStyle === 'sweater' && (
          /* Horizontal sweater chest stripe */
          <mesh position={[0, 0.96, 0.0]}>
            <boxGeometry args={[0.535, 0.12, 0.295]} />
            <meshStandardMaterial color={appearance.stripeColor} roughness={0.8} />
          </mesh>
        )}

        {appearance.accessory === 'lanyard' && (
          /* Subtle provider-colored office badge lanyard */
          <group position={[0.09, 0.88, 0.155]}>
            <mesh position={[0, 0.14, 0]}>
              <boxGeometry args={[0.03, 0.3, 0.015]} />
              <meshStandardMaterial color={palette.primary} />
            </mesh>
            <mesh position={[0, -0.02, 0.005]}>
              <boxGeometry args={[0.1, 0.13, 0.02]} />
              <meshStandardMaterial color="#f8fafc" />
            </mesh>
          </group>
        )}

        {/* Arms (short-sleeve tee shows sleeves + skin arms; long-sleeve shows full top color) */}
        <mesh ref={leftArmRef} position={[-0.36, 0.88, 0]} castShadow>
          <boxGeometry args={[0.18, 0.56, 0.2]} />
          <meshStandardMaterial color={armColor} roughness={0.76} />
        </mesh>
        <mesh ref={rightArmRef} position={[0.36, 0.88, 0]} castShadow>
          <boxGeometry args={[0.18, 0.56, 0.2]} />
          <meshStandardMaterial color={armColor} roughness={0.76} />
        </mesh>
        {appearance.outfitStyle === 'tee' && (
          <>
            <mesh position={[-0.36, 1.07, 0]}>
              <boxGeometry args={[0.2, 0.22, 0.22]} />
              <meshStandardMaterial color={appearance.topColor} roughness={0.75} />
            </mesh>
            <mesh position={[0.36, 1.07, 0]}>
              <boxGeometry args={[0.2, 0.22, 0.22]} />
              <meshStandardMaterial color={appearance.topColor} roughness={0.75} />
            </mesh>
          </>
        )}

        {/* Head + Varied Hairstyles & Accessories */}
        <group ref={headRef} position={[0, 1.46, 0]}>
          {/* Face / Head */}
          <mesh castShadow>
            <boxGeometry args={[0.46, 0.44, 0.42]} />
            <meshStandardMaterial color={appearance.skin} roughness={0.8} />
          </mesh>

          {/* Voxel Eyes */}
          <mesh position={[-0.1, 0.0, 0.215]}>
            <boxGeometry args={[0.055, 0.065, 0.02]} />
            <meshStandardMaterial color="#18181b" roughness={0.6} />
          </mesh>
          <mesh position={[0.1, 0.0, 0.215]}>
            <boxGeometry args={[0.055, 0.065, 0.02]} />
            <meshStandardMaterial color="#18181b" roughness={0.6} />
          </mesh>

          {/* Glasses Accessory */}
          {appearance.accessory === 'glasses' && (
            <group position={[0, 0.0, 0.225]}>
              <mesh position={[-0.1, 0, 0]}>
                <boxGeometry args={[0.15, 0.11, 0.025]} />
                <meshStandardMaterial color="#18181b" roughness={0.4} />
              </mesh>
              <mesh position={[0.1, 0, 0]}>
                <boxGeometry args={[0.15, 0.11, 0.025]} />
                <meshStandardMaterial color="#18181b" roughness={0.4} />
              </mesh>
              <mesh position={[0, 0.01, 0]}>
                <boxGeometry args={[0.08, 0.025, 0.025]} />
                <meshStandardMaterial color="#18181b" roughness={0.4} />
              </mesh>
              {/* Subtle tinted glass lens */}
              <mesh position={[-0.1, 0, 0.014]}>
                <planeGeometry args={[0.11, 0.075]} />
                <meshStandardMaterial color="#cbd5e1" transparent opacity={0.45} />
              </mesh>
              <mesh position={[0.1, 0, 0.014]}>
                <planeGeometry args={[0.11, 0.075]} />
                <meshStandardMaterial color="#cbd5e1" transparent opacity={0.45} />
              </mesh>
            </group>
          )}

          {/* Over-Ear Developer Headphones */}
          {appearance.accessory === 'headphones' && (
            <group>
              <mesh position={[0, 0.25, 0]}>
                <boxGeometry args={[0.52, 0.05, 0.09]} />
                <meshStandardMaterial color="#27272a" roughness={0.45} />
              </mesh>
              <mesh position={[-0.26, 0.02, 0]}>
                <boxGeometry args={[0.08, 0.2, 0.18]} />
                <meshStandardMaterial color="#27272a" roughness={0.45} />
              </mesh>
              <mesh position={[0.26, 0.02, 0]}>
                <boxGeometry args={[0.08, 0.2, 0.18]} />
                <meshStandardMaterial color="#27272a" roughness={0.45} />
              </mesh>
              {/* Accent earcup trim */}
              <mesh position={[-0.305, 0.02, 0]}>
                <boxGeometry args={[0.02, 0.12, 0.1]} />
                <meshStandardMaterial color={palette.primary} />
              </mesh>
              <mesh position={[0.305, 0.02, 0]}>
                <boxGeometry args={[0.02, 0.12, 0.1]} />
                <meshStandardMaterial color={palette.primary} />
              </mesh>
            </group>
          )}

          {/* 6 Distinct Hairstyles */}
          {appearance.hairStyle === 'short' && (
            <>
              <mesh position={[0, 0.17, -0.02]} castShadow>
                <boxGeometry args={[0.49, 0.18, 0.45]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.88} />
              </mesh>
              <mesh position={[0, 0.04, -0.19]}>
                <boxGeometry args={[0.48, 0.26, 0.1]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.88} />
              </mesh>
            </>
          )}

          {appearance.hairStyle === 'ponytail' && (
            <>
              <mesh position={[0, 0.17, -0.01]} castShadow>
                <boxGeometry args={[0.49, 0.18, 0.45]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
              <mesh position={[0, 0.03, -0.19]}>
                <boxGeometry args={[0.48, 0.34, 0.1]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
              {/* Ponytail tie + tail */}
              <mesh position={[0, 0.04, -0.29]} rotation={[0.25, 0, 0]} castShadow>
                <boxGeometry args={[0.16, 0.34, 0.14]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
              <mesh position={[0, 0.14, -0.25]}>
                <boxGeometry args={[0.18, 0.06, 0.08]} />
                <meshStandardMaterial color={palette.primary} />
              </mesh>
            </>
          )}

          {appearance.hairStyle === 'bob' && (
            <>
              <mesh position={[0, 0.18, 0]} castShadow>
                <boxGeometry args={[0.52, 0.18, 0.47]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
              {/* Side framing locks */}
              <mesh position={[-0.24, -0.02, -0.02]} castShadow>
                <boxGeometry args={[0.09, 0.42, 0.38]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
              <mesh position={[0.24, -0.02, -0.02]} castShadow>
                <boxGeometry args={[0.09, 0.42, 0.38]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
              <mesh position={[0, -0.02, -0.21]} castShadow>
                <boxGeometry args={[0.5, 0.42, 0.1]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.86} />
              </mesh>
            </>
          )}

          {appearance.hairStyle === 'curly' && (
            <>
              <mesh position={[0, 0.22, 0]} castShadow>
                <boxGeometry args={[0.52, 0.22, 0.48]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.92} />
              </mesh>
              <mesh position={[-0.14, 0.31, 0.06]} castShadow>
                <boxGeometry args={[0.22, 0.12, 0.22]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.92} />
              </mesh>
              <mesh position={[0.14, 0.3, -0.05]} castShadow>
                <boxGeometry args={[0.24, 0.14, 0.24]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.92} />
              </mesh>
              <mesh position={[0, 0.05, -0.2]}>
                <boxGeometry args={[0.5, 0.28, 0.1]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.92} />
              </mesh>
            </>
          )}

          {appearance.hairStyle === 'spiky' && (
            <>
              <mesh position={[0, 0.17, -0.02]} castShadow>
                <boxGeometry args={[0.49, 0.16, 0.44]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.85} />
              </mesh>
              <mesh position={[-0.12, 0.28, 0.08]} rotation={[0.2, 0, 0.25]} castShadow>
                <boxGeometry args={[0.16, 0.16, 0.16]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.85} />
              </mesh>
              <mesh position={[0.1, 0.29, 0.1]} rotation={[0.15, 0, -0.2]} castShadow>
                <boxGeometry args={[0.18, 0.18, 0.16]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.85} />
              </mesh>
              <mesh position={[0, 0.04, -0.19]}>
                <boxGeometry args={[0.48, 0.24, 0.1]} />
                <meshStandardMaterial color={appearance.hairColor} roughness={0.85} />
              </mesh>
            </>
          )}

          {appearance.hairStyle === 'beanie' && (
            <>
              {/* Knit studio beanie + folded cuff */}
              <mesh position={[0, 0.22, 0]} castShadow>
                <boxGeometry args={[0.51, 0.22, 0.47]} />
                <meshStandardMaterial color={appearance.beanieColor} roughness={0.92} />
              </mesh>
              <mesh position={[0, 0.13, 0]}>
                <boxGeometry args={[0.53, 0.09, 0.49]} />
                <meshStandardMaterial color={appearance.beanieColor} roughness={0.95} />
              </mesh>
              <mesh position={[0, 0.35, -0.02]}>
                <boxGeometry args={[0.14, 0.1, 0.14]} />
                <meshStandardMaterial color={appearance.beanieColor} roughness={0.95} />
              </mesh>
            </>
          )}
        </group>
      </group>

      {/* Fixed-Scale Crisp Overhead Nameplate + Short Status (always visible for all desk/meeting/review SR, MID & JR agents) */}
      {(selected ||
        hovered ||
        departing ||
        agent.zone !== 'rest' ||
        agent.status === 'waiting' ||
        agent.isPinnedSenior ||
        Boolean(agent.handoffLabel) ||
        totalAgents <= 24) && (
        <Html
          position={[0, 2.22, 0]}
          center
          zIndexRange={[hovered ? 30 : 14, 0]}
          style={{ pointerEvents: 'auto' }}
        >
          <div
            className={`avatar-stack ${dimmed ? 'is-dimmed' : ''}`}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            {hovered && (
              <div className="avatar-hovercard" role="tooltip">
                <div className="hovercard-top">
                  <strong>{agent.name}</strong>
                  <span className="hovercard-provider" style={{ color: palette.primary }}>
                    {palette.label} · {tierBadgeOf(agent)}
                  </span>
                </div>
                <div className="hovercard-row">
                  <span className="hovercard-key">Position</span>
                  <span className="hovercard-val">
                    {agent.role} · {zoneLabel(agent.zone)}
                  </span>
                </div>
                <div className="hovercard-row">
                  <span className="hovercard-key">Folder</span>
                  <span className="hovercard-val mono">{formatFolderPath(agent.cwd)}</span>
                </div>
                {agent.originalName && (
                  <div className="hovercard-row">
                    <span className="hovercard-key">Session</span>
                    <span className="hovercard-val">{agent.originalName}</span>
                  </div>
                )}
                {(agent.currentAction || agent.currentTask) && (
                  <div className="hovercard-row">
                    <span className="hovercard-key">Now</span>
                    <span className="hovercard-val">{agent.currentAction || agent.currentTask}</span>
                  </div>
                )}
                {formatCompactMetrics(agent) && (
                  <div className="hovercard-row">
                    <span className="hovercard-key">Trace</span>
                    <span className="hovercard-val mono">{formatCompactMetrics(agent)}</span>
                  </div>
                )}
              </div>
            )}

            {departing ? (
              <span className="bye-bubble">Bye!</span>
            ) : agent.handoffLabel ? (
              <span className="speaking-bubble">{agent.handoffLabel}</span>
            ) : (
              isSpeaking && <span className="speaking-bubble">Speaking…</span>
            )}

            {agent.status === 'waiting' && (
              <button
                type="button"
                className="attention-bubble"
                title={
                  agent.waitingFor
                    ? `Needs attention: ${agent.waitingFor}`
                    : 'Asking for your attention — click to inspect'
                }
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(agent.id);
                }}
              >
                ??!!!
              </button>
            )}

            <button
              type="button"
              className={`iso-label ${isProminent ? 'is-prominent' : 'is-compact'} ${
                selected ? 'is-selected' : ''
              }`}
              style={{ ['--accent' as string]: agent.squadColor || palette.primary }}
              onClick={(e) => {
                e.stopPropagation();
                onSelect(agent.id);
              }}
            >
              <span className="iso-label-head">
                <span className="iso-label-tier">{tierBadgeOf(agent)}</span>
                <span className="iso-label-name">{agent.name}</span>
                <span className="iso-label-dot" style={{ background: statusColor }} />
              </span>
              <span className="iso-label-status" style={{ color: statusColor }}>
                {shortAgentStatus(agent)}
              </span>
            </button>
          </div>
        </Html>
      )}
    </group>
  );
};

export const AgentAvatar = React.memo(AgentAvatarImpl, (prev, next) => {
  return (
    prev.selected === next.selected &&
    prev.dimmed === next.dimmed &&
    prev.totalAgents === next.totalAgents &&
    prev.isSpeaking === next.isSpeaking &&
    prev.enterFromDoor === next.enterFromDoor &&
    prev.departing === next.departing &&
    prev.targetPosition.x === next.targetPosition.x &&
    prev.targetPosition.y === next.targetPosition.y &&
    prev.targetPosition.z === next.targetPosition.z &&
    prev.targetRotationY === next.targetRotationY &&
    prev.agent.id === next.agent.id &&
    prev.agent.name === next.agent.name &&
    prev.agent.status === next.agent.status &&
    prev.agent.zone === next.agent.zone &&
    prev.agent.inMeeting === next.agent.inMeeting &&
    prev.agent.handoffLabel === next.agent.handoffLabel &&
    prev.agent.squadColor === next.agent.squadColor &&
    prev.agent.isPinnedSenior === next.agent.isPinnedSenior &&
    prev.agent.currentAction === next.agent.currentAction &&
    prev.agent.toolCallCount === next.agent.toolCallCount &&
    prev.agent.hierarchy?.tier === next.agent.hierarchy?.tier
  );
});
