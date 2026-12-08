import React, { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { Text } from '@react-three/drei';
import * as THREE from 'three';
import type { MeetingSession } from '../../shared/types';
import {
  ATTENTION_CORNER_CENTER,
  BASE_FLOOR_BOUNDS,
  COMMAND_DECK_ELEVATION,
  MEETING_TABLE_CENTER,
  OFFICE_ENTRANCE_OUTSIDE,
  type FloorBounds,
} from './roomLayout';
import { shadeHex, type RoomThemeConfig } from './roomTheme';

interface StudioEnvironmentProps {
  meeting: MeetingSession | null;
  theme: RoomThemeConfig;
  floorBounds?: FloorBounds;
  doorOpenUntil?: number;
  taskCount?: number;
  reviewCount?: number;
  onOpenTasks?: () => void;
}

/** Architectural indoor tree in a matte charcoal or terracotta planter */
function StudioTree({
  position,
  scale = 1,
  potColor = '#272c38',
}: {
  position: [number, number, number];
  scale?: number;
  potColor?: string;
}) {
  const clusters: Array<{ pos: [number, number, number]; r: number; color: string }> = [
    { pos: [0, 1.92, 0], r: 0.42, color: '#2f6d4f' },
    { pos: [-0.26, 1.68, 0.16], r: 0.32, color: '#3b835f' },
    { pos: [0.28, 1.72, -0.14], r: 0.34, color: '#285e44' },
    { pos: [0.14, 1.5, 0.25], r: 0.28, color: '#46946b' },
    { pos: [-0.2, 1.54, -0.22], r: 0.29, color: '#347454' },
    { pos: [0.04, 2.2, 0.04], r: 0.26, color: '#52a376' },
  ];

  return (
    <group position={position} scale={scale}>
      <mesh position={[0, 0.34, 0]} castShadow receiveShadow>
        <cylinderGeometry args={[0.32, 0.25, 0.68, 16]} />
        <meshStandardMaterial color={potColor} roughness={0.72} />
      </mesh>
      <mesh position={[0, 0.68, 0]}>
        <cylinderGeometry args={[0.28, 0.28, 0.03, 12]} />
        <meshStandardMaterial color="#3b2d22" roughness={0.95} />
      </mesh>
      <mesh position={[0, 1.22, 0]} castShadow>
        <cylinderGeometry args={[0.05, 0.08, 1.12, 8]} />
        <meshStandardMaterial color="#5a3f2b" roughness={0.86} />
      </mesh>
      {clusters.map((c, idx) => (
        <mesh key={idx} position={c.pos} castShadow receiveShadow>
          <dodecahedronGeometry args={[c.r, 0]} />
          <meshStandardMaterial color={c.color} roughness={0.78} />
        </mesh>
      ))}
    </group>
  );
}

/** Low architectural snake-plant trough for clean zone dividers */
function PlanterBox({
  position,
  rotationY = 0,
  length = 2.4,
}: {
  position: [number, number, number];
  rotationY?: number;
  length?: number;
}) {
  const leafCount = Math.max(3, Math.round(length * 2.5));
  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      <mesh position={[0, 0.28, 0]} castShadow receiveShadow>
        <boxGeometry args={[0.42, 0.56, length]} />
        <meshStandardMaterial color="#1f2533" roughness={0.68} />
      </mesh>
      <mesh position={[0, 0.57, 0]}>
        <boxGeometry args={[0.36, 0.03, length - 0.08]} />
        <meshStandardMaterial color="#3d2e22" roughness={0.95} />
      </mesh>
      {Array.from({ length: leafCount }).map((_, idx) => {
        const z = -length / 2 + 0.28 + (idx / Math.max(1, leafCount - 1)) * (length - 0.56);
        const h = 0.52 + (idx % 3) * 0.14;
        return (
          <mesh
            key={idx}
            position={[(idx % 2 === 0 ? 0.06 : -0.06), 0.58 + h / 2, z]}
            rotation={[(idx % 2 === 0 ? 0.08 : -0.08), idx * 0.6, (idx % 3 - 1) * 0.08]}
            castShadow
          >
            <coneGeometry args={[0.075, h, 4]} />
            <meshStandardMaterial
              color={idx % 2 === 0 ? '#3f8a66' : '#2d7254'}
              roughness={0.72}
            />
          </mesh>
        );
      })}
    </group>
  );
}

