import React, { useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import type { MeetingSession } from '../../shared/types';
import {
  GM_CORNER_EXIT,
  GM_DESK_POS,
  GM_SEAT_POS,
  MEETING_DOORWAY_INSIDE,
  MEETING_DOORWAY_OUTSIDE,
  type MeetingSeat,
} from './roomLayout';

interface GMCornerProps {
  meeting: MeetingSession | null;
  gmMeetingSeat: MeetingSeat;
  activeAgentCount: number;
  directorName?: string;
  onClickGM: () => void;
}

function shortestAngleDelta(current: number, target: number): number {
  let diff = ((target - current + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

export const GMCorner: React.FC<GMCornerProps> = ({
  meeting,
  gmMeetingSeat,
  activeAgentCount,
  directorName = 'Director',
  onClickGM,
}) => {
  const inMeeting = Boolean(meeting?.active);

  const groupRef = useRef<THREE.Group>(null);
  const bodyRef = useRef<THREE.Group>(null);
  const headRef = useRef<THREE.Group>(null);
  const leftArmRef = useRef<THREE.Mesh>(null);
  const rightArmRef = useRef<THREE.Mesh>(null);
  const leftLegRef = useRef<THREE.Mesh>(null);
  const rightLegRef = useRef<THREE.Mesh>(null);
  const screenLeftRef = useRef<THREE.MeshStandardMaterial>(null);
  const screenRightRef = useRef<THREE.MeshStandardMaterial>(null);

  const [hovered, setHovered] = useState(false);

  const targetPos = inMeeting ? gmMeetingSeat.position : GM_SEAT_POS;
  const targetRotY = inMeeting ? gmMeetingSeat.rotationY : 0; // 0 faces +z overlooking the office

  const currentPos = useRef(new THREE.Vector3(targetPos.x, targetPos.y, targetPos.z));
  const currentRotY = useRef(targetRotY);
  const waypoints = useRef<THREE.Vector3[]>([]);
  const lastInMeeting = useRef(inMeeting);

  useMemo(() => {
    const dest = new THREE.Vector3(targetPos.x, targetPos.y, targetPos.z);
    if (lastInMeeting.current !== inMeeting) {
      if (inMeeting) {
        // Walk down the Command Deck steps, across to the Glass War Room doorway, and to head of table
        waypoints.current = [
          new THREE.Vector3(GM_CORNER_EXIT.x, GM_CORNER_EXIT.y, GM_CORNER_EXIT.z),
          new THREE.Vector3(MEETING_DOORWAY_OUTSIDE.x, 0, MEETING_DOORWAY_OUTSIDE.z),
          new THREE.Vector3(MEETING_DOORWAY_INSIDE.x, 0, MEETING_DOORWAY_INSIDE.z),
          dest,
        ];
      } else {
        // Walk back out of the Glass War Room and up the Command Deck steps to the Director chair
        waypoints.current = [
          new THREE.Vector3(MEETING_DOORWAY_INSIDE.x, 0, MEETING_DOORWAY_INSIDE.z),
          new THREE.Vector3(MEETING_DOORWAY_OUTSIDE.x, 0, MEETING_DOORWAY_OUTSIDE.z),
          new THREE.Vector3(GM_CORNER_EXIT.x, GM_CORNER_EXIT.y, GM_CORNER_EXIT.z),
          dest,
        ];
      }
      lastInMeeting.current = inMeeting;
    } else if (waypoints.current.length === 0 && currentPos.current.distanceTo(dest) > 0.05) {
      waypoints.current = [dest];
    }
  }, [inMeeting, targetPos.x, targetPos.y, targetPos.z]);

  useFrame(({ clock }, rawDelta) => {
    const delta = Math.min(rawDelta, 0.05);
    const t = clock.getElapsedTime();
    let walking = false;

    if (waypoints.current.length > 0) {
      const next = waypoints.current[0];
      const toNext = next.clone().sub(currentPos.current);
      const dist = toNext.length();
      const speed = 4.8;
      if (dist <= speed * delta + 0.04) {
        currentPos.current.copy(next);
        waypoints.current.shift();
      } else {
        walking = true;
        toNext.normalize().multiplyScalar(speed * delta);
        currentPos.current.add(toNext);
        const moveYaw = Math.atan2(toNext.x, toNext.z);
        currentRotY.current +=
          shortestAngleDelta(currentRotY.current, moveYaw) * Math.min(1, delta * 10);
      }
    } else {
      currentRotY.current +=
        shortestAngleDelta(currentRotY.current, targetRotY) * Math.min(1, delta * 8);
    }

    if (groupRef.current) {
      groupRef.current.position.set(
        currentPos.current.x,
        currentPos.current.y,
        currentPos.current.z
      );
      groupRef.current.rotation.y = currentRotY.current;
    }

    if (bodyRef.current) {
      if (walking) {
        bodyRef.current.position.y = 0.06 + Math.abs(Math.sin(t * 11)) * 0.08;
      } else {
        bodyRef.current.position.y = 0.05 + Math.sin(t * 2.1) * 0.012;
      }
    }

    if (headRef.current) {
      if (inMeeting && !walking) {
        headRef.current.rotation.y = Math.sin(t * 1.4) * 0.22;
      } else if (!walking) {
        headRef.current.rotation.y = Math.sin(t * 1.1) * 0.14;
      } else {
        headRef.current.rotation.y = 0;
      }
    }

    if (leftArmRef.current && rightArmRef.current) {
      if (walking) {
        leftArmRef.current.rotation.x = Math.sin(t * 11) * 0.6;
        rightArmRef.current.rotation.x = -Math.sin(t * 11) * 0.6;
      } else if (inMeeting) {
        // Confident meeting presenter gesture
        leftArmRef.current.rotation.x = -0.45 + Math.sin(t * 2.2) * 0.08;
        rightArmRef.current.rotation.x = -0.75 + Math.cos(t * 2.6) * 0.14;
      } else {
        // Actively managing & typing at GM desk
        leftArmRef.current.rotation.x = -0.92 + Math.sin(t * 10) * 0.1;
        rightArmRef.current.rotation.x = -0.92 + Math.cos(t * 10) * 0.1;
      }
    }

    if (leftLegRef.current && rightLegRef.current) {
      if (walking) {
        leftLegRef.current.rotation.x = -Math.sin(t * 11) * 0.55;
        rightLegRef.current.rotation.x = Math.sin(t * 11) * 0.55;
      } else {
        leftLegRef.current.rotation.x = 0;
        rightLegRef.current.rotation.x = 0;
      }
    }

    const screenGlow = inMeeting ? 0.12 : 0.36 + Math.sin(t * 2.8) * 0.08;
    if (screenLeftRef.current) screenLeftRef.current.emissiveIntensity = screenGlow;
    if (screenRightRef.current) screenRightRef.current.emissiveIntensity = screenGlow;
  });

  return (
    <group>
      {/* === DIRECTOR COMMAND DECK CONSOLE (elevated at y = GM_DESK_POS.y) === */}
      <group>
        {/* Subtle dark executive rug on top of the walnut Command Deck */}
        <mesh
          position={[GM_DESK_POS.x, GM_DESK_POS.y + 0.03, GM_DESK_POS.z - 0.5]}
          rotation={[-Math.PI / 2, 0, 0]}
          receiveShadow
        >
          <planeGeometry args={[3.9, 3.1]} />
          <meshStandardMaterial color="#1f2533" roughness={0.93} />
        </mesh>

        {/* Wide Dark Walnut & Matte-Black Steel Command Console (facing +z overlooking the studio) */}
        <group
          position={[GM_DESK_POS.x, GM_DESK_POS.y, GM_DESK_POS.z]}
          onClick={(e) => {
            e.stopPropagation();
            onClickGM();
          }}
        >
          {/* Executive Walnut Tabletop */}
          <mesh position={[0, 0.8, 0]} castShadow receiveShadow>
            <boxGeometry args={[3.1, 0.11, 1.2]} />
            <meshStandardMaterial color="#6e482c" roughness={0.52} />
          </mesh>
          {/* Matte Steel Front Accent Trim + Emerald Status Edge */}
          <mesh position={[0, 0.8, 0.61]}>
            <boxGeometry args={[3.04, 0.04, 0.03]} />
            <meshStandardMaterial color="#22c55e" emissive="#22c55e" emissiveIntensity={0.42} />
          </mesh>
          {/* Desk Leather Mat */}
          <mesh position={[0, 0.86, -0.08]}>
            <boxGeometry args={[1.7, 0.015, 0.64]} />
            <meshStandardMaterial color="#141824" roughness={0.75} />
          </mesh>
          {/* Solid Matte-Steel Pedestal Sides & Front Modesty Panel */}
          <mesh position={[-1.34, 0.4, 0]} castShadow receiveShadow>
            <boxGeometry args={[0.26, 0.78, 1.06]} />
            <meshStandardMaterial color="#181e2c" roughness={0.55} metalness={0.35} />
          </mesh>
          <mesh position={[1.34, 0.4, 0]} castShadow receiveShadow>
            <boxGeometry args={[0.26, 0.78, 1.06]} />
            <meshStandardMaterial color="#181e2c" roughness={0.55} metalness={0.35} />
          </mesh>
          <mesh position={[0, 0.44, 0.48]} castShadow>
            <boxGeometry args={[2.45, 0.68, 0.08]} />
            <meshStandardMaterial color="#202737" roughness={0.6} metalness={0.25} />
          </mesh>

          {/* Gold Director Desk Nameplate facing the office */}
          <mesh position={[0, 0.91, 0.45]} castShadow>
            <boxGeometry args={[0.56, 0.12, 0.1]} />
            <meshStandardMaterial color="#d4a024" metalness={0.6} roughness={0.28} />
          </mesh>

          {/* Triple Curved Ultrawide Command Monitors angled toward Director */}
          {[
            { x: -0.92, z: 0.1, rot: Math.PI - 0.34, w: 0.82 },
            { x: 0, z: 0.24, rot: Math.PI, w: 0.96 },
            { x: 0.92, z: 0.1, rot: Math.PI + 0.34, w: 0.82 },
          ].map((m, idx) => (
            <group key={idx} position={[m.x, 1.18, m.z]} rotation={[0, m.rot, 0]}>
              <mesh position={[0, -0.24, -0.02]}>
                <boxGeometry args={[0.08, 0.22, 0.05]} />
                <meshStandardMaterial color="#272f40" roughness={0.45} metalness={0.4} />
              </mesh>
              <mesh castShadow>
                <boxGeometry args={[m.w, 0.52, 0.05]} />
                <meshStandardMaterial color="#151b28" roughness={0.38} metalness={0.35} />
              </mesh>
              <mesh position={[0, 0, 0.028]}>
                <planeGeometry args={[m.w - 0.07, 0.45]} />
                <meshStandardMaterial
                  ref={idx === 0 ? screenLeftRef : idx === 2 ? screenRightRef : undefined}
                  color="#cbd5e1"
                  emissive={idx === 1 ? '#22c55e' : '#38bdf8'}
                  emissiveIntensity={0.34}
                  roughness={0.3}
                />
              </mesh>
            </group>
          ))}

          {/* Keyboard */}
          <mesh position={[0, 0.875, -0.18]}>
            <boxGeometry args={[0.56, 0.03, 0.18]} />
            <meshStandardMaterial color="#e4e4e7" roughness={0.5} />
          </mesh>

          {/* Brass Executive Desk Lamp on left side */}
          <group position={[-1.02, 0.86, 0.18]}>
            <mesh position={[0, 0.04, 0]}>
              <cylinderGeometry args={[0.12, 0.14, 0.06, 12]} />
              <meshStandardMaterial color="#ca9a2e" metalness={0.6} roughness={0.35} />
            </mesh>
            <mesh position={[0, 0.26, 0]}>
              <cylinderGeometry args={[0.025, 0.025, 0.44, 8]} />
              <meshStandardMaterial color="#ca9a2e" metalness={0.6} roughness={0.35} />
            </mesh>
            <mesh position={[0.06, 0.46, 0]} rotation={[0, 0, -0.35]}>
              <coneGeometry args={[0.14, 0.16, 12]} />
              <meshStandardMaterial
                color="#2f5d50"
                emissive="#fde68a"
                emissiveIntensity={0.22}
                roughness={0.5}
              />
            </mesh>
          </group>

          {/* Executive Coffee Mug */}
          <mesh position={[0.98, 0.92, -0.12]} castShadow>
            <cylinderGeometry args={[0.065, 0.055, 0.13, 10]} />
            <meshStandardMaterial color="#18181b" roughness={0.45} />
          </mesh>
        </group>

        {/* High-Back Leather Director Executive Chair (elevated on Command Deck) */}
        <group position={[GM_SEAT_POS.x, GM_SEAT_POS.y, GM_SEAT_POS.z]}>
          {/* Plush Seat Cushion */}
          <mesh position={[0, 0.48, 0]} castShadow receiveShadow>
            <boxGeometry args={[0.7, 0.12, 0.62]} />
            <meshStandardMaterial color="#27242a" roughness={0.68} />
          </mesh>
          {/* Tall Executive Backrest + Headrest */}
          <mesh position={[0, 0.96, -0.26]} castShadow>
            <boxGeometry args={[0.64, 0.84, 0.13]} />
            <meshStandardMaterial color="#27242a" roughness={0.68} />
          </mesh>
          <mesh position={[0, 1.45, -0.25]} castShadow>
            <boxGeometry args={[0.46, 0.2, 0.14]} />
            <meshStandardMaterial color="#332e36" roughness={0.65} />
          </mesh>
          {/* Padded Executive Armrests */}
          {[-0.36, 0.36].map((ax) => (
            <mesh key={ax} position={[ax, 0.68, 0.02]}>
              <boxGeometry args={[0.09, 0.08, 0.48]} />
              <meshStandardMaterial color="#3a353e" roughness={0.6} />
            </mesh>
          ))}
          {/* Brass/Gold Executive Chair Pedestal */}
          <mesh position={[0, 0.25, 0]}>
            <cylinderGeometry args={[0.055, 0.055, 0.44, 10]} />
            <meshStandardMaterial color="#b58927" metalness={0.65} roughness={0.32} />
          </mesh>
          <mesh position={[0, 0.06, 0]}>
            <cylinderGeometry args={[0.34, 0.36, 0.06, 12]} />
            <meshStandardMaterial color="#2f333c" roughness={0.55} />
          </mesh>
        </group>
      </group>

      {/* === GM CHARACTER AVATAR (REPRESENTS YOU!) === */}
      <group
        ref={groupRef}
        onClick={(e) => {
          e.stopPropagation();
          onClickGM();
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
        {/* Subtle Gold GM Floor Ring */}
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.032, 0]}>
          <ringGeometry args={[0.42, 0.52, 28]} />
          <meshBasicMaterial color="#eab308" transparent opacity={0.75} side={THREE.DoubleSide} />
        </mesh>

        <group ref={bodyRef} scale={[1, 1.04, 1]}>
          {/* Trousers & Dress Shoes */}
          <mesh ref={leftLegRef} position={[-0.12, 0.34, 0]} castShadow>
            <boxGeometry args={[0.2, 0.46, 0.22]} />
            <meshStandardMaterial color="#18181b" roughness={0.8} />
          </mesh>
          <mesh ref={rightLegRef} position={[0.12, 0.34, 0]} castShadow>
            <boxGeometry args={[0.2, 0.46, 0.22]} />
            <meshStandardMaterial color="#18181b" roughness={0.8} />
          </mesh>
          <mesh position={[-0.12, 0.08, 0.03]} castShadow>
            <boxGeometry args={[0.21, 0.12, 0.28]} />
            <meshStandardMaterial color="#3b281c" roughness={0.65} />
          </mesh>
          <mesh position={[0.12, 0.08, 0.03]} castShadow>
            <boxGeometry args={[0.21, 0.12, 0.28]} />
            <meshStandardMaterial color="#3b281c" roughness={0.65} />
          </mesh>

          {/* Crisp Executive Charcoal Blazer + White Shirt + Gold Tie */}
          <mesh position={[0, 0.9, 0]} castShadow>
            <boxGeometry args={[0.54, 0.66, 0.29]} />
            <meshStandardMaterial color="#27272a" roughness={0.72} />
          </mesh>
          <mesh position={[0, 0.92, 0.15]}>
            <boxGeometry args={[0.2, 0.56, 0.02]} />
            <meshStandardMaterial color="#f8fafc" roughness={0.7} />
          </mesh>
          <mesh position={[0, 0.94, 0.165]}>
            <boxGeometry args={[0.075, 0.38, 0.015]} />
            <meshStandardMaterial color="#eab308" roughness={0.5} />
          </mesh>

          {/* Blazer Arms */}
          <mesh ref={leftArmRef} position={[-0.37, 0.88, 0]} castShadow>
            <boxGeometry args={[0.18, 0.56, 0.2]} />
            <meshStandardMaterial color="#27272a" roughness={0.72} />
          </mesh>
          <mesh ref={rightArmRef} position={[0.37, 0.88, 0]} castShadow>
            <boxGeometry args={[0.18, 0.56, 0.2]} />
            <meshStandardMaterial color="#27272a" roughness={0.72} />
          </mesh>

          {/* Head + Stylish Executive Hair & Glasses */}
          <group ref={headRef} position={[0, 1.46, 0]}>
            <mesh castShadow>
              <boxGeometry args={[0.46, 0.44, 0.42]} />
              <meshStandardMaterial color="#ecc4a1" roughness={0.8} />
            </mesh>
            <mesh position={[-0.1, 0, 0.215]}>
              <boxGeometry args={[0.055, 0.065, 0.02]} />
              <meshStandardMaterial color="#18181b" />
            </mesh>
            <mesh position={[0.1, 0, 0.215]}>
              <boxGeometry args={[0.055, 0.065, 0.02]} />
              <meshStandardMaterial color="#18181b" />
            </mesh>
            {/* Styled executive hair */}
            <mesh position={[0, 0.18, -0.01]} castShadow>
              <boxGeometry args={[0.49, 0.18, 0.45]} />
              <meshStandardMaterial color="#1f1c1b" roughness={0.85} />
            </mesh>
            <mesh position={[0, 0.04, -0.19]}>
              <boxGeometry args={[0.48, 0.26, 0.1]} />
              <meshStandardMaterial color="#1f1c1b" roughness={0.85} />
            </mesh>
            {/* Tiny Gold Crown Accent signifying GM */}
            <mesh position={[0, 0.33, 0.04]}>
              <boxGeometry args={[0.18, 0.08, 0.12]} />
              <meshStandardMaterial color="#eab308" metalness={0.6} roughness={0.3} />
            </mesh>
          </group>
        </group>

        {/* Crisp Gold-Accented GM Nameplate + Hover Card */}
        <Html
          position={[0, 2.22, 0]}
          center
          zIndexRange={[hovered ? 32 : 16, 0]}
          style={{ pointerEvents: 'auto' }}
        >
          <div
            className="avatar-stack"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            {hovered && (
              <div className="avatar-hovercard" role="tooltip">
                <div className="hovercard-top">
                  <strong>GM (You)</strong>
                  <span className="hovercard-provider" style={{ color: '#eab308' }}>
                    Director
                  </span>
                </div>
                <div className="hovercard-row">
                  <span className="hovercard-key">Position</span>
                  <span className="hovercard-val">
                    {inMeeting
                      ? `Leading Meeting · ${meeting?.topic}`
                      : 'General Manager · GM Corner'}
                  </span>
                </div>
                <div className="hovercard-row">
                  <span className="hovercard-key">Team</span>
                  <span className="hovercard-val">
                    {inMeeting
                      ? `${meeting?.participantIds.length ?? 0} agents in Meeting Room`
                      : `${activeAgentCount} active agents on floor`}
                  </span>
                </div>
              </div>
            )}

            <button
              type="button"
              className="iso-label is-prominent is-gm"
              style={{ ['--accent' as string]: '#eab308' }}
              onClick={(e) => {
                e.stopPropagation();
                onClickGM();
              }}
            >
              <span className="iso-label-name">{directorName} · Director</span>
              <span className="iso-label-dot" style={{ background: '#eab308' }} />
            </button>
          </div>
        </Html>
      </group>
    </group>
  );
};
