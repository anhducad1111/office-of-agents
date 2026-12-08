import React, { useRef } from 'react';
import { Text } from '@react-three/drei';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import type { AgentSession } from '../../shared/types';
import { type DeskSlot } from './roomLayout';

interface WorkstationProps {
  slot: DeskSlot;
  occupant?: AgentSession;
  selected?: boolean;
  dimmed?: boolean;
  onSelect?: (agentId: string) => void;
}

// Shared module-level geometries so 20+ desks reuse GPU buffers with zero per-mount allocations
const SHARED_GEO = {
  seniorTop: new THREE.BoxGeometry(2.45, 0.11, 1.15),
  standardTop: new THREE.BoxGeometry(2.15, 0.1, 1.05),
  juniorTop: new THREE.BoxGeometry(1.38, 0.09, 0.72),
  standardSide: new THREE.BoxGeometry(0.1, 0.76, 0.96),
  juniorSide: new THREE.BoxGeometry(0.08, 0.72, 0.66),
  standardModesty: new THREE.BoxGeometry(1.88, 0.52, 0.06),
  juniorTrim: new THREE.BoxGeometry(1.34, 0.035, 0.04),
  seniorTrim: new THREE.BoxGeometry(2.4, 0.045, 0.04),
  monitorBody: new THREE.BoxGeometry(0.96, 0.56, 0.06),
  monitorScreen: new THREE.PlaneGeometry(0.88, 0.48),
  juniorMonitorBody: new THREE.BoxGeometry(0.76, 0.44, 0.05),
  juniorMonitorScreen: new THREE.PlaneGeometry(0.68, 0.36),
  keyboard: new THREE.BoxGeometry(0.52, 0.03, 0.18),
  chairSeat: new THREE.BoxGeometry(0.6, 0.1, 0.54),
  chairBack: new THREE.BoxGeometry(0.54, 0.62, 0.1),
  chairArm: new THREE.BoxGeometry(0.06, 0.06, 0.42),
  chairStem: new THREE.CylinderGeometry(0.045, 0.045, 0.42, 8),
  chairBase: new THREE.CylinderGeometry(0.28, 0.3, 0.06, 8),
  trashBin: new THREE.CylinderGeometry(0.14, 0.11, 0.4, 10),
  standNeck: new THREE.BoxGeometry(0.1, 0.22, 0.06),
  standBase: new THREE.BoxGeometry(0.36, 0.03, 0.2),
  mug: new THREE.CylinderGeometry(0.065, 0.055, 0.13, 10),
  pot: new THREE.CylinderGeometry(0.08, 0.065, 0.14, 8),
  succulent: new THREE.DodecahedronGeometry(0.1, 0),
};

const SHARED_MAT = {
  woodSide: new THREE.MeshStandardMaterial({ color: '#1b2230', roughness: 0.48, metalness: 0.42 }),
  seniorSide: new THREE.MeshStandardMaterial({ color: '#141925', roughness: 0.42, metalness: 0.48 }),
  woodModesty: new THREE.MeshStandardMaterial({ color: '#242c3d', roughness: 0.62, metalness: 0.25 }),
  trashBin: new THREE.MeshStandardMaterial({ color: '#181c26', roughness: 0.65 }),
  stand: new THREE.MeshStandardMaterial({ color: '#273043', roughness: 0.45, metalness: 0.4 }),
  monitorBody: new THREE.MeshStandardMaterial({ color: '#151b28', roughness: 0.38, metalness: 0.35 }),
  keyboard: new THREE.MeshStandardMaterial({ color: '#94a3b8', roughness: 0.55 }),
  chairBody: new THREE.MeshStandardMaterial({ color: '#273043', roughness: 0.78 }),
  chairArm: new THREE.MeshStandardMaterial({ color: '#1b2230', roughness: 0.55 }),
  chairStem: new THREE.MeshStandardMaterial({ color: '#141923', roughness: 0.45, metalness: 0.45 }),
  chairBase: new THREE.MeshStandardMaterial({ color: '#1b2230', roughness: 0.5, metalness: 0.4 }),
  mugLight: new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.45 }),
  mugTerra: new THREE.MeshStandardMaterial({ color: '#d97757', roughness: 0.5 }),
  pot: new THREE.MeshStandardMaterial({ color: '#272f40', roughness: 0.72 }),
  succulent: new THREE.MeshStandardMaterial({ color: '#3b835f', roughness: 0.75 }),
};