/** Vertical slatted oak/walnut acoustic wall panel */
function SlattedWoodPanel({
  position,
  rotationY = 0,
  width,
  height = 3.2,
  slatCount = 14,
  woodColor = '#8c5e3a',
}: {
  position: [number, number, number];
  rotationY?: number;
  width: number;
  height?: number;
  slatCount?: number;
  woodColor?: string;
}) {
  const slats = useMemo(() => {
    const arr: number[] = [];
    for (let i = 0; i < slatCount; i++) {
      arr.push(-width / 2 + ((i + 0.5) / slatCount) * width);
    }
    return arr;
  }, [width, slatCount]);

  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      {/* Dark acoustic felt backing */}
      <mesh position={[0, 0, -0.02]}>
        <boxGeometry args={[width, height, 0.04]} />
        <meshStandardMaterial color="#161b26" roughness={0.92} />
      </mesh>
      {slats.map((x, idx) => (
        <mesh key={idx} position={[x, 0, 0.025]} castShadow receiveShadow>
          <boxGeometry args={[(width / slatCount) * 0.56, height - 0.06, 0.055]} />
          <meshStandardMaterial color={woodColor} roughness={0.66} />
        </mesh>
      ))}
    </group>
  );
}

/** NOC Server Rack with animated telemetry LEDs */
function ServerRack({ position }: { position: [number, number, number] }) {
  const ledRefs = useRef<Array<THREE.MeshStandardMaterial | null>>([]);

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    ledRefs.current.forEach((mat, idx) => {
      if (!mat) return;
      const pulse = 0.45 + 0.55 * Math.sin(t * (2.6 + idx * 0.7) + idx * 1.4);
      mat.emissiveIntensity = pulse;
    });
  });

  const ledColors = ['#22c55e', '#38bdf8', '#22c55e', '#f59e0b', '#38bdf8', '#22c55e'];

  return (
    <group position={position}>
      {/* Matte black rack cabinet */}
      <mesh position={[0, 1.15, 0]} castShadow receiveShadow>
        <boxGeometry args={[0.88, 2.3, 0.82]} />
        <meshStandardMaterial color="#151923" roughness={0.48} metalness={0.35} />
      </mesh>
      {/* Front recessed server blades */}
      {ledColors.map((col, idx) => {
        const y = 0.42 + idx * 0.31;
        return (
          <group key={idx} position={[0, y, 0.415]}>
            <mesh>
              <boxGeometry args={[0.74, 0.22, 0.02]} />
              <meshStandardMaterial color="#1f2636" roughness={0.55} metalness={0.28} />
            </mesh>
            <mesh position={[-0.28, 0, 0.015]}>
              <boxGeometry args={[0.09, 0.035, 0.01]} />
              <meshStandardMaterial
                ref={(el) => {
                  ledRefs.current[idx] = el;
                }}
                color={col}
                emissive={col}
                emissiveIntensity={0.8}
              />
            </mesh>
            <mesh position={[0.14, 0, 0.015]}>
              <boxGeometry args={[0.36, 0.025, 0.01]} />
              <meshStandardMaterial color="#0b1120" roughness={0.8} />
            </mesh>
          </group>
        );
      })}
    </group>
  );
}

/** Architectural floor lamp for the Open Atrium Lounge */
function ArcFloorLamp({
  position,
  lightOn,
  color,
}: {
  position: [number, number, number];
  lightOn: boolean;
  color: string;
}) {
  return (
    <group position={position}>
      <mesh position={[0, 0.04, 0]} castShadow>
        <cylinderGeometry args={[0.26, 0.28, 0.08, 16]} />
        <meshStandardMaterial color="#1b202b" roughness={0.45} metalness={0.45} />
      </mesh>
      <mesh position={[0, 1.15, 0]} castShadow>
        <cylinderGeometry args={[0.028, 0.034, 2.22, 10]} />
        <meshStandardMaterial color="#2c3342" roughness={0.4} metalness={0.55} />
      </mesh>
      <mesh position={[-0.24, 2.22, 0]} rotation={[0, 0, 0.55]} castShadow>
        <cylinderGeometry args={[0.022, 0.024, 0.6, 8]} />
        <meshStandardMaterial color="#2c3342" roughness={0.4} metalness={0.55} />
      </mesh>
      <mesh position={[-0.46, 2.18, 0]} castShadow>
        <coneGeometry args={[0.24, 0.24, 16]} />
        <meshStandardMaterial
          color="#d6c5a3"
          emissive={lightOn ? color : '#000000'}
          emissiveIntensity={lightOn ? 0.55 : 0}
          roughness={0.5}
        />
      </mesh>
      {lightOn && (
        <pointLight
          position={[-0.46, 1.9, 0]}
          color={color}
          intensity={0.75}
          distance={6.5}
          decay={2}
        />
      )}
    </group>
  );
}

