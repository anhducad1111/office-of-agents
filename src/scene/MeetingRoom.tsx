import React from 'react';
import type { MeetingSession } from '../../shared/types';
import { MEETING_TABLE_CENTER, type MeetingSeat } from './roomLayout';

interface MeetingRoomProps {
  meeting: MeetingSession | null;
  seats: MeetingSeat[];
  onClickRoom: () => void;
}

export const MeetingRoom: React.FC<MeetingRoomProps> = ({ meeting, seats, onClickRoom }) => {
  const isActive = Boolean(meeting?.active);

  return (
    <group position={[MEETING_TABLE_CENTER.x, 0, MEETING_TABLE_CENTER.z]}>
      {/* Architectural Dark Walnut & Brushed-Steel War Room Conference Table */}
      <group
        onClick={(e) => {
          e.stopPropagation();
          onClickRoom();
        }}
        onPointerOver={() => {
          document.body.style.cursor = 'pointer';
        }}
        onPointerOut={() => {
          document.body.style.cursor = 'auto';
        }}
      >
        {/* Sculpted Matte-Steel Pedestal Base */}
        <mesh position={[0, 0.38, 0]} castShadow receiveShadow>
          <cylinderGeometry args={[0.48, 0.7, 0.76, 24]} />
          <meshStandardMaterial color="#181e2c" roughness={0.45} metalness={0.45} />
        </mesh>

        {/* Smoked Walnut Conference Tabletop (compact War Room scale) */}
        <mesh position={[0, 0.8, 0]} castShadow receiveShadow>
          <cylinderGeometry args={[1.38, 1.34, 0.11, 36]} />
          <meshStandardMaterial
            color={isActive ? '#7b5335' : '#69462d'}
            roughness={0.56}
          />
        </mesh>

        {/* Inset Slate Center Cable & Telemetry Hub */}
        <mesh position={[0, 0.862, 0]}>
          <cylinderGeometry args={[0.52, 0.54, 0.02, 24]} />
          <meshStandardMaterial color="#141a26" roughness={0.5} metalness={0.3} />
        </mesh>

        {/* Conference Speakerphone Puck */}
        <mesh position={[0, 0.895, 0]}>
          <cylinderGeometry args={[0.22, 0.25, 0.05, 16]} />
          <meshStandardMaterial color="#1e293b" roughness={0.4} metalness={0.35} />
        </mesh>
        <mesh position={[0, 0.925, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[0.14, 0.19, 24]} />
          <meshBasicMaterial color={isActive ? '#22c55e' : '#334155'} />
        </mesh>
      </group>

      {/* Sleek Dark Ergonomic Mesh Chairs tucked around the War Room Table */}
      {seats.map((seat) => {
        const localX = seat.position.x - MEETING_TABLE_CENTER.x;
        const localZ = seat.position.z - MEETING_TABLE_CENTER.z;
        return (
          <group
            key={seat.index}
            position={[localX, 0, localZ]}
            rotation={[0, seat.rotationY, 0]}
          >
            <mesh position={[0, 0.45, 0]} castShadow receiveShadow>
              <boxGeometry args={[0.56, 0.08, 0.5]} />
              <meshStandardMaterial color="#273043" roughness={0.75} />
            </mesh>
            <mesh position={[0, 0.8, -0.22]} castShadow>
              <boxGeometry args={[0.5, 0.58, 0.08]} />
              <meshStandardMaterial color="#1e2636" roughness={0.72} />
            </mesh>
            <mesh position={[0, 0.23, 0]}>
              <cylinderGeometry args={[0.038, 0.038, 0.4, 8]} />
              <meshStandardMaterial color="#141923" roughness={0.45} metalness={0.45} />
            </mesh>
            <mesh position={[0, 0.05, 0]}>
              <cylinderGeometry args={[0.25, 0.27, 0.05, 8]} />
              <meshStandardMaterial color="#1b2230" roughness={0.5} metalness={0.4} />
            </mesh>
          </group>
        );
      })}
    </group>
  );
};
