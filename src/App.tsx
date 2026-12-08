import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, startTransition } from 'react';
import {
  Users,
  Plus,
  RefreshCw,
  FileText,
  Search,
  PanelLeftClose,
  PanelLeftOpen,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  RotateCw,
  Link2,
  Palette,
  AlertCircle,
  Bell,
  BellOff,
  History,
  ShieldCheck,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  MeetingSession,
  ProviderModelCatalog,
  RoomSnapshot,
  SeniorSlot,
} from '../shared/types';
import {
  connectRoomSocket,
  initDesktopBridge,
  isHostedRemoteOrigin,
  isTauriDesktop,
  roomApi,
  subscribeBridgeConfig,
  type BridgeConnectionState,
} from './api/roomClient';
import { AgentRoomScene } from './scene/AgentRoomScene';
import {
  CAMERA_PRESETS,
  PROVIDER_COLORS,
  STATUS_COLORS,
  computeAgentPlacements,
  type CameraPreset,
  type Vec3,
} from './scene/roomLayout';
import { loadRoomTheme, saveRoomTheme, type RoomThemeConfig } from './scene/roomTheme';
import { loadRoleProfiles, saveRoleProfiles, type RoleProfile } from './config/roleProfiles';
import {
  loadAlertsEnabled,
  notifyDesktopIfHidden,
  playStudioChime,
  requestDesktopNotificationPermission,
  saveAlertsEnabled,
} from './utils/studioAlerts';
import type { CameraGoal } from './scene/CameraRig';
import { dedupeWorkspacePaths, normalizeWorkspacePath } from '../shared/pathUtils';
import { AgentInspector } from './components/AgentInspector';
import { BrandMark } from './components/BrandMark';
import { CommandDock } from './components/CommandDock';
import { OrgTreeSidebar } from './components/OrgTreeSidebar';
import { RoomCustomizer } from './components/RoomCustomizer';

const HistoricalRecallDrawer = lazy(() =>
  import('./components/HistoricalRecallDrawer').then((m) => ({ default: m.HistoricalRecallDrawer }))
);
const ApprovalQueueModal = lazy(() =>
  import('./components/ApprovalQueueModal').then((m) => ({ default: m.ApprovalQueueModal }))
);

const BridgeModal = lazy(() =>
  import('./components/BridgeModal').then((m) => ({ default: m.BridgeModal }))
);
const MeetingModal = lazy(() =>
  import('./components/MeetingModal').then((m) => ({ default: m.MeetingModal }))
);
const MeetingRecordsModal = lazy(() =>
  import('./components/MeetingRecordsModal').then((m) => ({ default: m.MeetingRecordsModal }))
);
const RoleProfilesModal = lazy(() =>
  import('./components/RoleProfilesModal').then((m) => ({ default: m.RoleProfilesModal }))
);
const TaskBoardModal = lazy(() =>
  import('./components/TaskBoardModal').then((m) => ({ default: m.TaskBoardModal }))
);
const SpawnAgentModal = lazy(() =>
  import('./components/SpawnAgentModal').then((m) => ({ default: m.SpawnAgentModal }))
);

interface Toast {
  id: number;
  level: 'info' | 'success' | 'warn' | 'error';
  text: string;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase() || 'AI';
}