export const StudioEnvironment: React.FC<StudioEnvironmentProps> = ({
  meeting,
  theme,
  floorBounds = BASE_FLOOR_BOUNDS,
  doorOpenUntil = 0,
  taskCount = 0,
  reviewCount = 0,
  onOpenTasks,
}) => {
  const leftDoorRef = useRef<THREE.Mesh>(null);
  const rightDoorRef = useRef<THREE.Mesh>(null);
  const deckLedRef = useRef<THREE.MeshStandardMaterial>(null);

  const floorWidth = floorBounds.maxX - floorBounds.minX;
  const floorDepth = floorBounds.maxZ - floorBounds.minZ;
  const floorCenterX = (floorBounds.minX + floorBounds.maxX) / 2;
  const floorCenterZ = (floorBounds.minZ + floorBounds.maxZ) / 2;

  const wallHeight = 4.2;
  const wallThick = 0.34;
  const wallColor = theme.wallColor;
  const floorColor = theme.floorColor;
  const trimColor = theme.trimColor;
  const darkSteel = '#181e2c';
  const walnut = '#7c5335';
  const oakWood = '#9c7149';
  const accentLed = '#22c55e';

  useFrame(({ clock }, rawDelta) => {
    const delta = Math.min(rawDelta, 0.05);
    const isOpen = Date.now() < doorOpenUntil;
    const targetShift = isOpen ? 0.72 : 0;
    if (leftDoorRef.current && rightDoorRef.current) {
      leftDoorRef.current.position.x = THREE.MathUtils.lerp(
        leftDoorRef.current.position.x,
        -0.52 - targetShift,
        delta * 6
      );
      rightDoorRef.current.position.x = THREE.MathUtils.lerp(
        rightDoorRef.current.position.x,
        0.52 + targetShift,
        delta * 6
      );
    }
    if (deckLedRef.current) {
      deckLedRef.current.emissiveIntensity = 0.42 + Math.sin(clock.getElapsedTime() * 1.8) * 0.1;
    }
  });

  const isMeetingActive = Boolean(meeting?.active);

  return (
    <group>
      {/* ====================================================================
          1. SQUARE ARCHITECTURAL FLOOR SLAB & PLINTH BASE (24 x 24 default)
         ==================================================================== */}
      <group>
        {/* Heavy architectural slab plinth underneath for crisp diorama depth */}
        <mesh
          position={[floorCenterX, -0.34, floorCenterZ]}
          receiveShadow
        >
          <boxGeometry args={[floorWidth + 0.5, 0.56, floorDepth + 0.5]} />
          <meshStandardMaterial color={shadeHex(trimColor, -0.06)} roughness={0.78} />
        </mesh>

        {/* Main polished concrete / slate floor */}
        <mesh
          position={[floorCenterX, -0.03, floorCenterZ]}
          receiveShadow
        >
          <boxGeometry args={[floorWidth, 0.06, floorDepth]} />
          <meshStandardMaterial color={floorColor} roughness={0.82} />
        </mesh>

        {/* Subtle architectural expansion joints across the square floor */}
        {[-6, 0, 6].map((x) => (
          <mesh key={`gx-${x}`} position={[x, 0.002, floorCenterZ]} rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={[0.035, floorDepth - 0.6]} />
            <meshBasicMaterial color={shadeHex(floorColor, -0.1)} transparent opacity={0.45} />
          </mesh>
        ))}
        {[-6, 0, 6].map((z) => (
          <mesh key={`gz-${z}`} position={[floorCenterX, 0.002, z]} rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={[floorWidth - 0.6, 0.035]} />
            <meshBasicMaterial color={shadeHex(floorColor, -0.1)} transparent opacity={0.45} />
          </mesh>
        ))}
      </group>

      {/* ====================================================================
          2. CUTAWAY NORTH (z = -12) & WEST (x = -12) ARCHITECTURAL WALLS
         ==================================================================== */}
      <group>
        {/* North Wall */}
        <mesh
          position={[floorCenterX, wallHeight / 2, floorBounds.minZ - wallThick / 2]}
          castShadow
          receiveShadow
        >
          <boxGeometry args={[floorWidth + wallThick * 2, wallHeight, wallThick]} />
          <meshStandardMaterial color={wallColor} roughness={0.84} />
        </mesh>
        {/* North Wall Top Steel Cap + Recessed Cove LED */}
        <mesh position={[floorCenterX, wallHeight + 0.06, floorBounds.minZ - wallThick / 2]}>
          <boxGeometry args={[floorWidth + wallThick * 2 + 0.06, 0.12, wallThick + 0.08]} />
          <meshStandardMaterial color={darkSteel} roughness={0.45} metalness={0.35} />
        </mesh>
        <mesh position={[floorCenterX, wallHeight - 0.12, floorBounds.minZ + 0.02]}>
          <boxGeometry args={[floorWidth - 0.6, 0.045, 0.03]} />
          <meshStandardMaterial
            color={theme.sconceColor}
            emissive={theme.sconceColor}
            emissiveIntensity={theme.wallSconcesOn ? 0.65 : 0.08}
          />
        </mesh>

        {/* West Wall */}
        <mesh
          position={[floorBounds.minX - wallThick / 2, wallHeight / 2, floorCenterZ]}
          castShadow
          receiveShadow
        >
          <boxGeometry args={[wallThick, wallHeight, floorDepth]} />
          <meshStandardMaterial color={shadeHex(wallColor, -0.04)} roughness={0.84} />
        </mesh>
        {/* West Wall Top Steel Cap */}
        <mesh position={[floorBounds.minX - wallThick / 2, wallHeight + 0.06, floorCenterZ]}>
          <boxGeometry args={[wallThick + 0.08, 0.12, floorDepth + 0.06]} />
          <meshStandardMaterial color={darkSteel} roughness={0.45} metalness={0.35} />
        </mesh>

        {/* Architectural Black-Steel Structural Columns */}
        {[
          [-11.88, -11.88],
          [-3.4, -11.88],
          [3.4, -11.88],
          [11.88, -11.88],
          [-11.88, -5.4],
          [-11.88, 2.2],
          [-11.88, 11.88],
        ].map(([cx, cz], idx) => (
          <mesh key={`col-${idx}`} position={[cx, wallHeight / 2, cz]} castShadow>
            <boxGeometry args={[0.26, wallHeight, 0.26]} />
            <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.42} />
          </mesh>
        ))}

        {/* Warm Slatted Oak Acoustic Feature Panels (replaces all legacy pixel art!) */}
        <SlattedWoodPanel
          position={[7.5, 2.25, floorBounds.minZ + 0.05]}
          width={7.4}
          height={3.2}
          slatCount={22}
          woodColor={walnut}
        />
        <SlattedWoodPanel
          position={[0, 2.1, floorBounds.minZ + 0.05]}
          width={5.6}
          height={3.0}
          slatCount={16}
          woodColor={oakWood}
        />
        <SlattedWoodPanel
          position={[floorBounds.minX + 0.05, 2.05, 1.8]}
          rotationY={Math.PI / 2}
          width={11.0}
          height={3.0}
          slatCount={30}
          woodColor={oakWood}
        />
        <SlattedWoodPanel
          position={[floorBounds.minX + 0.05, 2.05, -8.5]}
          rotationY={Math.PI / 2}
          width={5.2}
          height={2.8}
          slatCount={14}
          woodColor={walnut}
        />

        {/* Back-Right Director Telemetry Wall Display (North Wall, centered behind compact deck) */}
        <group position={[7.4, 2.45, floorBounds.minZ + 0.14]}>
          <mesh castShadow>
            <boxGeometry args={[4.4, 1.75, 0.09]} />
            <meshStandardMaterial color="#0b1120" roughness={0.35} metalness={0.3} />
          </mesh>
          <mesh position={[0, 0, 0.052]}>
            <planeGeometry args={[4.16, 1.52]} />
            <meshStandardMaterial
              color="#0f172a"
              emissive="#1e293b"
              emissiveIntensity={0.55}
              roughness={0.28}
            />
          </mesh>
          {/* Accent status header bar */}
          <mesh position={[0, 0.62, 0.058]}>
            <planeGeometry args={[3.9, 0.06]} />
            <meshBasicMaterial color={accentLed} />
          </mesh>
          <Text
            position={[-1.92, 0.42, 0.065]}
            fontSize={0.2}
            color="#f8fafc"
            anchorX="left"
            anchorY="middle"
            letterSpacing={0.08}
          >
            COMMAND DECK · TELEMETRY
          </Text>
          <Text
            position={[-1.92, 0.05, 0.065]}
            fontSize={0.14}
            color="#94a3b8"
            anchorX="left"
            anchorY="middle"
          >
            {`ACTIVE TASKS: ${taskCount}   ·   PENDING REVIEW: ${reviewCount}`}
          </Text>
          {/* Minimal telemetry bar visualization */}
          {[0.45, 0.85, 0.62, 0.94, 0.72, 0.58, 0.88, 0.68].map((h, i) => (
            <mesh key={i} position={[-1.6 + i * 0.44, -0.58 + (h * 0.48) / 2, 0.06]}>
              <planeGeometry args={[0.26, h * 0.48]} />
              <meshBasicMaterial color={i % 3 === 0 ? '#22c55e' : i % 2 === 0 ? '#38bdf8' : '#818cf8'} />
            </mesh>
          ))}
        </group>

        {/* Back-Left War Room Interactive Sprint Board (clickable -> opens Task Board) */}
        <group
          position={[MEETING_TABLE_CENTER.x, 2.15, floorBounds.minZ + 0.14]}
          onClick={(e) => {
            if (onOpenTasks) {
              e.stopPropagation();
              onOpenTasks();
            }
          }}
          onPointerOver={() => {
            if (onOpenTasks) document.body.style.cursor = 'pointer';
          }}
          onPointerOut={() => {
            document.body.style.cursor = 'auto';
          }}
        >
          <mesh castShadow>
            <boxGeometry args={[4.8, 2.05, 0.1]} />
            <meshStandardMaterial color="#111827" roughness={0.38} metalness={0.32} />
          </mesh>
          <mesh position={[0, 0, 0.056]}>
            <planeGeometry args={[4.56, 1.82]} />
            <meshStandardMaterial
              color="#0f172a"
              emissive={isMeetingActive ? '#134e4a' : '#1e293b'}
              emissiveIntensity={isMeetingActive ? 0.55 : 0.32}
              roughness={0.3}
            />
          </mesh>
          <Text
            position={[0, 0.56, 0.068]}
            fontSize={0.21}
            color={isMeetingActive ? '#5eead4' : '#e2e8f0'}
            anchorX="center"
            anchorY="middle"
            letterSpacing={0.07}
          >
            {isMeetingActive ? 'WAR ROOM · LIVE SESSION' : 'SPRINT & ARCHITECTURE BOARD'}
          </Text>
          <Text
            position={[0, 0.12, 0.068]}
            fontSize={0.14}
            color="#94a3b8"
            anchorX="center"
            anchorY="middle"
            maxWidth={4.1}
          >
            {isMeetingActive && meeting?.topic
              ? meeting.topic
              : `${taskCount} active sprint task${taskCount === 1 ? '' : 's'} · click to inspect`}
          </Text>
          {/* Three minimalist Kanban column cards */}
          {[-1.35, 0, 1.35].map((kx, idx) => (
            <mesh key={idx} position={[kx, -0.46, 0.062]}>
              <planeGeometry args={[1.12, 0.58]} />
              <meshBasicMaterial
                color={idx === 0 ? '#1e293b' : idx === 1 ? '#1e3a5f' : '#14532d'}
              />
            </mesh>
          ))}
        </group>
      </group>

      {/* ====================================================================
          3. BACK-RIGHT QUADRANT: COMPACT SPLIT-LEVEL COMMAND DECK (+0.52m)
             x: 3.4..11.6, z: -11.6..-5.6 (8.2 x 6.0)
         ==================================================================== */}
      <group>
        {/* Main elevated platform slab */}
        <mesh position={[7.5, COMMAND_DECK_ELEVATION / 2, -8.6]} castShadow receiveShadow>
          <boxGeometry args={[8.2, COMMAND_DECK_ELEVATION, 6.0]} />
          <meshStandardMaterial color={shadeHex(floorColor, -0.08)} roughness={0.68} />
        </mesh>
        {/* Dark walnut executive deck top inlay */}
        <mesh position={[7.5, COMMAND_DECK_ELEVATION + 0.012, -8.6]} receiveShadow>
          <boxGeometry args={[7.8, 0.024, 5.6]} />
          <meshStandardMaterial color="#3c2f26" roughness={0.72} />
        </mesh>
        {/* Glowing architectural LED perimeter strip under deck lip */}
        <mesh position={[7.5, 0.05, -5.58]}>
          <boxGeometry args={[8.15, 0.055, 0.04]} />
          <meshStandardMaterial
            ref={deckLedRef}
            color={accentLed}
            emissive={accentLed}
            emissiveIntensity={0.45}
          />
        </mesh>
        <mesh position={[3.38, 0.05, -8.6]}>
          <boxGeometry args={[0.04, 0.055, 5.95]} />
          <meshStandardMaterial
            color={accentLed}
            emissive={accentLed}
            emissiveIntensity={0.42}
          />
        </mesh>

        {/* Glass & Steel Safety Balustrade along front-right edge of Command Deck */}
        <mesh position={[9.0, COMMAND_DECK_ELEVATION + 0.48, -5.66]}>
          <boxGeometry args={[4.8, 0.88, 0.045]} />
          <meshPhysicalMaterial
            color="#94a3b8"
            transparent
            opacity={0.22}
            roughness={0.12}
            metalness={0.1}
          />
        </mesh>
        <mesh position={[9.0, COMMAND_DECK_ELEVATION + 0.94, -5.66]} castShadow>
          <boxGeometry args={[4.88, 0.06, 0.08]} />
          <meshStandardMaterial color={darkSteel} roughness={0.4} metalness={0.5} />
        </mesh>

        {/* South Illuminated Floating Steps (descending from Command Deck to main floor) */}
        {[0, 1, 2].map((step) => {
          const h = COMMAND_DECK_ELEVATION * ((3 - step) / 3);
          return (
            <group key={`sstep-${step}`} position={[5.0, 0, -5.38 + step * 0.36]}>
              <mesh position={[0, h / 2, 0]} castShadow receiveShadow>
                <boxGeometry args={[2.1, h, 0.36]} />
                <meshStandardMaterial color="#272e3d" roughness={0.65} />
              </mesh>
              <mesh position={[0, h - 0.03, 0.185]}>
                <boxGeometry args={[1.95, 0.025, 0.02]} />
                <meshStandardMaterial color="#fbbf24" emissive="#fbbf24" emissiveIntensity={0.55} />
              </mesh>
            </group>
          );
        })}

        {/* NOC Server Racks tucked cleanly in back-right corner of Command Deck */}
        <ServerRack position={[10.8, COMMAND_DECK_ELEVATION, -10.75]} />
        <ServerRack position={[10.8, COMMAND_DECK_ELEVATION, -9.65]} />
      </group>

      {/* ====================================================================
          4. BACK-LEFT QUADRANT: COMPACT GLASS WAR ROOM (x: -11.6..-3.4, z: -11.6..-5.4)
         ==================================================================== */}
      <group>
        {/* War Room dark inset carpet */}
        <mesh position={[-7.5, 0.008, -8.5]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <planeGeometry args={[8.0, 6.0]} />
          <meshStandardMaterial color={shadeHex(floorColor, -0.1)} roughness={0.92} />
        </mesh>

        {/* East Glass Partition Wall (x = -3.4, z = -11.6..-5.4) */}
        <mesh position={[-3.4, 1.55, -8.5]}>
          <boxGeometry args={[0.06, 3.1, 6.1]} />
          <meshPhysicalMaterial
            color="#a5f3fc"
            transparent
            opacity={0.14}
            roughness={0.12}
            metalness={0.1}
          />
        </mesh>
        <mesh position={[-3.4, 3.12, -8.5]}>
          <boxGeometry args={[0.12, 0.1, 6.2]} />
          <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
        </mesh>
        {[-11.5, -8.5, -5.4].map((mz, idx) => (
          <mesh key={`emul-${idx}`} position={[-3.4, 1.56, mz]}>
            <boxGeometry args={[0.11, 3.12, 0.11]} />
            <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
          </mesh>
        ))}

        {/* South Glass Partition Wall with wide doorway at x = -5.2 (gap: -6.3..-4.1) */}
        <mesh position={[-8.95, 1.55, -5.4]}>
          <boxGeometry args={[5.3, 3.1, 0.06]} />
          <meshPhysicalMaterial color="#a5f3fc" transparent opacity={0.14} roughness={0.12} />
        </mesh>
        <mesh position={[-3.75, 1.55, -5.4]}>
          <boxGeometry args={[0.7, 3.1, 0.06]} />
          <meshPhysicalMaterial color="#a5f3fc" transparent opacity={0.14} roughness={0.12} />
        </mesh>
        <mesh position={[-7.5, 3.12, -5.4]}>
          <boxGeometry args={[8.3, 0.1, 0.12]} />
          <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
        </mesh>
        {[-9.0, -6.3, -4.1].map((mx, idx) => (
          <mesh key={`smul-${idx}`} position={[mx, 1.56, -5.4]}>
            <boxGeometry args={[0.11, 3.12, 0.11]} />
            <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
          </mesh>
        ))}

        {/* Floating Linear Architectural Pendant Light above War Room Table */}
        <group position={[MEETING_TABLE_CENTER.x, 3.35, MEETING_TABLE_CENTER.z]}>
          <mesh castShadow>
            <boxGeometry args={[2.3, 0.09, 0.2]} />
            <meshStandardMaterial color={darkSteel} roughness={0.4} metalness={0.5} />
          </mesh>
          <mesh position={[0, -0.052, 0]}>
            <planeGeometry args={[2.1, 0.12]} />
            <meshBasicMaterial color={isMeetingActive ? '#5eead4' : '#fef3c7'} />
          </mesh>
        </group>
      </group>

      {/* ====================================================================
          5. BACK-CENTER SENIOR ALCOVE & 4 x (2x2) ENGINEERING ISLANDS + LAB
         ==================================================================== */}
      <group>
        {/* Tier 1 Senior Command Alcove Mat (between War Room & Command Deck) */}
        <mesh position={[0, 0.008, -7.8]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <planeGeometry args={[6.1, 4.4]} />
          <meshStandardMaterial color={shadeHex(floorColor, -0.09)} roughness={0.88} />
        </mesh>

        {/* 2 x 6 Middle Engineering Floor Mat (clean open walkway between Row 1 and Row 2) */}
        <mesh position={[-3.5, 0.008, -0.8]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <planeGeometry args={[15.8, 5.8]} />
          <meshStandardMaterial color={shadeHex(floorColor, -0.06)} roughness={0.9} />
        </mesh>

        {/* Full South-West Junior Lab Floor Mat (3 x 8 = 24 pre-spawned Junior Pods) */}
        <mesh position={[-3.78, 0.007, 6.4]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <planeGeometry args={[15.2, 6.6]} />
          <meshStandardMaterial color={shadeHex(floorColor, -0.07)} roughness={0.92} />
        </mesh>

        {/* Review / Attention Bay (Amber Floor Strip south of Junior Lab) */}
        <group position={[1.4, 0.012, ATTENTION_CORNER_CENTER.z]}>
          <mesh rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
            <planeGeometry args={[7.2, 1.8]} />
            <meshStandardMaterial color={shadeHex(floorColor, -0.08)} roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.005, 0.86]} rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={[7.2, 0.06]} />
            <meshBasicMaterial color="#f59e0b" />
          </mesh>
          <Text
            position={[0, 0.01, 0.66]}
            rotation={[-Math.PI / 2, 0, 0]}
            fontSize={0.18}
            color="#fbbf24"
            anchorX="center"
            anchorY="middle"
            letterSpacing={0.12}
          >
            REVIEW BAY
          </Text>
        </group>

        {/* Front-Left Minimalist Glass Entrance Portal */}
        <group position={[OFFICE_ENTRANCE_OUTSIDE.x, 0, floorBounds.maxZ - 0.08]}>
          {/* Steel portal frame */}
          <mesh position={[-1.35, 1.45, 0]} castShadow>
            <boxGeometry args={[0.14, 2.9, 0.18]} />
            <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
          </mesh>
          <mesh position={[1.35, 1.45, 0]} castShadow>
            <boxGeometry args={[0.14, 2.9, 0.18]} />
            <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
          </mesh>
          <mesh position={[0, 2.9, 0]} castShadow>
            <boxGeometry args={[2.84, 0.14, 0.2]} />
            <meshStandardMaterial color={darkSteel} roughness={0.42} metalness={0.45} />
          </mesh>
          {/* Animated sliding glass doors */}
          <mesh ref={leftDoorRef} position={[-0.52, 1.4, 0]}>
            <boxGeometry args={[1.02, 2.72, 0.04]} />
            <meshPhysicalMaterial color="#bae6fd" transparent opacity={0.2} roughness={0.1} />
          </mesh>
          <mesh ref={rightDoorRef} position={[0.52, 1.4, 0]}>
            <boxGeometry args={[1.02, 2.72, 0.04]} />
            <meshPhysicalMaterial color="#bae6fd" transparent opacity={0.2} roughness={0.1} />
          </mesh>
          {/* Welcome entrance mat */}
          <mesh position={[0, 0.012, -0.58]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
            <planeGeometry args={[2.4, 1.0]} />
            <meshStandardMaterial color="#1e2432" roughness={0.95} />
          </mesh>
        </group>
      </group>

      {/* ====================================================================
          6. FRONT-RIGHT QUADRANT: OPEN ATRIUM REST LOUNGE & ESPRESSO BAR
         ==================================================================== */}
      <group>
        {/* Warm Oak Wood Decking (open-plan — ZERO opaque walls blocking camera!) */}
        <mesh position={[8.6, 0.016, 5.8]} receiveShadow>
          <boxGeometry args={[6.4, 0.032, 11.4]} />
          <meshStandardMaterial color="#8f6845" roughness={0.76} />
        </mesh>
        {/* Subtle plank seams on oak lounge deck */}
        {[6.4, 7.5, 8.6, 9.7, 10.8].map((px) => (
          <mesh key={`plank-${px}`} position={[px, 0.034, 5.8]} rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={[0.025, 11.2]} />
            <meshBasicMaterial color="#6e4e31" transparent opacity={0.35} />
          </mesh>
        ))}

        {/* Low Architectural Planter Partition separating Engineering Floor & Lounge */}
        <PlanterBox position={[5.45, 0, 2.2]} length={2.8} />
        <PlanterBox position={[5.45, 0, 8.6]} length={2.2} />

        {/* Espresso Bar Counter (top-right of Atrium, x = 10.9, z = 1.9) */}
        <group position={[10.85, 0.03, 1.9]}>
          {/* Bar counter body */}
          <mesh position={[0, 0.52, 0]} castShadow receiveShadow>
            <boxGeometry args={[0.92, 1.04, 3.2]} />
            <meshStandardMaterial color="#1f2533" roughness={0.62} />
          </mesh>
          {/* Warm walnut overhang bar top */}
          <mesh position={[-0.08, 1.08, 0]} castShadow receiveShadow>
            <boxGeometry args={[1.12, 0.08, 3.32]} />
            <meshStandardMaterial color={walnut} roughness={0.55} />
          </mesh>
          {/* Matte-black Espresso Machine */}
          <mesh position={[0.1, 1.34, -0.55]} castShadow>
            <boxGeometry args={[0.48, 0.44, 0.62]} />
            <meshStandardMaterial color="#111827" roughness={0.35} metalness={0.55} />
          </mesh>
          <mesh position={[-0.15, 1.38, -0.55]}>
            <boxGeometry args={[0.04, 0.2, 0.46]} />
            <meshStandardMaterial color="#cbd5e1" roughness={0.25} metalness={0.8} />
          </mesh>
          {/* Ceramic coffee mugs */}
          {[0.35, 0.6, 0.85].map((mz, idx) => (
            <mesh key={`cup-${idx}`} position={[0.05, 1.18, mz]} castShadow>
              <cylinderGeometry args={[0.055, 0.048, 0.12, 10]} />
              <meshStandardMaterial color={idx === 1 ? '#d97757' : '#e2e8f0'} roughness={0.45} />
            </mesh>
          ))}
          {/* Two minimalist bar stools */}
          {[-0.7, 0.7].map((sz, idx) => (
            <group key={`stool-${idx}`} position={[-0.95, 0, sz]}>
              <mesh position={[0, 0.72, 0]} castShadow>
                <cylinderGeometry args={[0.24, 0.22, 0.07, 14]} />
                <meshStandardMaterial color={theme.sofaColor} roughness={0.72} />
              </mesh>
              <mesh position={[0, 0.36, 0]}>
                <cylinderGeometry args={[0.032, 0.032, 0.7, 8]} />
                <meshStandardMaterial color={darkSteel} roughness={0.45} metalness={0.5} />
              </mesh>
              <mesh position={[0, 0.04, 0]}>
                <cylinderGeometry args={[0.2, 0.22, 0.05, 12]} />
                <meshStandardMaterial color={darkSteel} roughness={0.45} metalness={0.5} />
              </mesh>
            </group>
          ))}
        </group>

        {/* Woven Circular Lounge Rug */}
        <mesh position={[8.35, 0.036, 7.1]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
          <circleGeometry args={[2.15, 32]} />
          <meshStandardMaterial color="#2a3140" roughness={0.94} />
        </mesh>

        {/* L-Shaped Modular Sectional Sofa */}
        <group position={[8.6, 0.03, 7.4]}>
          {/* East Sofa Wing (facing West) */}
          <mesh position={[1.85, 0.24, -1.1]} castShadow receiveShadow>
            <boxGeometry args={[0.95, 0.44, 3.5]} />
            <meshStandardMaterial color={theme.sofaColor} roughness={0.82} />
          </mesh>
          <mesh position={[2.22, 0.62, -1.1]} castShadow receiveShadow>
            <boxGeometry args={[0.24, 0.56, 3.5]} />
            <meshStandardMaterial color={shadeHex(theme.sofaColor, -0.07)} roughness={0.82} />
          </mesh>

          {/* South Sofa Wing (facing North) */}
          <mesh position={[0.1, 0.24, 1.95]} castShadow receiveShadow>
            <boxGeometry args={[4.45, 0.44, 0.98]} />
            <meshStandardMaterial color={theme.sofaColor} roughness={0.82} />
          </mesh>
          <mesh position={[0.1, 0.62, 2.34]} castShadow receiveShadow>
            <boxGeometry args={[4.45, 0.56, 0.24]} />
            <meshStandardMaterial color={shadeHex(theme.sofaColor, -0.07)} roughness={0.82} />
          </mesh>

          {/* Accent Throw Pillows */}
          <mesh position={[1.95, 0.58, -1.9]} rotation={[0, 0.2, 0.22]} castShadow>
            <boxGeometry args={[0.16, 0.34, 0.42]} />
            <meshStandardMaterial color="#d97757" roughness={0.85} />
          </mesh>
          <mesh position={[-1.1, 0.58, 2.02]} rotation={[0.22, -0.15, 0]} castShadow>
            <boxGeometry args={[0.42, 0.34, 0.16]} />
            <meshStandardMaterial color="#e2c799" roughness={0.85} />
          </mesh>
        </group>

        {/* Low Walnut Architectural Coffee Table */}
        <group position={[8.35, 0.03, 7.1]}>
          <mesh position={[0, 0.36, 0]} castShadow receiveShadow>
            <boxGeometry args={[1.65, 0.08, 1.15]} />
            <meshStandardMaterial color={walnut} roughness={0.58} />
          </mesh>
          {[
            [-0.68, -0.45],
            [0.68, -0.45],
            [-0.68, 0.45],
            [0.68, 0.45],
          ].map(([lx, lz], idx) => (
            <mesh key={idx} position={[lx, 0.18, lz]}>
              <boxGeometry args={[0.07, 0.36, 0.07]} />
              <meshStandardMaterial color={darkSteel} roughness={0.45} metalness={0.5} />
            </mesh>
          ))}
        </group>

        {/* Warm Arc Floor Lamp */}
        <ArcFloorLamp
          position={[11.1, 0.03, 9.8]}
          lightOn={theme.wallSconcesOn}
          color={theme.sconceColor}
        />
      </group>

      {/* ====================================================================
          7. LUSH INDOOR STUDIO TREES (Framing key architectural corners)
         ==================================================================== */}
      <StudioTree position={[-10.9, 0, -10.9]} scale={0.96} potColor="#272c38" />
      <StudioTree position={[4.1, COMMAND_DECK_ELEVATION, -10.9]} scale={0.86} potColor="#9c5a3c" />
      <StudioTree position={[-11.1, 0, 1.4]} scale={0.88} potColor="#272c38" />
      <StudioTree position={[10.9, 0.03, 10.7]} scale={1.08} potColor="#9c5a3c" />
    </group>
  );
};