const WorkstationImpl: React.FC<WorkstationProps> = ({
  slot,
  occupant,
  selected,
  dimmed = false,
  onSelect,
}) => {
  const screenMatRef = useRef<THREE.MeshStandardMaterial>(null);

  const isWorking = occupant?.status === 'working' && !occupant.inMeeting;
  const isWaiting = occupant?.status === 'waiting' && !occupant.inMeeting;
  const hasOccupant = Boolean(occupant);
  const variant = slot.variant || 'standard';
  const isSenior = variant === 'senior';
  const isJuniorPod = variant === 'junior-pod';

  useFrame(({ clock }) => {
    if (!screenMatRef.current) return;
    const t = clock.getElapsedTime();
    const dimFactor = dimmed ? 0.35 : 1;
    if (isWorking) {
      screenMatRef.current.emissiveIntensity =
        (0.45 + Math.sin(t * 3.5 + slot.position.x) * 0.14) * dimFactor;
    } else if (isWaiting) {
      screenMatRef.current.emissiveIntensity = (0.4 + Math.sin(t * 2.5) * 0.18) * dimFactor;
    } else {
      screenMatRef.current.emissiveIntensity = (hasOccupant ? 0.12 : isSenior ? 0.06 : 0.02) * dimFactor;
    }
  });

  const screenColor = isWaiting
    ? '#fde68a'
    : isWorking
      ? '#bfdbfe'
      : hasOccupant
        ? '#475569'
        : '#334155';

  const seatOffsetZ = isJuniorPod ? 0.78 : 1.05;
  const tabletopColor = isSenior
    ? selected
      ? '#8c5e3a'
      : '#6e482c'
    : selected
      ? '#a3744b'
      : '#855c3b';
  const squadColor = slot.squadColor || '#6b95e8';

  return (
    <group
      position={[slot.position.x, slot.position.y, slot.position.z]}
      rotation={[0, slot.rotationY, 0]}
      onClick={(e) => {
        if (occupant && onSelect) {
          e.stopPropagation();
          onSelect(occupant.id);
        }
      }}
    >
      {/* Tabletop */}
      <mesh
        position={[0, isJuniorPod ? 0.74 : 0.78, 0]}
        geometry={isSenior ? SHARED_GEO.seniorTop : isJuniorPod ? SHARED_GEO.juniorTop : SHARED_GEO.standardTop}
        castShadow
        receiveShadow
      >
        <meshStandardMaterial color={tabletopColor} roughness={0.68} />
      </mesh>

      {/* Squad Accent LED Strip on Senior & Junior Pod desks */}
      {(isSenior || isJuniorPod) && (
        <mesh
          position={[0, isJuniorPod ? 0.74 : 0.78, isJuniorPod ? 0.37 : 0.58]}
          geometry={isSenior ? SHARED_GEO.seniorTrim : SHARED_GEO.juniorTrim}
        >
          <meshStandardMaterial
            color={squadColor}
            emissive={squadColor}
            emissiveIntensity={dimmed ? 0.15 : isSenior ? 0.45 : 0.35}
            roughness={0.35}
          />
        </mesh>
      )}

      {/* Executive Desk Nameplate for Senior Coordinators */}
      {isSenior && slot.label && (
        <group position={[0, 0.85, 0.42]}>
          <mesh castShadow>
            <boxGeometry args={[1.06, 0.08, 0.12]} />
            <meshStandardMaterial color="#1e293b" roughness={0.5} />
          </mesh>
          <Text
            position={[0, 0.01, 0.065]}
            fontSize={0.065}
            color={squadColor}
            anchorX="center"
            anchorY="middle"
            letterSpacing={0.08}
          >
            {slot.label.toUpperCase()}
          </Text>
        </group>
      )}

      {/* Side Panels */}
      <mesh
        position={[isSenior ? -1.12 : isJuniorPod ? -0.62 : -0.98, isJuniorPod ? 0.37 : 0.39, 0]}
        geometry={isJuniorPod ? SHARED_GEO.juniorSide : SHARED_GEO.standardSide}
        material={isSenior ? SHARED_MAT.seniorSide : SHARED_MAT.woodSide}
        receiveShadow
      />
      <mesh
        position={[isSenior ? 1.12 : isJuniorPod ? 0.62 : 0.98, isJuniorPod ? 0.37 : 0.39, 0]}
        geometry={isJuniorPod ? SHARED_GEO.juniorSide : SHARED_GEO.standardSide}
        material={isSenior ? SHARED_MAT.seniorSide : SHARED_MAT.woodSide}
        receiveShadow
      />

      {!isJuniorPod && (
        <>
          <mesh
            position={[0, 0.48, -0.42]}
            geometry={SHARED_GEO.standardModesty}
            material={SHARED_MAT.woodModesty}
          />
          <mesh position={[1.32, 0.2, 0.22]} geometry={SHARED_GEO.trashBin} material={SHARED_MAT.trashBin} />
        </>
      )}

      {/* Desktop Monitor(s) */}
      {isSenior ? (
        <>
          {[-0.54, 0.54].map((mx, idx) => (
            <group
              key={mx}
              position={[mx, 1.16, -0.18]}
              rotation={[0, idx === 0 ? 0.16 : -0.16, 0]}
            >
              <mesh position={[0, -0.24, -0.02]} geometry={SHARED_GEO.standNeck} material={SHARED_MAT.stand} />
              <mesh position={[0, -0.33, 0]} geometry={SHARED_GEO.standBase} material={SHARED_MAT.stand} />
              <mesh geometry={SHARED_GEO.monitorBody} material={SHARED_MAT.monitorBody} castShadow />
              <mesh position={[0, 0, 0.032]} geometry={SHARED_GEO.monitorScreen}>
                <meshStandardMaterial
                  ref={idx === 0 ? screenMatRef : undefined}
                  color={screenColor}
                  emissive={isWaiting ? '#f59e0b' : squadColor}
                  emissiveIntensity={0.22}
                  roughness={0.35}
                />
              </mesh>
            </group>
          ))}
        </>
      ) : (
        <group position={[0, isJuniorPod ? 1.04 : 1.16, isJuniorPod ? -0.14 : -0.18]}>
          <mesh position={[0, -0.22, -0.02]} geometry={SHARED_GEO.standNeck} material={SHARED_MAT.stand} />
          <mesh position={[0, -0.3, 0]} geometry={SHARED_GEO.standBase} material={SHARED_MAT.stand} />
          <mesh
            geometry={isJuniorPod ? SHARED_GEO.juniorMonitorBody : SHARED_GEO.monitorBody}
            material={SHARED_MAT.monitorBody}
          />
          <mesh
            position={[0, 0, isJuniorPod ? 0.027 : 0.032]}
            geometry={isJuniorPod ? SHARED_GEO.juniorMonitorScreen : SHARED_GEO.monitorScreen}
          >
            <meshStandardMaterial
              ref={screenMatRef}
              color={screenColor}
              emissive={isWaiting ? '#f59e0b' : '#60a5fa'}
              emissiveIntensity={0.12}
              roughness={0.35}
            />
          </mesh>
        </group>
      )}

      {/* Keyboard */}
      <mesh
        position={[0, isJuniorPod ? 0.79 : 0.84, isJuniorPod ? 0.12 : 0.18]}
        geometry={SHARED_GEO.keyboard}
        material={SHARED_MAT.keyboard}
      />

      {/* Desk accessory only on Senior/Standard desks to keep Junior pods clean */}
      {!isJuniorPod &&
        (slot.decorIndex % 2 === 0 ? (
          <mesh
            position={[0.74, 0.9, 0.12]}
            geometry={SHARED_GEO.mug}
            material={slot.decorIndex % 4 === 0 ? SHARED_MAT.mugLight : SHARED_MAT.mugTerra}
          />
        ) : (
          <group position={[-0.78, 0.84, -0.18]}>
            <mesh position={[0, 0.07, 0]} geometry={SHARED_GEO.pot} material={SHARED_MAT.pot} />
            <mesh position={[0, 0.19, 0]} geometry={SHARED_GEO.succulent} material={SHARED_MAT.succulent} />
          </group>
        ))}

      {/* Rolling Office Chair */}
      <group
        position={[0, 0, seatOffsetZ]}
        scale={isJuniorPod ? 0.86 : isSenior ? [1.06, 1.12, 1.06] : 1}
      >
        <mesh position={[0, 0.46, 0]} geometry={SHARED_GEO.chairSeat} material={SHARED_MAT.chairBody} receiveShadow />
        <mesh position={[0, 0.82, 0.23]} geometry={SHARED_GEO.chairBack} material={SHARED_MAT.chairBody} />
        <mesh position={[-0.31, 0.62, 0.02]} geometry={SHARED_GEO.chairArm} material={SHARED_MAT.chairArm} />
        <mesh position={[0.31, 0.62, 0.02]} geometry={SHARED_GEO.chairArm} material={SHARED_MAT.chairArm} />
        <mesh position={[0, 0.24, 0]} geometry={SHARED_GEO.chairStem} material={SHARED_MAT.chairStem} />
        <mesh position={[0, 0.06, 0]} geometry={SHARED_GEO.chairBase} material={SHARED_MAT.chairBase} />
      </group>
    </group>
  );
};

export const Workstation = React.memo(WorkstationImpl, (prev, next) => {
  return (
    prev.slot.id === next.slot.id &&
    prev.slot.position.x === next.slot.position.x &&
    prev.slot.position.z === next.slot.position.z &&
    prev.slot.variant === next.slot.variant &&
    prev.selected === next.selected &&
    prev.dimmed === next.dimmed &&
    prev.occupant?.id === next.occupant?.id &&
    prev.occupant?.status === next.occupant?.status &&
    prev.occupant?.inMeeting === next.occupant?.inMeeting
  );
});
