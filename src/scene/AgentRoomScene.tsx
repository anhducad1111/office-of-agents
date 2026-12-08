import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas } from '@react-three/fiber';
import type { AgentSession, AgentTier, HandoffPulse, MeetingSession } from '../../shared/types';
import { computeAgentPlacements, type AgentPlacement, type Vec3 } from './roomLayout';
import { StudioEnvironment } from './StudioEnvironment';
import { Workstation } from './Workstation';
import { AgentAvatar } from './AgentAvatar';
import { HierarchyLinks } from './HierarchyLinks';
import { MeetingRoom } from './MeetingRoom';
import { GMCorner } from './GMCorner';
import { CameraRig, type CameraGoal } from './CameraRig';
import { shadeHex, type RoomThemeConfig } from './roomTheme';

interface AgentRoomSceneProps {
  agents: AgentSession[];
  meeting: MeetingSession | null;
  directorName?: string;
  handoffs?: HandoffPulse[];
  linksMode?: 'selected' | 'all' | 'off';
  squadFilter?: string;
  tierFilter?: 'all' | AgentTier;
  theme: RoomThemeConfig;
  doorOpenUntil: number;
  enteringAgentIds: Set<string>;
  selectedAgentId: string | null;
  cameraGoal: CameraGoal | null;
  spinPercent: number;
  zoomStepSignal: { delta: number; seq: number } | null;
  onDoorActivity?: (durationMs?: number) => void;
  onSelectAgent: (agentId: string | null, pos?: Vec3) => void;
  onOpenMeeting: () => void;
  taskCount?: number;
  reviewCount?: number;
  onOpenTasks?: () => void;
}

interface DepartingEntry {
  placement: AgentPlacement;
  startedAt: number;
}

