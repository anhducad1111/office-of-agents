import React, { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import {
  BASE_FLOOR_BOUNDS,
  ISO_BASE_AZIMUTH,
  ISO_POLAR_ANGLE,
  type FloorBounds,
} from './roomLayout';

export interface CameraGoal {
  target: [number, number, number];
  distance: number;
  seq: number;
}

interface CameraRigProps {
  goal: CameraGoal | null;
  spinPercent: number; // -100 to +100 (0 = default isometric angle)
  zoomStepSignal: { delta: number; seq: number } | null;
  floorBounds?: FloorBounds;
}

const MIN_DISTANCE = 9.5;
const BASE_MAX_DISTANCE = 44;
const MAX_SPIN_RAD = 0.72; // ~±41° smooth left/right cutaway range
const _camOffset = new THREE.Vector3();

function azimuthFromPercent(percent: number): number {
  const clamped = THREE.MathUtils.clamp(percent, -100, 100);
  return ISO_BASE_AZIMUTH + (clamped / 100) * MAX_SPIN_RAD;
}

function positionFromSpherical(
  target: THREE.Vector3,
  distance: number,
  azimuth: number
): THREE.Vector3 {
  const offset = new THREE.Vector3().setFromSpherical(
    new THREE.Spherical(distance, ISO_POLAR_ANGLE, azimuth)
  );
  return target.clone().add(offset);
}

export const CameraRig: React.FC<CameraRigProps> = ({
  goal,
  spinPercent,
  zoomStepSignal,
  floorBounds = BASE_FLOOR_BOUNDS,
}) => {
  const maxDistance =
    floorBounds.maxZ > BASE_FLOOR_BOUNDS.maxZ + 1 ? 58 : BASE_MAX_DISTANCE;
  const controlsRef = useRef<OrbitControlsImpl>(null);
  const { camera } = useThree();

  const desiredTarget = useRef<THREE.Vector3 | null>(null);
  const desiredDistance = useRef<number | null>(null);
  const desiredAzimuth = useRef<number>(azimuthFromPercent(spinPercent));
  const currentAzimuth = useRef<number>(azimuthFromPercent(spinPercent));
  const initialized = useRef(false);

  // Initialize locked isometric pose
  useEffect(() => {
    if (initialized.current || !controlsRef.current) return;
    initialized.current = true;
    const initTarget = new THREE.Vector3(0, 0.4, 0);
    const az = azimuthFromPercent(spinPercent);
    currentAzimuth.current = az;
    desiredAzimuth.current = az;
    camera.position.copy(positionFromSpherical(initTarget, 37, az));
    controlsRef.current.target.copy(initTarget);
    controlsRef.current.update();
  }, [camera, spinPercent]);

  // Preset / focus-agent / wall-board transitions
  useEffect(() => {
    if (!goal) return;
    desiredTarget.current = new THREE.Vector3(
      goal.target[0],
      THREE.MathUtils.clamp(goal.target[1] ?? 0.4, 0.4, 2.4),
      goal.target[2]
    );
    desiredDistance.current = THREE.MathUtils.clamp(goal.distance, MIN_DISTANCE, maxDistance);
  }, [goal, maxDistance]);

  // Spin percentage control updates azimuth smoothly without touching user's pan target or zoom
  useEffect(() => {
    desiredAzimuth.current = azimuthFromPercent(spinPercent);
  }, [spinPercent]);

  // Zoom button step updates distance cleanly
  useEffect(() => {
    if (!zoomStepSignal || !controlsRef.current) return;
    const currentDist = camera.position.distanceTo(controlsRef.current.target);
    desiredDistance.current = THREE.MathUtils.clamp(
      currentDist + zoomStepSignal.delta,
      MIN_DISTANCE,
      maxDistance
    );
  }, [zoomStepSignal, camera, maxDistance]);

  useFrame((_, rawDelta) => {
    const controls = controlsRef.current;
    if (!controls) return;
    const delta = Math.min(rawDelta, 0.05);
    const alpha = Math.min(1, delta * 7.5);

    // 1. Lerp target when moving to a preset / clicked agent
    if (desiredTarget.current) {
      controls.target.lerp(desiredTarget.current, alpha);
      if (controls.target.distanceTo(desiredTarget.current) < 0.04) {
        controls.target.copy(desiredTarget.current);
        desiredTarget.current = null;
      }
    }

    // Clamp Figma-style pan bounds while preserving wall-board focus elevation when zoomed in
    controls.target.y = THREE.MathUtils.clamp(controls.target.y, 0.4, 2.4);
    controls.target.x = THREE.MathUtils.clamp(controls.target.x, floorBounds.minX, floorBounds.maxX);
    controls.target.z = THREE.MathUtils.clamp(controls.target.z, floorBounds.minZ, floorBounds.maxZ);

    // 2. Compute current distance and smoothly apply zoom/spin updates
    _camOffset.subVectors(camera.position, controls.target);
    let dist = THREE.MathUtils.clamp(_camOffset.length(), MIN_DISTANCE, maxDistance);

    if (desiredDistance.current !== null) {
      dist = THREE.MathUtils.lerp(dist, desiredDistance.current, alpha);
      if (Math.abs(dist - desiredDistance.current) < 0.05) {
        dist = desiredDistance.current;
        desiredDistance.current = null;
      }
    }

    const azDiff = desiredAzimuth.current - currentAzimuth.current;
    if (Math.abs(azDiff) > 0.0005) {
      currentAzimuth.current += azDiff * alpha;
    } else {
      currentAzimuth.current = desiredAzimuth.current;
    }

    // Always place camera at exact locked isometric pitch + controlled spin azimuth
    camera.position.copy(
      positionFromSpherical(controls.target, dist, currentAzimuth.current)
    );
    controls.update();
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.1}
      // ZERO mouse spinning: drag anywhere pans L / R / U / D like Figma
      enableRotate={false}
      enablePan
      panSpeed={1.15}
      screenSpacePanning={false}
      mouseButtons={{
        LEFT: THREE.MOUSE.PAN,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.PAN,
      }}
      touches={{
        ONE: THREE.TOUCH.PAN,
        TWO: THREE.TOUCH.DOLLY_PAN,
      }}
      // Smooth zoom in / out
      enableZoom
      zoomSpeed={0.95}
      minDistance={MIN_DISTANCE}
      maxDistance={maxDistance}
      // Locked polar angle as extra guardrail
      minPolarAngle={ISO_POLAR_ANGLE}
      maxPolarAngle={ISO_POLAR_ANGLE}
      onStart={() => {
        // Cancel automated preset pan/zoom as soon as user pans/zooms manually
        desiredTarget.current = null;
        desiredDistance.current = null;
      }}
    />
  );
};