function cleanPreviewText(raw: string): string {
  return raw
    .replace(/^\s*\[Round(?:table)?\s*#\d+(?:\s+Dry-Run)?\]\s*/i, '')
    .replace(/<\/?(?:USER_REQUEST|ide_opened_file|ide_selection|ADDITIONAL_METADATA|CONTEXT_SUMMARY)[^>]*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const EMPTY_SNAPSHOT: RoomSnapshot = {
  agents: [],
  meeting: null,
  meetingHistory: [],
  tasks: [],
  health: {
    claude: { ok: true, count: 0, detail: 'Scanning…' },
    codex: { ok: true, count: 0, detail: 'Scanning…' },
    gemini: { ok: true, count: 0, detail: 'Scanning…' },
    lastScanAt: new Date().toISOString(),
  },
};

export const App: React.FC = () => {
  const [snapshot, setSnapshot] = useState<RoomSnapshot>(EMPTY_SNAPSHOT);
  const [bridgeReady, setBridgeReady] = useState<boolean>(() => !isTauriDesktop());
  const [desktopOsUser, setDesktopOsUser] = useState<string>('');
  const [connectionState, setConnectionState] = useState<BridgeConnectionState>('connecting');
  const [bridgeCwd, setBridgeCwd] = useState<string>('');
  const [bridgeVersion, setBridgeVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [providerFilter, setProviderFilter] = useState<AgentProvider | 'all' | 'meetings'>('all');
  const [rosterMode, setRosterMode] = useState<'tree' | 'flat' | 'meet'>('tree');
  const [squadFilter, setSquadFilter] = useState<string>('all');
  const [linksMode, setLinksMode] = useState<'selected' | 'all' | 'off'>('selected');
  const [search, setSearch] = useState('');
  const [rosterOpen, setRosterOpen] = useState(true);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [resumingMeetingId, setResumingMeetingId] = useState<string | null>(null);
  const [recallOpen, setRecallOpen] = useState(false);
  const [recallSlot, setRecallSlot] = useState<SeniorSlot>('claude-main');
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [spawnParentAgent, setSpawnParentAgent] = useState<AgentSession | null>(null);

  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [cameraGoal, setCameraGoal] = useState<CameraGoal | null>(null);
  const [spinPercent, setSpinPercent] = useState<number>(0);
  const [zoomStepSignal, setZoomStepSignal] = useState<{ delta: number; seq: number } | null>(null);
  const [activePreset, setActivePreset] = useState<CameraPreset>('overview');
  const camSeq = useRef(0);

  const [bridgeModalOpen, setBridgeModalOpen] = useState(false);
  const [meetingModalOpen, setMeetingModalOpen] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [taskBoardOpen, setTaskBoardOpen] = useState(false);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [roleSetupOpen, setRoleSetupOpen] = useState(false);
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [chatExpanded, setChatExpanded] = useState(false);
  const [roomTheme, setRoomTheme] = useState<RoomThemeConfig>(() => loadRoomTheme());
  const [roleProfiles, setRoleProfiles] = useState<RoleProfile[]>(() => loadRoleProfiles());
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(() => loadAlertsEnabled());
  const prevWaitingIdsRef = useRef<Set<string>>(new Set());
  const prevExecRunningRef = useRef<boolean>(false);
  const prevTaskStatusesRef = useRef<Map<string, string>>(new Map());
  const [providerCatalog, setProviderCatalog] = useState<ProviderModelCatalog | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [doorOpenUntil, setDoorOpenUntil] = useState<number>(0);
  const [enteringAgentIds, setEnteringAgentIds] = useState<Set<string>>(() => new Set());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const desktopMode = useMemo(() => isTauriDesktop(), []);
  const hostedOnline = useMemo(() => isHostedRemoteOrigin(), []);
  const connected = connectionState === 'connected';

  const handleRoomThemeChange = useCallback((next: RoomThemeConfig) => {
    setRoomTheme(next);
    saveRoomTheme(next);
  }, []);

  const handleRoleProfilesChange = useCallback((next: RoleProfile[]) => {
    setRoleProfiles(next);
    saveRoleProfiles(next);
  }, []);

  const notify = useCallback((level: Toast['level'], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-3), { id, level, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const handleRenameDirector = useCallback(
    async (nextName: string) => {
      try {
        const res = await roomApi.setDirectorName(nextName);
        if (res.ok) {
          setDesktopOsUser(res.directorName);
          setSnapshot((prev) => ({ ...prev, directorName: res.directorName }));
          notify('success', `Director updated to ${res.directorName}`);
        }
      } catch {
        notify('error', 'Failed to update director name');
      }
    },
    [notify]
  );

  useEffect(() => {
    return subscribeBridgeConfig(() => {
      setBridgeVersion((v) => v + 1);
    });
  }, []);

  const handleRefreshProviderCatalog = useCallback(async (forceRefresh = true) => {
    setLoadingCatalog(true);
    try {
      const cat = await roomApi.getProviderModels(forceRefresh);
      setProviderCatalog(cat);
      return cat;
    } catch {
      return null;
    } finally {
      setLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;
    void initDesktopBridge().then((cfg) => {
      if (!active) return;
      if (cfg?.osUser) setDesktopOsUser(cfg.osUser);
      setBridgeReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!bridgeReady) return;
    roomApi
      .getHealth()
      .then((h) => {
        if (h.cwd) setBridgeCwd(normalizeWorkspacePath(h.cwd));
        if (h.requiresToken && !h.authorized) {
          setConnectionState('auth_required');
        }
      })
      .catch(() => {});

    roomApi
      .getSnapshot()
      .then((snap) => setSnapshot(snap))
      .catch(() => {});

    void handleRefreshProviderCatalog(false);

    const disconnect = connectRoomSocket(
      (ev) => {
        if (ev.type === 'snapshot') {
          // Streaming snapshots are low-priority: keep typing/clicks responsive while the scene catches up.
          startTransition(() => setSnapshot(ev.payload));
        } else if (ev.type === 'toast') {
          notify(ev.payload.level, ev.payload.text);
        }
      },
      (state) => setConnectionState(state)
    );
    return disconnect;
  }, [notify, bridgeVersion, bridgeReady, handleRefreshProviderCatalog]);

  const filteredAgents = useMemo(() => {
    if (providerFilter === 'meetings') return [];
    const q = search.trim().toLowerCase();
    return snapshot.agents.filter((a) => {
      if (providerFilter !== 'all' && a.provider !== providerFilter) return false;
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.repoName.toLowerCase().includes(q) ||
        a.sourceLabel.toLowerCase().includes(q) ||
        a.currentTask.toLowerCase().includes(q) ||
        a.provider.toLowerCase().includes(q)
      );
    });
  }, [snapshot.agents, providerFilter, search]);

  const allMeetingChats = useMemo<MeetingSession[]>(() => {
    const list: MeetingSession[] = [];
    if (snapshot.meeting?.active) {
      list.push(snapshot.meeting);
    }
    for (const hist of snapshot.meetingHistory) {
      if (!snapshot.meeting?.active || hist.id !== snapshot.meeting.id) {
        list.push(hist);
      }
    }
    return list;
  }, [snapshot.meeting, snapshot.meetingHistory]);

  const filteredMeetings = useMemo(() => {
    if (providerFilter !== 'all' && providerFilter !== 'meetings') return [];
    const q = search.trim().toLowerCase();
    if (!q) return allMeetingChats;
    return allMeetingChats.filter((m) => {
      const participantsText = (m.participantSummary || [])
        .map((p) => `${p.name} ${p.role} ${p.provider}`)
        .join(' ')
        .toLowerCase();
      return (
        m.topic.toLowerCase().includes(q) ||
        (m.repoName || '').toLowerCase().includes(q) ||
        (m.agenda || '').toLowerCase().includes(q) ||
        (m.conclusion || '').toLowerCase().includes(q) ||
        participantsText.includes(q)
      );
    });
  }, [allMeetingChats, providerFilter, search]);

  const selectedAgent = useMemo(
    () => snapshot.agents.find((a) => a.id === selectedAgentId) || null,
    [snapshot.agents, selectedAgentId]
  );

  const stats = useMemo(() => {
    const atDesks = snapshot.agents.filter((a) => a.zone === 'desk').length;
    const resting = snapshot.agents.filter((a) => a.zone === 'rest').length;
    const waiting = snapshot.agents.filter((a) => a.status === 'waiting').length;
    return { total: snapshot.agents.length, atDesks, resting, waiting };
  }, [snapshot.agents]);

  // Subtle audio chime + optional desktop alert when an agent asks for GM attention or a schedule completes
  useEffect(() => {
    const currentWaiting = snapshot.agents.filter((a) => a.status === 'waiting');
    const prevWaiting = prevWaitingIdsRef.current;
    const newlyWaiting = currentWaiting.filter((a) => !prevWaiting.has(a.id));
    prevWaitingIdsRef.current = new Set(currentWaiting.map((a) => a.id));

    const execRunning = Boolean(snapshot.meeting?.execution?.running);
    const execJustFinished = prevExecRunningRef.current && !execRunning;
    prevExecRunningRef.current = execRunning;

    const prevTaskMap = prevTaskStatusesRef.current;
    const newlyInReview = snapshot.tasks.filter(
      (t) => t.status === 'review' && prevTaskMap.get(t.id) === 'in_progress'
    );
    prevTaskStatusesRef.current = new Map(snapshot.tasks.map((t) => [t.id, t.status]));

    if (!alertsEnabled) return;
    if (newlyWaiting.length > 0) {
      playStudioChime('attention');
      const who = newlyWaiting.map((a) => a.name).join(', ');
      notifyDesktopIfHidden('Agent needs your attention', `${who} is waiting for your input.`);
    } else if (execJustFinished && snapshot.meeting) {
      playStudioChime('complete');
      notifyDesktopIfHidden(
        'Scheduled execution finished',
        `"${snapshot.meeting.topic}" steps completed — agents returned to Rest Lounge.`
      );
    } else if (newlyInReview.length > 0) {
      playStudioChime('complete');
      const first = newlyInReview[0];
      notify('success', `"${first.title}" completed by ${first.assigneeName || 'agent'} — ready in Review!`);
      notifyDesktopIfHidden(
        'Task ready for your review',
        `${first.assigneeName || 'Agent'} finished "${first.title}" and moved it to Review.`
      );
    }
  }, [snapshot.agents, snapshot.meeting, snapshot.tasks, alertsEnabled, notify]);

  const handleToggleAlerts = () => {
    const next = !alertsEnabled;
    setAlertsEnabled(next);
    saveAlertsEnabled(next);
    if (next) {
      void requestDesktopNotificationPermission();
      playStudioChime('complete');
      notify('info', 'Studio alerts & chimes enabled');
    } else {
      notify('info', 'Studio alerts muted');
    }
  };

  const recentWorkspaces = useMemo(() => {
    const rawList: string[] = [];
    for (const a of snapshot.agents) {
      if (a.cwd) rawList.push(a.cwd);
    }
    if (bridgeCwd) rawList.push(bridgeCwd);
    return dedupeWorkspacePaths(rawList);
  }, [snapshot.agents, bridgeCwd]);

  const defaultCwd = recentWorkspaces[0] || bridgeCwd || '~';

  const moveCameraToPreset = useCallback((preset: CameraPreset) => {
    const cfg = CAMERA_PRESETS[preset];
    camSeq.current += 1;
    setActivePreset(preset);
    setCameraGoal({
      target: cfg.target,
      distance: cfg.distance,
      seq: camSeq.current,
    });
  }, []);

  // Clicking the 3D wall Task Board zooms the camera onto it, then opens the board
  const taskZoomTimer = useRef<number | null>(null);
  const openTaskBoardWithZoom = useCallback(() => {
    if (taskZoomTimer.current) window.clearTimeout(taskZoomTimer.current);
    setSelectedAgentId(null);
    setCustomizerOpen(false);
    camSeq.current += 1;
    setCameraGoal({ target: [4.1, 2.05, -9.6], distance: 9.5, seq: camSeq.current });
    taskZoomTimer.current = window.setTimeout(() => {
      setTaskBoardOpen(true);
      taskZoomTimer.current = null;
    }, 650);
  }, []);

  const closeTaskBoard = useCallback(() => {
    setTaskBoardOpen(false);
    camSeq.current += 1;
    const cfg = CAMERA_PRESETS.overview;
    setActivePreset('overview');
    setCameraGoal({ target: cfg.target, distance: cfg.distance, seq: camSeq.current });
  }, []);

  useEffect(
    () => () => {
      if (taskZoomTimer.current) window.clearTimeout(taskZoomTimer.current);
    },
    []
  );

  const focusAgentPosition = useCallback(
    (pos?: Vec3, opts?: { offsetForDrawer?: boolean }) => {
      if (!pos) return;
      camSeq.current += 1;
      // Offset look-at slightly along camera screen-right so the agent sits centered in the
      // visible 3D window beside the 520px right-hand Conversation Drawer.
      const shift = opts?.offsetForDrawer === false ? 0 : rosterOpen ? 1.15 : 1.75;
      const az = Math.PI / 4 + (spinPercent / 100) * Math.PI;
      const rightX = Math.cos(az);
      const rightZ = -Math.sin(az);
      setCameraGoal({
        target: [pos.x + rightX * shift, 0.55, pos.z + rightZ * shift],
        distance: 12.5,
        seq: camSeq.current,
      });
    },
    [rosterOpen, spinPercent]
  );

  const focusAgentById = useCallback(
    (agentId: string, agentsList: AgentSession[] = snapshot.agents) => {
      const { placements } = computeAgentPlacements(agentsList);
      const match = placements.find((p) => p.agent.id === agentId);
      if (match) {
        focusAgentPosition(match.targetPosition, { offsetForDrawer: true });
      }
    },
    [focusAgentPosition, snapshot.agents]
  );

  const focusSquadBySeniorId = useCallback(
    (seniorId: string) => {
      const { placements } = computeAgentPlacements(snapshot.agents);
      const squadPlacements = placements.filter(
        (p) =>
          p.agent.id === seniorId ||
          p.agent.parentAgentId === seniorId ||
          p.agent.hierarchy?.rootSeniorId === seniorId ||
          p.agent.hierarchy?.assignedSeniorId === seniorId ||
          `senior-${p.agent.hierarchy?.seniorSlot}` === seniorId
      );
      if (squadPlacements.length === 0) {
        moveCameraToPreset('command');
        return;
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of squadPlacements) {
        minX = Math.min(minX, p.targetPosition.x);
        maxX = Math.max(maxX, p.targetPosition.x);
        minZ = Math.min(minZ, p.targetPosition.z);
        maxZ = Math.max(maxZ, p.targetPosition.z);
      }
      const span = Math.max(maxX - minX, maxZ - minZ, 8);
      camSeq.current += 1;
      setCameraGoal({
        target: [(minX + maxX) / 2, 0.4, (minZ + maxZ) / 2],
        distance: Math.min(34, Math.max(13, span * 1.45)),
        seq: camSeq.current,
      });
    },
    [moveCameraToPreset, snapshot.agents]
  );

  const handlePinSenior = useCallback(
    async (slot: SeniorSlot) => {
      try {
        const res = await roomApi.pinSenior({ slot, cwd: defaultCwd });
        if (res.ok) {
          setSnapshot(res.snapshot);
          setSelectedAgentId(res.agent.id);
          moveCameraToPreset('command');
          notify('success', `Pinned ${slot === 'claude-main' ? 'Claude Main' : 'AGY Main'} to Senior Command Desk`);
        }
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Failed to pin Senior Coordinator');
      }
    },
    [defaultCwd, moveCameraToPreset, notify]
  );

  const handleOpenRecall = useCallback((slot: SeniorSlot) => {
    setRecallSlot(slot);
    setRecallOpen(true);
  }, []);

  const handleDoorActivity = useCallback((durationMs = 4200) => {
    setDoorOpenUntil((prev) => Math.max(prev, Date.now() + durationMs));
  }, []);

  const handleAgentSpawned = useCallback(
    (agent: AgentSession) => {
      // Open the office entrance door and let the new specialist walk/run from the door to a free chair!
      handleDoorActivity(4500);
      setEnteringAgentIds((prev) => {
        const next = new Set(prev);
        next.add(agent.id);
        return next;
      });
      window.setTimeout(() => {
        setEnteringAgentIds((prev) => {
          if (!prev.has(agent.id)) return prev;
          const next = new Set(prev);
          next.delete(agent.id);
          return next;
        });
      }, 9000);

      // Optimistically show the new agent right away so they start walking in from the entrance door
      const nextAgents = snapshot.agents.some((a) => a.id === agent.id)
        ? snapshot.agents
        : [...snapshot.agents, agent];
      setSnapshot((prev) => {
        if (prev.agents.some((a) => a.id === agent.id)) return prev;
        return { ...prev, agents: [...prev.agents, agent] };
      });
      setCustomizerOpen(false);
      setSelectedAgentId(agent.id);
      // Let the user watch the door open & agent walk across the office before settling tight on their chair
      moveCameraToPreset('desks');
      window.setTimeout(() => {
        focusAgentById(agent.id, nextAgents);
      }, 1500);
      notify('success', `${agent.name} (${agent.role}) walked in through the front door and is heading to a free desk!`);
    },
    [focusAgentById, handleDoorActivity, moveCameraToPreset, notify, snapshot.agents]
  );

  const handleResumeMeeting = useCallback(
    async (meetingId: string) => {
      if (resumingMeetingId) return;
      setResumingMeetingId(meetingId);
      try {
        const res = await roomApi.resumeMeeting(meetingId);
        if (res.ok && res.meeting) {
          setRecordsOpen(false);
          setSelectedRecordId(null);
          setSelectedAgentId(null);
          setCustomizerOpen(false);
          moveCameraToPreset('meeting');
          setMeetingModalOpen(true);
          notify(
            'success',
            `Resumed "${res.meeting.topic}" — gathered ${res.meeting.participantIds.length} participants to the Meeting Room.`
          );
        } else {
          notify('warn', res.detail || 'Could not resume meeting');
        }
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Failed to resume meeting');
      } finally {
        setResumingMeetingId(null);
      }
    },
    [moveCameraToPreset, notify, resumingMeetingId]
  );

  const stepSpin = useCallback((deltaPct: number) => {
    setSpinPercent((prev) => Math.max(-100, Math.min(100, prev + deltaPct)));
  }, []);

  const stepZoom = useCallback((delta: number) => {
    camSeq.current += 1;
    setZoomStepSignal({ delta, seq: camSeq.current });
  }, []);

  const handleSelectAgent = useCallback(
    (agentId: string | null, pos?: Vec3) => {
      setSelectedAgentId(agentId);
      if (!agentId) {
        setChatExpanded(false);
        return;
      }
      setCustomizerOpen(false);
      if (pos) {
        focusAgentPosition(pos, { offsetForDrawer: true });
      } else {
        focusAgentById(agentId);
      }
    },
    [focusAgentById, focusAgentPosition]
  );

  const handleToggleAgentMeeting = useCallback(
    async (agentId: string) => {
      if (snapshot.meeting?.active) {
        notify('info', 'A meeting is currently active — open Meeting Chat to view or mark it ended.');
        setMeetingModalOpen(true);
      } else {
        setMeetingModalOpen(true);
      }
      void agentId;
    },
    [snapshot.meeting, notify]
  );

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      const snap = await roomApi.refresh();
      setSnapshot(snap);
      notify('info', `Synced ${snap.agents.length} sessions`);
    } catch {
      notify('error', 'Failed to refresh session scan');
    } finally {
      setRefreshing(false);
    }
  };

  const handleClearRestLounge = async () => {
    try {
      const res = await roomApi.dismissAllRestingAgents();
      if (res.dismissed > 0) {
        if (selectedAgent?.zone === 'rest') {
          setSelectedAgentId(null);
          setChatExpanded(false);
        }
        moveCameraToPreset('overview');
        notify(
          'info',
          `Said bye to ${res.dismissed} resting agent${res.dismissed === 1 ? '' : 's'} — walking out of the office.`
        );
      }
    } catch {
      notify('error', 'Failed to clear resting agents');
    }
  };

  const handleRestoreDismissed = async () => {
    try {
      const res = await roomApi.restoreDismissedAgents();
      if (res.restored > 0) {
        notify(
          'success',
          `Restored ${res.restored} dismissed session${res.restored === 1 ? '' : 's'} to the Rest Lounge.`
        );
      }
    } catch {
      notify('error', 'Failed to restore dismissed sessions');
    }
  };

  const directorName = snapshot.directorName || desktopOsUser || 'Director';

  return (
    <div className="app-shell">
      {/* Figma-Style Pan + Locked Isometric 3D Office Canvas */}
      <AgentRoomScene
        agents={snapshot.agents}
        meeting={snapshot.meeting}
        directorName={directorName}
        handoffs={snapshot.handoffs || []}
        linksMode={linksMode}
        squadFilter={squadFilter}
        theme={roomTheme}
        doorOpenUntil={doorOpenUntil}
        enteringAgentIds={enteringAgentIds}
        selectedAgentId={selectedAgentId}
        cameraGoal={cameraGoal}
        spinPercent={spinPercent}
        zoomStepSignal={zoomStepSignal}
        onDoorActivity={handleDoorActivity}
        onSelectAgent={handleSelectAgent}
        onOpenMeeting={() => {
          setMeetingModalOpen(true);
        }}
        taskCount={snapshot.tasks.length}
        reviewCount={snapshot.tasks.filter((t) => t.status === 'review').length}
        onOpenTasks={openTaskBoardWithZoom}
      />

      {/* OLED 3-Zone Command Header */}
      <header className="top-bar">
        <div className="top-bar-left">
          <button
            type="button"
            className="icon-btn"
            aria-label={rosterOpen ? 'Hide roster' : 'Show roster'}
            title={rosterOpen ? 'Hide sidebar' : 'Show sidebar'}
            onClick={() => setRosterOpen((v) => !v)}
          >
            {rosterOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
          <span className="brand-lockup">
            <BrandMark size={24} />
            <span className="brand-wordmark">Office of Agents</span>
          </span>
          <button
            type="button"
            className={`bridge-status-pill is-${connectionState}`}
            title={
              desktopMode
                ? stats.waiting > 0
                  ? 'Jump to agents waiting for review'
                  : 'Embedded Rust runtime status — click to rescan sessions'
                : 'Configure local bridge connection'
            }
            onClick={() => {
              if (desktopMode) {
                if (stats.waiting > 0) {
                  moveCameraToPreset('attention');
                } else {
                  void handleManualRefresh();
                }
              } else {
                setBridgeModalOpen(true);
              }
            }}
          >
            <span className={`live-dot ${connected ? 'is-online' : 'is-offline'}`} />
            {connected ? (
              <span className="hud-mono-stats">
                {stats.atDesks} desk · {stats.resting} rest
                {stats.waiting > 0 && ` · ${stats.waiting} wait`}
              </span>
            ) : connectionState === 'auth_required' ? (
              <span>Token Required</span>
            ) : connectionState === 'connecting' ? (
              <span>Starting…</span>
            ) : (
              <span>Offline</span>
            )}
          </button>
        </div>

        <nav className="top-bar-center" aria-label="Primary workspace actions">
          <button
            type="button"
            className="btn btn-primary hud-action-btn"
            onClick={() => {
              setSpawnParentAgent(null);
              setSpawnOpen(true);
            }}
          >
            <Plus size={14} />
            New Session
          </button>

          <button
            type="button"
            className={`btn hud-action-btn ${snapshot.meeting?.active ? 'btn-accent' : 'btn-secondary'}`}
            onClick={() => setMeetingModalOpen(true)}
          >
            <Users size={14} />
            {snapshot.meeting?.active
              ? `Meeting (${snapshot.meeting.participantIds.length})`
              : 'Meeting'}
          </button>

          <button
            type="button"
            className="btn btn-secondary hud-action-btn"
            title="Search & recall historical local sessions across all accounts (0 tokens)"
            onClick={() => handleOpenRecall('claude-main')}
          >
            <History size={14} />
            Recall
          </button>

          <button
            type="button"
            className="btn btn-secondary hud-action-btn"
            onClick={() => setRecordsOpen(true)}
          >
            <FileText size={14} />
            Notes
            {snapshot.meetingHistory.length > 0 && (
              <span className="hud-pill-count">{snapshot.meetingHistory.length}</span>
            )}
          </button>
        </nav>

        <div className="top-bar-right">
          {stats.waiting > 0 && (
            <button
              type="button"
              className="btn btn-attention"
              title="Jump to agents asking for your attention"
              onClick={() => moveCameraToPreset('attention')}
            >
              <AlertCircle size={13} />
              <span className="hud-mono-stats">{stats.waiting}</span>
            </button>
          )}

          {(() => {
            const pendingCount = snapshot.pendingApprovals?.length ?? 0;
            const anyBreakerOpen = snapshot.safetyPolicy
              ? Object.values(snapshot.safetyPolicy.providers).some((p) => p.circuitOpen)
              : false;
            return (
              <button
                type="button"
                className={`icon-btn approval-notif-btn ${pendingCount > 0 ? 'is-pulsing' : ''} ${anyBreakerOpen ? 'is-breaker-open' : ''}`}
                aria-label="Safe Invocation & Approval Queue"
                title={
                  anyBreakerOpen
                    ? 'Safety breaker tripped — click to inspect provider limits'
                    : pendingCount > 0
                      ? `${pendingCount} Senior delegation(s) awaiting approval`
                      : 'Safe invocation rules & approval queue'
                }
                onClick={() => setApprovalOpen(true)}
              >
                <ShieldCheck size={15} />
                {pendingCount > 0 && <span className="approval-count-badge">{pendingCount}</span>}
              </button>
            );
          })()}

          <button
            type="button"
            className={`icon-btn ${customizerOpen ? 'is-active' : ''}`}
            aria-label="Room style and theme"
            title="Customize room colors and lighting"
            onClick={() => {
              setSelectedAgentId(null);
              setMeetingModalOpen(false);
              setSpawnOpen(false);
              setRecordsOpen(false);
              setTaskBoardOpen(false);
              setApprovalOpen(false);
              setRoleSetupOpen(false);
              setRecallOpen(false);
              setCustomizerOpen((v) => !v);
            }}
          >
            <Palette size={15} />
          </button>

          {!desktopMode && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Configure bridge"
              title="Configure local bridge connection"
              onClick={() => setBridgeModalOpen(true)}
            >
              <Link2 size={15} />
            </button>
          )}

          <button
            type="button"
            className={`icon-btn ${alertsEnabled ? '' : 'is-muted'}`}
            aria-label={alertsEnabled ? 'Mute studio alerts' : 'Enable studio alerts'}
            title={
              alertsEnabled
                ? 'Studio alerts ON — click to mute'
                : 'Studio alerts muted — click to enable'
            }
            onClick={handleToggleAlerts}
          >
            {alertsEnabled ? <Bell size={14} /> : <BellOff size={14} />}
          </button>

          <button
            type="button"
            className="icon-btn"
            aria-label="Refresh sessions"
            title="Rescan Claude, Codex, and Gemini sessions"
            onClick={handleManualRefresh}
          >
            <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
          </button>
        </div>
      </header>

      {/* Clean Left Roster Sidebar */}
      {rosterOpen && (
        <aside className="roster-rail" aria-label="Live AI Agent Sessions">
          <div className="roster-controls">
            <div className="search-box">
              <Search size={13} />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search agents, repos, apps…"
                aria-label="Search sessions"
              />
            </div>
            <div className="provider-tabs">
              {(
                [
                  ['tree', 'Tree', snapshot.agents.length],
                  ['flat', 'Flat', snapshot.agents.length],
                  ['meet', 'Meet', allMeetingChats.length],
                ] as const
              ).map(([mode, label, count]) => (
                <button
                  key={mode}
                  type="button"
                  className={`filter-tab ${rosterMode === mode ? 'is-active' : ''}`}
                  onClick={() => {
                    setRosterMode(mode);
                    setProviderFilter(mode === 'meet' ? 'meetings' : 'all');
                  }}
                >
                  {label}
                  <span>{count}</span>
                </button>
              ))}
            </div>
            {rosterMode === 'flat' && (
              <div className="provider-tabs">
                {(['all', 'claude', 'codex', 'gemini'] as const).map((p) => {
                  const count =
                    p === 'all'
                      ? snapshot.agents.length
                      : snapshot.agents.filter((a) => a.provider === p).length;
                  const label = p === 'all' ? 'All' : p[0].toUpperCase() + p.slice(1);
                  return (
                    <button
                      key={p}
                      type="button"
                      className={`filter-tab ${providerFilter === p ? 'is-active' : ''}`}
                      onClick={() => setProviderFilter(p)}
                    >
                      {label}
                      <span>{count}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {rosterMode === 'tree' ? (
            <OrgTreeSidebar
              agents={snapshot.agents}
              pinnedSeniors={snapshot.pinnedSeniors || {}}
              directorName={directorName}
              selectedAgentId={selectedAgentId}
              squadFilter={squadFilter}
              linksMode={linksMode}
              search={search}
              onSelectAgent={(id) => handleSelectAgent(id)}
              onFocusDirector={() => moveCameraToPreset('command')}
              onRenameDirector={handleRenameDirector}
              onFocusSquad={focusSquadBySeniorId}
              onPinSenior={(slot) => void handlePinSenior(slot)}
              onOpenRecall={handleOpenRecall}
              onChangeSquadFilter={setSquadFilter}
              onChangeLinksMode={setLinksMode}
            />
          ) : (
          <div className="roster-list scroller">
            {filteredAgents.length === 0 && filteredMeetings.length === 0 ? (
              <div className="empty-state">
                <p>{providerFilter === 'meetings' ? 'No meeting chats yet' : 'No sessions found'}</p>
                <span>
                  {providerFilter === 'meetings'
                    ? 'Start a Meeting to store live and ended group chats here.'
                    : 'Open Claude, Codex, or Antigravity, or spawn a new agent.'}
                </span>
              </div>
            ) : (
              <>
                {filteredAgents.length > 0 && (
                  <>
                    {providerFilter === 'all' && filteredMeetings.length > 0 && (
                      <div className="roster-section-header">
                        <span>Agents</span>
                        <span>{filteredAgents.length}</span>
                      </div>
                    )}
                    {filteredAgents.map((agent: AgentSession) => {
                      const palette = PROVIDER_COLORS[agent.provider];
                      const statusColor = STATUS_COLORS[agent.status] || '#71717a';
                      const isSelected = agent.id === selectedAgentId;
                      const stateLabel =
                        agent.zone === 'attention'
                          ? 'Waiting'
                          : agent.zone === 'rest'
                            ? agent.inactiveHours < 1
                              ? `${Math.max(1, Math.round(agent.inactiveHours * 60))}m`
                              : `${agent.inactiveHours.toFixed(1)}h`
                            : agent.status === 'working'
                              ? 'Active'
                              : 'Idle';
                      const previewText =
                        cleanPreviewText(agent.currentTask || agent.lastMessage || '') ||
                        `Session in ${agent.repoName || 'workspace'}`;
                      return (
                        <div
                          key={agent.id}
                          className={`roster-row ${isSelected ? 'is-selected' : ''}`}
                          onClick={() => handleSelectAgent(agent.id)}
                        >
                          <div
                            className="roster-avatar"
                            style={{ background: palette.primary }}
                            title={`${palette.label} · ${agent.status}`}
                          >
                            {initialsFor(agent.name)}
                            <span
                              className={`roster-status-dot ${
                                agent.status === 'working' ? 'is-pulse' : ''
                              }`}
                              style={{ background: statusColor }}
                            />
                          </div>
                          <div className="roster-body">
                            <div className="roster-top">
                              <strong className="roster-name">{agent.name}</strong>
                              <span
                                className={`roster-time ${
                                  agent.zone === 'attention'
                                    ? 'is-waiting'
                                    : agent.status === 'working'
                                      ? 'is-active'
                                      : ''
                                }`}
                              >
                                {stateLabel}
                              </span>
                            </div>
                            <p className="roster-task">{previewText}</p>
                            <div className="roster-meta">
                              <span className="record-repo-chip">{agent.repoName}</span>
                              <span className="roster-src">{agent.role}</span>
                              <button
                                type="button"
                                className={`roster-meet-btn ${agent.inMeeting ? 'is-in' : ''}`}
                                title={
                                  agent.inMeeting ? 'Send back to desk' : 'Pull to meeting table'
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleAgentMeeting(agent.id);
                                }}
                              >
                                {agent.inMeeting ? 'In' : '+'}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}

                {filteredMeetings.length > 0 && (
                  <>
                    <div className="roster-section-header">
                      <span>Meeting Chats</span>
                      <span>{filteredMeetings.length}</span>
                    </div>
                    {filteredMeetings.map((m) => {
                      const isLive = Boolean(m.active);
                      const squad = (m.participantSummary || []).slice(0, 3);
                      const participantCount =
                        m.participantSummary?.length || m.participantIds?.length || 0;
                      const lastMsg = [...(m.messages || [])]
                        .reverse()
                        .find((msg) => msg.senderId !== 'system');
                      const rawSnippet = lastMsg
                        ? `${lastMsg.senderName}: ${lastMsg.content}`
                        : m.conclusion || m.agenda || `${m.messages?.length || 0} messages saved`;
                      const snippet = cleanPreviewText(rawSnippet);
                      const stampIso = m.endedAt || m.startedAt;
                      const timeLabel = stampIso
                        ? new Date(stampIso).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })
                        : '';
                      const isResumingThis = resumingMeetingId === m.id;

                      return (
                        <div
                          key={m.id}
                          className={`roster-row roster-meeting-row ${isLive ? 'is-live-meeting' : ''}`}
                          onClick={() => {
                            if (isLive) {
                              setSelectedAgentId(null);
                              setCustomizerOpen(false);
                              moveCameraToPreset('meeting');
                              setMeetingModalOpen(true);
                            } else {
                              setSelectedRecordId(m.id);
                              setRecordsOpen(true);
                            }
                          }}
                        >
                          <div className="record-avatar-stack" aria-hidden="true">
                            {squad.length > 0 ? (
                              squad.map((p, i) => (
                                <span
                                  key={`${p.name}-${i}`}
                                  className="record-mini-avatar"
                                  style={{ background: PROVIDER_COLORS[p.provider].primary }}
                                >
                                  {initialsFor(p.name)}
                                </span>
                              ))
                            ) : (
                              <span
                                className="record-mini-avatar"
                                style={{ background: '#d4a146' }}
                              >
                                GM
                              </span>
                            )}
                          </div>
                          <div className="roster-body">
                            <div className="roster-top">
                              <strong className="roster-name">{m.topic}</strong>
                              {isLive ? (
                                <span className="roster-meeting-badge is-live">Live</span>
                              ) : (
                                <span className="roster-time">{timeLabel}</span>
                              )}
                            </div>
                            <p className="roster-task">{snippet}</p>
                            <div className="roster-meta">
                              <span className="record-repo-chip">{m.repoName || 'workspace'}</span>
                              <span className="roster-src">
                                {participantCount} {participantCount === 1 ? 'agent' : 'agents'}
                              </span>
                              {isLive ? (
                                <button
                                  type="button"
                                  className="roster-meet-btn is-in"
                                  title="Open live meeting chat"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    moveCameraToPreset('meeting');
                                    setMeetingModalOpen(true);
                                  }}
                                >
                                  <Users size={11} />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="roster-meet-btn roster-resume-btn"
                                  disabled={
                                    Boolean(snapshot.meeting?.active) || Boolean(resumingMeetingId)
                                  }
                                  title={
                                    snapshot.meeting?.active
                                      ? 'End active meeting first to resume another'
                                      : 'Gather participants back to Meeting Room & resume chat'
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleResumeMeeting(m.id);
                                  }}
                                >
                                  <RotateCcw size={11} className={isResumingThis ? 'spin' : ''} />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </>
            )}
          </div>
          )}

          {(stats.resting > 0 || (snapshot.dismissedCount ?? 0) > 0) && (
            <div className="roster-rest-bar">
              {stats.resting > 0 && (
                <button
                  type="button"
                  className="roster-rest-btn is-bye"
                  title="Say bye to all idle resting agents so they walk out of the office"
                  onClick={() => void handleClearRestLounge()}
                >
                  Say Bye All Rest ({stats.resting})
                </button>
              )}
              {(snapshot.dismissedCount ?? 0) > 0 && (
                <button
                  type="button"
                  className="roster-rest-btn"
                  title="Bring back previously dismissed external resting sessions"
                  onClick={() => void handleRestoreDismissed()}
                >
                  <RotateCcw size={10} />
                  Restore ({snapshot.dismissedCount})
                </button>
              )}
            </div>
          )}

          <div className="roster-footer">
            <span>Claude {snapshot.health.claude.count}</span>
            <span>·</span>
            <span>Codex {snapshot.health.codex.count}</span>
            <span>·</span>
            <span>Gemini {snapshot.health.gemini.count}</span>
            <span>·</span>
            <span>Chats {allMeetingChats.length}</span>
          </div>
        </aside>
      )}

      {/* Subtle Focus Mode Backdrop when Conversation Drawer is Expanded */}
      {selectedAgent && !customizerOpen && chatExpanded && (
        <div
          className="agent-chat-backdrop"
          aria-hidden="true"
          onClick={() => setChatExpanded(false)}
        />
      )}

      {/* Right Focused Agent Conversation Drawer (Claude Code / Codex Chat View) */}
      {selectedAgent && !customizerOpen && (
        <AgentInspector
          agent={selectedAgent}
          allAgents={snapshot.agents}
          directorName={directorName}
          recentWorkspaces={recentWorkspaces}
          pendingApprovals={(snapshot.pendingApprovals || []).filter(
            (p) => p.seniorAgentId === selectedAgent.id
          )}
          meeting={snapshot.meeting}
          expanded={chatExpanded}
          onToggleExpand={() => setChatExpanded((v) => !v)}
          onSelectAgent={(id) => handleSelectAgent(id)}
          onFocusAgent={() => focusAgentById(selectedAgent.id)}
          onSpawnJuniorUnder={(parent) => {
            setSpawnParentAgent(parent);
            setSpawnOpen(true);
          }}
          onNewAgent={() => {
            setChatExpanded(false);
            setSelectedAgentId(null);
          }}
          onClose={() => {
            setChatExpanded(false);
            setSelectedAgentId(null);
          }}
          onSaidBye={() => moveCameraToPreset('overview')}
          onToggleMeeting={handleToggleAgentMeeting}
          onNotify={notify}
        />
      )}

      {/* Right Live Room & Lighting Customizer Drawer (eagerly bundled — zero lazy-load delay) */}
      {customizerOpen && (
        <RoomCustomizer
          open={customizerOpen}
          theme={roomTheme}
          onChange={handleRoomThemeChange}
          onClose={() => setCustomizerOpen(false)}
        />
      )}

      {/* Offline / Pairing Banner when hosted online without local bridge connected */}
      {!connected && (hostedOnline || connectionState === 'auth_required') && !bridgeModalOpen && (
        <div className="bridge-floating-banner">
          <Link2 size={14} />
          <span>
            {connectionState === 'auth_required'
              ? 'Local bridge requires your pairing token.'
              : 'Hosted UI ready — connect your local bridge to see your Claude, Codex & Gemini rooms.'}
          </span>
          <button
            type="button"
            className="btn btn-primary btn-xs"
            onClick={() => setBridgeModalOpen(true)}
          >
            Connect Machine
          </button>
        </div>
      )}

      {/* Active Meeting / Scheduled Execution Floating Banner */}
      {snapshot.meeting?.active && !meetingModalOpen && (
        <div className="meeting-dock">
          <span className="dot" style={{ background: 'var(--accent)' }} />
          <span className="dock-topic">{snapshot.meeting.topic}</span>
          <span className="dock-count">
            {snapshot.meeting.execution?.running
              ? (() => {
                  const ex = snapshot.meeting.execution!;
                  const cur = ex.steps[ex.currentStepIndex];
                  return cur
                    ? `Step ${cur.order}/${ex.steps.length} · ${cur.agentName} (${cur.role})`
                    : `Executing (${ex.steps.length} steps)`;
                })()
              : `${snapshot.meeting.participantIds.length} seated`}
          </span>
          <button
            type="button"
            className="btn btn-primary btn-xs"
            onClick={() => setMeetingModalOpen(true)}
          >
            {snapshot.meeting.execution?.running ? 'View Trace' : 'Open Chat'}
          </button>
        </div>
      )}

      {/* V2 Bottom-Center Command Dock: Role-First launcher (tucks away while chatting in focused drawer) */}
      {!selectedAgent && (
        <CommandDock
          roleProfiles={roleProfiles}
          cliStatus={providerCatalog?.cliStatus}
          hasRightDrawer={customizerOpen}
          defaultCwd={defaultCwd}
          recentWorkspaces={recentWorkspaces}
          onOpenRoleSetup={() => setRoleSetupOpen(true)}
          onAgentSpawned={handleAgentSpawned}
          onNotify={notify}
        />
      )}

      {/* Compact Horizontal Bottom-Right Camera View Bar */}
      {!selectedAgent && (
        <nav
          className={`camera-dock-horizontal ${customizerOpen ? 'is-shifted-customizer' : ''}`}
          aria-label="Room View Controls"
        >
          <div className="cam-h-presets">
            {(
              [
                ['overview', 'Overview'],
                ['command', 'Command'],
                ['meeting', 'Meeting'],
                ['desks', 'Middle'],
                ['juniors', 'Juniors'],
                ['rest', 'Rest'],
              ] as Array<[CameraPreset, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`cam-h-btn ${activePreset === key ? 'is-active' : ''}`}
                onClick={() => moveCameraToPreset(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <span className="cam-h-divider" />

          <div className="cam-h-controls">
            <button
              type="button"
              className="cam-icon-btn"
              aria-label="Spin left 10%"
              title="Rotate left (-10%)"
              onClick={() => stepSpin(-10)}
            >
              <RotateCcw size={13} />
            </button>
            <button
              type="button"
              className="spin-readout hud-mono-stats"
              title="Reset rotation to 0%"
              onClick={() => setSpinPercent(0)}
            >
              {spinPercent > 0 ? `+${spinPercent}%` : `${spinPercent}%`}
            </button>
            <button
              type="button"
              className="cam-icon-btn"
              aria-label="Spin right 10%"
              title="Rotate right (+10%)"
              onClick={() => stepSpin(10)}
            >
              <RotateCw size={13} />
            </button>

            <span className="cam-h-divider" />

            <button
              type="button"
              className="cam-icon-btn"
              aria-label="Zoom out"
              title="Zoom out"
              onClick={() => stepZoom(5)}
            >
              <ZoomOut size={13} />
            </button>
            <button
              type="button"
              className="cam-icon-btn"
              aria-label="Zoom in"
              title="Zoom in"
              onClick={() => stepZoom(-5)}
            >
              <ZoomIn size={13} />
            </button>
          </div>
        </nav>
      )}

      {/* Lazy-Loaded Modals */}
      <Suspense fallback={null}>
        {bridgeModalOpen && (
          <BridgeModal
            open={bridgeModalOpen}
            connectionState={connectionState}
            bridgeCwd={bridgeCwd}
            onClose={() => setBridgeModalOpen(false)}
            onConnected={() => setBridgeVersion((v) => v + 1)}
            onNotify={notify}
          />
        )}

        {(meetingModalOpen || Boolean(snapshot.meeting?.active)) && (
          <MeetingModal
            open={meetingModalOpen}
            agents={snapshot.agents}
            meeting={snapshot.meeting}
            roleProfiles={roleProfiles}
            cliStatus={providerCatalog?.cliStatus}
            defaultCwd={defaultCwd}
            recentWorkspaces={recentWorkspaces}
            onOpenRoleSetup={() => setRoleSetupOpen(true)}
            onClose={() => setMeetingModalOpen(false)}
            onFocusMeetingRoom={() => moveCameraToPreset('meeting')}
            onFocusDesks={() => moveCameraToPreset('desks')}
            onNotify={notify}
          />
        )}

        {recordsOpen && (
          <MeetingRecordsModal
            open={recordsOpen}
            records={snapshot.meetingHistory}
            initialRecordId={selectedRecordId}
            hasActiveMeeting={Boolean(snapshot.meeting?.active)}
            resumingMeetingId={resumingMeetingId}
            onResumeMeeting={(id) => void handleResumeMeeting(id)}
            onOpenTasks={() => {
              setRecordsOpen(false);
              setSelectedRecordId(null);
              setTaskBoardOpen(true);
            }}
            onNotify={notify}
            onClose={() => {
              setRecordsOpen(false);
              setSelectedRecordId(null);
            }}
          />
        )}

        {taskBoardOpen && (
          <TaskBoardModal
            open={taskBoardOpen}
            tasks={snapshot.tasks}
            agents={snapshot.agents}
            roleProfiles={roleProfiles}
            cliStatus={providerCatalog?.cliStatus}
            defaultCwd={defaultCwd}
            recentWorkspaces={recentWorkspaces}
            onFocusAgent={(agentId) => {
              setTaskBoardOpen(false);
              handleSelectAgent(agentId);
            }}
            onClose={closeTaskBoard}
            onNotify={notify}
          />
        )}

        {spawnOpen && (
          <SpawnAgentModal
            open={spawnOpen}
            defaultCwd={defaultCwd}
            recentWorkspaces={recentWorkspaces}
            parentAgent={spawnParentAgent}
            onClose={() => {
              setSpawnOpen(false);
              setSpawnParentAgent(null);
            }}
            onAgentSpawned={handleAgentSpawned}
            onNotify={notify}
          />
        )}

        {recallOpen && (
          <HistoricalRecallDrawer
            open={recallOpen}
            initialSeniorSlot={recallSlot}
            agents={snapshot.agents}
            onClose={() => setRecallOpen(false)}
            onRecalled={handleAgentSpawned}
            onNotify={notify}
          />
        )}

        {approvalOpen && (
          <ApprovalQueueModal
            open={approvalOpen}
            pendingApprovals={snapshot.pendingApprovals || []}
            safetyPolicy={snapshot.safetyPolicy}
            onClose={() => setApprovalOpen(false)}
            onApprovedAgent={handleAgentSpawned}
            onNotify={notify}
          />
        )}

        {roleSetupOpen && (
          <RoleProfilesModal
            open={roleSetupOpen}
            profiles={roleProfiles}
            catalog={providerCatalog}
            loadingCatalog={loadingCatalog}
            onRefreshCatalog={handleRefreshProviderCatalog}
            onChange={handleRoleProfilesChange}
            onClose={() => setRoleSetupOpen(false)}
            onNotify={notify}
          />
        )}
      </Suspense>

      {/* Toasts */}
      <div className="toast-stack" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.level}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
};