export const AgentRoomScene: React.FC<AgentRoomSceneProps> = ({
  agents,
  meeting,
  directorName = 'Director',
  handoffs = [],
  linksMode = 'selected',
  squadFilter = 'all',
  tierFilter = 'all',
  theme,
  doorOpenUntil,
  enteringAgentIds,
  selectedAgentId,
  cameraGoal,
  spinPercent,
  zoomStepSignal,
  onDoorActivity,
  onSelectAgent,
  onOpenMeeting,
  taskCount = 0,
  reviewCount = 0,
  onOpenTasks,
}) => {
  const { desks, pinnedSeniorDesks, meetingSeats, placements, floorBounds } = useMemo(
    () => computeAgentPlacements(agents),
    [agents]
  );

  const isAgentDimmed = useCallback(
    (agent?: AgentSession) => {
      if (!agent) return false;
      if (squadFilter !== 'all') {
        const matchesSquad =
          agent.id === squadFilter ||
          agent.hierarchy?.rootSeniorId === squadFilter ||
          agent.hierarchy?.assignedSeniorId === squadFilter ||
          agent.parentAgentId === squadFilter ||
          agent.hierarchy?.seniorSlot === squadFilter;
        if (!matchesSquad) return true;
      }
      if (tierFilter !== 'all' && agent.hierarchy?.tier !== tierFilter) {
        return true;
      }
      return false;
    },
    [squadFilter, tierFilter]
  );

  // Track seen agent IDs synchronously so any newly spawned desk agent or newly gathered
  // meeting specialist starts OUTSIDE the front door on its very first mount frame (zero pop-in!).
  const initializedRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const arrivalStaggerRef = useRef<Map<string, number>>(new Map());
  const prevPlacementsRef = useRef<Map<string, AgentPlacement>>(new Map());
  const [departingEntries, setDepartingEntries] = useState<DepartingEntry[]>([]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      initializedRef.current = true;
    }, 1200);
    return () => window.clearTimeout(t);
  }, []);

  const currentIds = new Set(placements.map((p) => p.agent.id));
  const newlyArrivedIds: string[] = [];

  if (!initializedRef.current) {
    if (placements.length > 0) {
      for (const p of placements) {
        seenIdsRef.current.add(p.agent.id);
      }
      initializedRef.current = true;
    }
  } else {
    let staggerCounter = 0;
    for (const p of placements) {
      if (!seenIdsRef.current.has(p.agent.id)) {
        seenIdsRef.current.add(p.agent.id);
        arrivalStaggerRef.current.set(p.agent.id, staggerCounter);
        staggerCounter += 1;
        newlyArrivedIds.push(p.agent.id);
      }
    }
  }

  useEffect(() => {
    if (newlyArrivedIds.length > 0) {
      onDoorActivity?.(4200 + newlyArrivedIds.length * 450);
    }

    const removed: DepartingEntry[] = [];
    for (const [id, prevPlacement] of prevPlacementsRef.current.entries()) {
      if (!currentIds.has(id)) {
        removed.push({ placement: prevPlacement, startedAt: Date.now() });
        seenIdsRef.current.delete(id);
        arrivalStaggerRef.current.delete(id);
      }
    }

    if (removed.length > 0) {
      onDoorActivity?.(6200);
      setDepartingEntries((prev) => {
        const existingIds = new Set(prev.map((d) => d.placement.agent.id));
        const additions = removed.filter((r) => !existingIds.has(r.placement.agent.id));
        return [...prev, ...additions];
      });
    }

    const nextMap = new Map<string, AgentPlacement>();
    for (const p of placements) {
      nextMap.set(p.agent.id, p);
    }
    prevPlacementsRef.current = nextMap;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placements]);

  useEffect(() => {
    if (departingEntries.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setDepartingEntries((prev) => prev.filter((d) => now - d.startedAt < 9500));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [departingEntries.length]);

  const handleAgentDeparted = useCallback((agentId: string) => {
    setDepartingEntries((prev) => prev.filter((d) => d.placement.agent.id !== agentId));
  }, []);

  const deskOccupants = useMemo(() => {
    const map = new Map<string, AgentSession>();
    for (const p of placements) {
      if (p.deskSlot) {
        map.set(p.deskSlot.id, p.agent);
      }
    }
    return map;
  }, [placements]);

  const shadowSize = agents.length > 16 ? 1024 : 2048;

  return (
    <div className="scene-viewport" aria-label="Interactive 3D Isometric AI Agent Office">
      <Canvas
        shadows
        dpr={agents.length > 16 ? [1, 1.5] : [1, 2]}
        camera={{ position: [21, 19, 22], fov: 28, near: 0.5, far: 160 }}
        onPointerMissed={() => onSelectAgent(null)}
      >
        <color attach="background" args={[theme.backdropColor]} />

        <ambientLight intensity={theme.ambientIntensity} color={theme.lightColor} />
        <hemisphereLight
          args={[
            theme.lightColor,
            shadeHex(theme.floorColor, -0.14),
            Math.max(0.2, theme.ambientIntensity * 0.56),
          ]}
        />
        <directionalLight
          position={theme.sunPosition}
          intensity={theme.sunIntensity}
          color={theme.lightColor}
          castShadow
          shadow-mapSize-width={shadowSize}
          shadow-mapSize-height={shadowSize}
          shadow-camera-left={-22}
          shadow-camera-right={22}
          shadow-camera-top={22}
          shadow-camera-bottom={-22}
          shadow-bias={-0.0004}
        />

        <StudioEnvironment
          meeting={meeting}
          theme={theme}
          floorBounds={floorBounds}
          doorOpenUntil={doorOpenUntil}
          taskCount={taskCount}
          reviewCount={reviewCount}
          onOpenTasks={onOpenTasks}
        />

        <HierarchyLinks
          placements={placements}
          handoffs={handoffs}
          linksMode={linksMode}
          selectedAgentId={selectedAgentId}
        />

        {[...pinnedSeniorDesks, ...desks].map((slot) => {
          const occupant = deskOccupants.get(slot.id);
          return (
            <Workstation
              key={slot.id}
              slot={slot}
              occupant={occupant}
              selected={Boolean(occupant && occupant.id === selectedAgentId)}
              dimmed={isAgentDimmed(occupant)}
              onSelect={(id) => {
                const pl = placements.find((p) => p.agent.id === id);
                onSelectAgent(id, pl?.targetPosition);
              }}
            />
          );
        })}

        <MeetingRoom meeting={meeting} seats={meetingSeats} onClickRoom={onOpenMeeting} />

        <GMCorner
          meeting={meeting}
          gmMeetingSeat={meetingSeats[0]}
          activeAgentCount={agents.filter((a) => a.zone === 'desk').length}
          directorName={directorName}
          onClickGM={onOpenMeeting}
        />

        {placements.map((p) => {
          const stagger = arrivalStaggerRef.current.get(p.agent.id);
          const shouldEnterFromDoor =
            stagger !== undefined || enteringAgentIds.has(p.agent.id);
          return (
            <AgentAvatar
              key={p.agent.id}
              agent={p.agent}
              targetPosition={p.targetPosition}
              targetRotationY={p.targetRotationY}
              selected={p.agent.id === selectedAgentId}
              dimmed={isAgentDimmed(p.agent)}
              totalAgents={placements.length}
              isSpeaking={Boolean(meeting?.active && meeting.activeSpeakerId === p.agent.id)}
              enterFromDoor={shouldEnterFromDoor}
              enterStagger={stagger ?? 0}
              onSelect={(id) => onSelectAgent(id, p.targetPosition)}
            />
          );
        })}

        {departingEntries
          .filter((d) => !currentIds.has(d.placement.agent.id))
          .map((d, idx) => (
            <AgentAvatar
              key={d.placement.agent.id}
              agent={d.placement.agent}
              targetPosition={d.placement.targetPosition}
              targetRotationY={d.placement.targetRotationY}
              selected={false}
              isSpeaking={false}
              departing
              departStagger={idx}
              onDeparted={handleAgentDeparted}
              onSelect={() => {}}
            />
          ))}

        <CameraRig
          goal={cameraGoal}
          spinPercent={spinPercent}
          zoomStepSignal={zoomStepSignal}
          floorBounds={floorBounds}
        />
      </Canvas>
    </div>
  );
};
