import React, { useEffect, useRef, useState } from 'react';
import {
  Users,
  Send,
  Play,
  LogOut,
  RefreshCw,
  CheckSquare,
  Eye,
  MessageSquareMore,
  Square,
  Radio,
  Plus,
  X,
  FileCheck2,
  ArrowLeft,
  Volume2,
  VolumeX,
  Check,
  ListOrdered,
  ArrowUp,
  ArrowDown,
  Loader2,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  MeetingMode,
  MeetingPlannedAction,
  MeetingRoleSpec,
  MeetingSession,
  ProviderCliStatus,
  ReasoningEffort,
  UploadedImageAttachment,
} from '../../shared/types';
import type { RoleProfile } from '../config/roleProfiles';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import { roomApi } from '../api/roomClient';
import { AutoModeToggle, EditAccessToggle } from './EditAccessToggle';
import { ModalDialog } from './ModalDialog';
import { ChatMessageBody } from './ChatMessageBody';
import {
  composeMessageWithAttachments,
  extractImageFilesFromClipboard,
  extractImageFilesFromDrop,
  ImageAttachButton,
  ImageAttachPreviewStrip,
  uploadImageFileList,
} from './ImageAttachStrip';

function stripRoundPrefix(text: string): string {
  return text.replace(/^\s*\[Round(?:table)?\s*#\d+(?:\s+Dry-Run)?\]\s*/i, '');
}

function suggestRoleRank(role: string): number {
  const r = role.toLowerCase();
  if (r.includes('architect') || r.includes('lead') || r.includes('db') || r.includes('schema')) return 1;
  if (
    r === 'dev' ||
    r.includes('developer') ||
    r.includes('backend') ||
    r.includes('frontend') ||
    r.includes('fullstack')
  ) {
    return 2;
  }
  if (r.includes('tester') || r.includes('test')) return 3;
  if (r.includes('qa') || r.includes('quality') || r.includes('review')) return 4;
  if (r.includes('devops') || r.includes('infra') || r.includes('sre')) return 5;
  if (r.includes('security') || r.includes('cyber') || r.includes('sec')) return 6;
  return 3;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

interface MeetingModalProps {
  open: boolean;
  agents: AgentSession[];
  meeting: MeetingSession | null;
  roleProfiles?: RoleProfile[];
  cliStatus?: Record<AgentProvider, ProviderCliStatus>;
  defaultCwd: string;
  recentWorkspaces: string[];
  onOpenRoleSetup?: () => void;
  onClose: () => void;
  onFocusMeetingRoom: () => void;
  onFocusDesks?: () => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

interface RolePresetItem {
  id: string;
  role: string;
  provider: AgentProvider;
  model?: string;
  effort?: ReasoningEffort;
  persona?: string;
  selected: boolean;
  custom?: boolean;
}

const DEFAULT_ROLE_PRESETS: RolePresetItem[] = [
  { id: 'role-dev', role: 'Dev', provider: 'claude', selected: true },
  { id: 'role-qa', role: 'QA', provider: 'claude', selected: true },
  { id: 'role-tester', role: 'Tester', provider: 'codex', selected: true },
  { id: 'role-devops', role: 'DevOps', provider: 'gemini', selected: false },
  { id: 'role-cybersec', role: 'Cyber Security', provider: 'codex', selected: false },
];

function buildRolePresetsFromProfiles(
  profiles?: RoleProfile[],
  prev?: RolePresetItem[],
  cliStatus?: Record<AgentProvider, ProviderCliStatus>
): RolePresetItem[] {
  if (!profiles || profiles.length === 0) return prev ?? DEFAULT_ROLE_PRESETS;
  const prevById = new Map((prev || []).map((p) => [p.id, p]));
  const customOnly = (prev || []).filter((p) => p.custom);
  const synced: RolePresetItem[] = profiles.map((p, idx) => {
    const existing = prevById.get(p.id);
    const providerAvailable = cliStatus ? cliStatus[p.provider]?.installed !== false : true;
    const defaultSelected = idx < 3 && providerAvailable;
    return {
      id: p.id,
      role: p.role,
      provider: p.provider,
      model: p.model || undefined,
      effort: p.effort,
      persona: p.intro,
      selected: existing ? existing.selected && providerAvailable : defaultSelected,
      custom: false,
    };
  });
  return [...synced, ...customOnly];
}

const MODE_OPTIONS: Array<{ id: MeetingMode; label: string }> = [
  { id: 'planning', label: 'Solution & Planning' },
  { id: 'review', label: 'Architecture Review' },
  { id: 'scrum', label: 'Scrum Sync' },
];

export const MeetingModal: React.FC<MeetingModalProps> = ({
  open,
  agents,
  meeting,
  roleProfiles,
  cliStatus,
  defaultCwd,
  recentWorkspaces,
  onOpenRoleSetup,
  onClose,
  onFocusMeetingRoom,
  onFocusDesks,
  onNotify,
}) => {
  const [mode, setMode] = useState<MeetingMode>('planning');
  const [topic, setTopic] = useState('');
  const [agenda, setAgenda] = useState('');
  const [cwd, setCwd] = useState(defaultCwd);
  const [roleItems, setRoleItems] = useState<RolePresetItem[]>(() =>
    buildRolePresetsFromProfiles(roleProfiles, undefined, cliStatus)
  );
  const [customRoleInput, setCustomRoleInput] = useState('');
  const [customRoleProvider, setCustomRoleProvider] = useState<AgentProvider>('claude');
  const [startDryRun, setStartDryRun] = useState(false);
  const [topicError, setTopicError] = useState(false);
  const topicInputRef = useRef<HTMLInputElement>(null);

  // Live meeting chat state
  const [deliveryMode, setDeliveryMode] = useState<'roundtable' | 'broadcast'>('roundtable');
  const [directive, setDirective] = useState('');
  const [dryRun, setDryRun] = useState(false);
  const [expectReply, setExpectReply] = useState(true);
  const [createTasks, setCreateTasks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attachments, setAttachments] = useState<UploadedImageAttachment[]>([]);
  const [uploadingImages, setUploadingImages] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // Explicit GM wrap-up & conclusion note step
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [conclusionDraft, setConclusionDraft] = useState('');
  const [plannedActions, setPlannedActions] = useState<MeetingPlannedAction[]>([]);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [ending, setEnding] = useState(false);
  // Sequential scheduled execution panel
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleOrder, setScheduleOrder] = useState<string[]>([]);
  const [scheduleExcluded, setScheduleExcluded] = useState<Set<string>>(() => new Set());
  const [scheduleAllowEdits, setScheduleAllowEdits] = useState(true);
  const [scheduleNote, setScheduleNote] = useState('');
  const [stepPrompts, setStepPrompts] = useState<Record<string, string>>({});
  const [startingSchedule, setStartingSchedule] = useState(false);
  const [retryingStepId, setRetryingStepId] = useState<string | null>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!meeting?.active) {
      setConfirmingEnd(false);
      setConclusionDraft('');
      setScheduleOpen(false);
      setScheduleOrder([]);
      setScheduleExcluded(new Set());
      setScheduleNote('');
      setStepPrompts({});
      setAttachments([]);
      setDragOver(false);
    }
  }, [meeting?.active]);

  useEffect(() => {
    if (!meeting?.active) return;
    const muted = new Set(meeting.mutedIds || []);
    const eligible = meeting.participantIds.filter((id) => !muted.has(id));
    setScheduleOrder((prev) => {
      const kept = prev.filter((id) => eligible.includes(id));
      const added = eligible
        .filter((id) => !kept.includes(id))
        .sort((aId, bId) => {
          const aRole = meeting.roleAssignments?.[aId] || agents.find((x) => x.id === aId)?.role || '';
          const bRole = meeting.roleAssignments?.[bId] || agents.find((x) => x.id === bId)?.role || '';
          return suggestRoleRank(aRole) - suggestRoleRank(bRole);
        });
      return [...kept, ...added];
    });
  }, [meeting?.active, meeting?.participantIds, meeting?.mutedIds, meeting?.roleAssignments, agents]);

  useEffect(() => {
    setRoleItems((prev) => buildRolePresetsFromProfiles(roleProfiles, prev, cliStatus));
  }, [roleProfiles, cliStatus]);

  useEffect(() => {
    if (open && !cwd) {
      setCwd(defaultCwd);
    }
  }, [open, defaultCwd, cwd]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [meeting?.messages.length]);

  const selectedRoles = roleItems.filter((r) => r.selected);

  const toggleRole = (id: string) => {
    setRoleItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, selected: !item.selected } : item))
    );
  };

  const changeRoleProvider = (id: string, provider: AgentProvider) => {
    setRoleItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              provider,
              // Clear model override if switching away from configured profile's provider
              model: item.provider === provider ? item.model : undefined,
            }
          : item
      )
    );
  };

  const removeCustomRole = (id: string) => {
    setRoleItems((prev) => prev.filter((item) => item.id !== id));
  };

  const addCustomRole = () => {
    const clean = customRoleInput.trim();
    if (!clean) return;
    setRoleItems((prev) => [
      ...prev,
      {
        id: `custom-${Date.now()}`,
        role: clean,
        provider: customRoleProvider,
        selected: true,
        custom: true,
      },
    ]);
    setCustomRoleInput('');
  };

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedRoles.length === 0) {
      onNotify('warn', 'Pick at least one specialist role for the meeting.');
      return;
    }
    if (!topic.trim()) {
      setTopicError(true);
      topicInputRef.current?.focus();
      onNotify('warn', 'Enter a Task / Discussion Topic first to start the meeting.');
      return;
    }
    if (!startDryRun && cliStatus) {
      const missing = selectedRoles.filter((r) => cliStatus[r.provider]?.installed === false);
      if (missing.length > 0) {
        onNotify(
          'error',
          `Cannot start live meeting: ${missing
            .map((r) => `${r.role} (${PROVIDER_COLORS[r.provider].label} CLI not installed)`)
            .join(', ')}. Switch engine or configure Roles.`
        );
        return;
      }
    }
    setTopicError(false);
    setBusy(true);
    try {
      const roles: MeetingRoleSpec[] = selectedRoles.map((r) => ({
        role: r.role,
        provider: r.provider,
        model: r.model,
        effort: r.effort,
        persona: r.persona,
      }));
      await roomApi.startMeeting({
        mode,
        topic: topic.trim(),
        agenda: agenda.trim(),
        cwd: cwd.trim() || defaultCwd,
        roles,
        autoStartRound: true,
        dryRun: startDryRun,
      });
      setDryRun(startDryRun);
      onFocusMeetingRoom();
      onNotify(
        'success',
        `Started fresh meeting with ${roles.length} role specialist${roles.length === 1 ? '' : 's'} — desk sessions untouched!`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to start meeting');
    } finally {
      setBusy(false);
    }
  };

  const composerRef = useRef<HTMLTextAreaElement>(null);

  const insertMention = (name: string) => {
    setDirective((prev) => {
      const token = `@${name} `;
      if (prev.includes(`@${name}`)) return prev;
      return prev ? `${prev.trimEnd()} ${token}` : token;
    });
    composerRef.current?.focus();
  };

  const handleToggleMute = async (agentId: string) => {
    try {
      await roomApi.toggleMute(agentId);
    } catch {
      onNotify('error', 'Could not update mute state');
    }
  };

  const handleAttachFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadingImages(true);
    try {
      const added = await uploadImageFileList(files, (msg) => onNotify('warn', msg));
      if (added.length > 0) {
        setAttachments((prev) => [...prev, ...added]);
      }
    } finally {
      setUploadingImages(false);
    }
  };

  const handleSendMeeting = async (e: React.FormEvent, roundsOverride?: number) => {
    e.preventDefault();
    if (busy || uploadingImages || !meeting?.active) return;

    const fullDirective = composeMessageWithAttachments(directive, attachments);

    if (deliveryMode === 'roundtable') {
      setBusy(true);
      try {
        const res = await roomApi.startRoundtable({
          message: fullDirective || undefined,
          targetIds: meeting.participantIds,
          rounds: roundsOverride ?? 1,
          dryRun,
          createTasks,
        });
        onNotify(res.ok ? 'success' : 'warn', res.detail);
        setDirective('');
        setAttachments([]);
      } catch (err) {
        onNotify('error', err instanceof Error ? err.message : 'Roundtable failed');
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!fullDirective) return;
    setBusy(true);
    try {
      const res = await roomApi.broadcastMeeting({
        message: fullDirective,
        targetIds: meeting.participantIds,
        dryRun,
        expectReply,
        createTasks,
      });
      const okCount = res.dispatches.filter((d) => d.ok).length;
      onNotify(
        okCount === res.dispatches.length ? 'success' : 'warn',
        `${dryRun ? 'Previewed' : 'Sent'} to ${okCount}/${res.dispatches.length} specialists`
      );
      setDirective('');
      setAttachments([]);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Broadcast failed');
    } finally {
      setBusy(false);
    }
  };

  const handleStopRound = async () => {
    await roomApi.stopRoundtable();
    onNotify('info', 'Roundtable paused.');
  };

  const moveScheduleItem = (index: number, delta: -1 | 1) => {
    setScheduleOrder((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const toggleScheduleExclude = (agentId: string) => {
    setScheduleExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  };

  const handleStartScheduledExecution = async () => {
    const activeOrder = scheduleOrder.filter((id) => !scheduleExcluded.has(id));
    if (activeOrder.length === 0) {
      onNotify('warn', 'Select at least one agent in the execution schedule.');
      return;
    }
    setStartingSchedule(true);
    try {
      const res = await roomApi.startMeetingExecution({
        agentOrder: activeOrder,
        note: scheduleNote.trim() || undefined,
        allowEdits: scheduleAllowEdits,
        dryRun,
      });
      onNotify(res.ok ? 'success' : 'warn', res.detail);
      setScheduleOpen(false);
      setScheduleNote('');
      if (res.ok && !dryRun) {
        onFocusDesks?.();
        onClose();
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start scheduled execution');
    } finally {
      setStartingSchedule(false);
    }
  };

  const handleStopExecution = async () => {
    await roomApi.stopMeetingExecution();
    onNotify('info', 'Scheduled execution stopped.');
  };

  const handleRetryStep = async (agentId: string) => {
    setRetryingStepId(agentId);
    try {
      const res = await roomApi.retryExecutionStep(agentId, {
        customPrompt: stepPrompts[agentId]?.trim() || undefined,
        allowEdits: scheduleAllowEdits,
        dryRun,
      });
      onNotify(res.ok ? 'success' : 'warn', res.detail);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to retry step');
    } finally {
      setRetryingStepId(null);
    }
  };

  const handleSkipStep = async (agentId: string) => {
    try {
      const res = await roomApi.skipExecutionStep(agentId);
      onNotify('info', res.detail);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to skip step');
    }
  };

  const handleOpenEndFlow = async () => {
    setConfirmingEnd(true);
    setScheduleOpen(false);
    setLoadingDraft(true);
    try {
      const res = await roomApi.getConclusionDraft();
      setConclusionDraft(res.draft || '');
      const actions = res.plannedActions || [];
      setPlannedActions(actions);
      if (actions.length > 0) {
        setScheduleOrder(actions.map((a) => a.agentId));
      }
    } catch {
      setConclusionDraft(`Topic: ${meeting?.topic || 'Meeting'}\n\nConclusion:\n- `);
      setPlannedActions([]);
    } finally {
      setLoadingDraft(false);
    }
  };

  const handleApproveAndRunFromReview = async () => {
    const activeOrder = scheduleOrder.filter((id) => !scheduleExcluded.has(id));
    if (activeOrder.length === 0) {
      onNotify('warn', 'Select at least one agent to approve for execution.');
      return;
    }
    setStartingSchedule(true);
    try {
      const res = await roomApi.startMeetingExecution({
        agentOrder: activeOrder,
        stepPrompts,
        note: conclusionDraft.trim() || undefined,
        allowEdits: scheduleAllowEdits,
        dryRun,
      });
      onNotify(res.ok ? 'success' : 'warn', res.detail);
      setConfirmingEnd(false);
      if (res.ok && !dryRun) {
        onFocusDesks?.();
        onClose();
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start scheduled execution');
    } finally {
      setStartingSchedule(false);
    }
  };

  const handleConfirmEnd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (ending) return;
    setEnding(true);
    try {
      const res = await roomApi.endMeeting(conclusionDraft.trim() || undefined);
      const savedFile = res.meeting?.noteFilePath?.split('/').pop();
      onNotify(
        'success',
        savedFile
          ? `Meeting marked ended & note saved (${savedFile})`
          : 'Meeting marked ended & conclusion saved to Notes.'
      );
      setConfirmingEnd(false);
      setConclusionDraft('');
      onClose();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to end meeting');
    } finally {
      setEnding(false);
    }
  };

  // Show only seated specialists in the live meeting sidebar
  const seatedAgents = meeting?.active
    ? meeting.participantIds
        .map((id) => agents.find((a) => a.id === id))
        .filter((a): a is AgentSession => Boolean(a))
    : [];

  // Per-session permission switches apply to every managed specialist at the table
  const managedSeated = seatedAgents.filter((a) => a.isManaged);
  const setSeatedPermission = (kind: 'edits' | 'auto', next: boolean) => {
    const call = kind === 'edits' ? roomApi.setAgentAllowEdits : roomApi.setAgentAutoMode;
    void Promise.all(managedSeated.map((a) => call(a.id, next))).catch(() =>
      onNotify('error', `Could not change ${kind === 'edits' ? 'edit permission' : 'auto mode'}`)
    );
  };

  const shortMeetingDir = meeting?.cwd
    ? meeting.cwd.replace(/^\/Users\/[^/]+/, '~')
    : undefined;

  return (
    <ModalDialog
      open={open}
      wide
      title={meeting?.active ? `Meeting Chat: ${meeting.topic}` : 'Start a Role-Based Team Meeting'}
      subtitle={
        meeting?.active
          ? `${shortMeetingDir ? `Dir: ${shortMeetingDir} • ` : ''}GM (You) + ${
              seatedAgents.length
            } dedicated specialist${seatedAgents.length === 1 ? '' : 's'} (desk sessions untouched)`
          : 'Choose specialist roles, pick the project directory, and give them a task — fresh isolated sessions join you in the Meeting Room'
      }
      onClose={onClose}
    >
      {!meeting?.active ? (
        <form onSubmit={handleStart} className="meeting-setup-form">
          {/* 1. Role Squad Picker */}
          <div className="role-picker-block">
            <div className="picker-header">
              <span>1. Choose Roles for This Meeting ({selectedRoles.length} selected)</span>
              <div className="picker-header-right">
                <span className="muted-inline">Synced with Role Profiles · Desk agents untouched</span>
                {onOpenRoleSetup && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={onOpenRoleSetup}
                  >
                    <SlidersHorizontal size={11} />
                    Configure Roles
                  </button>
                )}
              </div>
            </div>

            <div className="role-grid">
              {roleItems.map((item) => {
                const palette = PROVIDER_COLORS[item.provider];
                const cliMissing = cliStatus?.[item.provider]?.installed === false;
                return (
                  <div
                    key={item.id}
                    className={`role-tile ${item.selected ? 'is-selected' : ''} ${
                      cliMissing ? 'is-cli-missing' : ''
                    }`}
                    style={item.selected ? { borderColor: palette.primary } : undefined}
                  >
                    <div className="role-tile-main">
                      <label className="role-tile-check">
                        <input
                          type="checkbox"
                          checked={item.selected}
                          disabled={cliMissing && !startDryRun}
                          onChange={() => toggleRole(item.id)}
                        />
                        <strong>{item.role}</strong>
                      </label>
                      {(item.model || item.effort || cliMissing) && (
                        <div className="role-tile-meta">
                          {cliMissing ? (
                            <span className="role-tile-warn">CLI not installed</span>
                          ) : (
                            <>
                              {item.model && <span className="mono">{item.model}</span>}
                              {item.effort && (
                                <span className="role-tile-effort">{item.effort}</span>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="role-tile-controls">
                      <select
                        className="role-provider-select"
                        aria-label={`Engine for ${item.role}`}
                        value={item.provider}
                        onChange={(e) =>
                          changeRoleProvider(item.id, e.target.value as AgentProvider)
                        }
                      >
                        <option value="claude" disabled={cliStatus?.claude?.installed === false}>
                          Claude{cliStatus?.claude?.installed === false ? ' (not installed)' : ''}
                        </option>
                        <option value="codex" disabled={cliStatus?.codex?.installed === false}>
                          Codex{cliStatus?.codex?.installed === false ? ' (not installed)' : ''}
                        </option>
                        <option value="gemini" disabled={cliStatus?.gemini?.installed === false}>
                          Gemini{cliStatus?.gemini?.installed === false ? ' (not installed)' : ''}
                        </option>
                      </select>
                      {item.custom && (
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title="Remove custom role"
                          onClick={() => removeCustomRole(item.id)}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Add Custom Role Row */}
            <div className="custom-role-bar">
              <input
                type="text"
                value={customRoleInput}
                onChange={(e) => setCustomRoleInput(e.target.value)}
                placeholder="Add custom role (e.g. Mobile Lead, Product Manager)..."
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addCustomRole();
                  }
                }}
              />
              <select
                value={customRoleProvider}
                onChange={(e) => setCustomRoleProvider(e.target.value as AgentProvider)}
              >
                <option value="claude" disabled={cliStatus?.claude?.installed === false}>
                  Claude{cliStatus?.claude?.installed === false ? ' (not installed)' : ''}
                </option>
                <option value="codex" disabled={cliStatus?.codex?.installed === false}>
                  Codex{cliStatus?.codex?.installed === false ? ' (not installed)' : ''}
                </option>
                <option value="gemini" disabled={cliStatus?.gemini?.installed === false}>
                  Gemini{cliStatus?.gemini?.installed === false ? ' (not installed)' : ''}
                </option>
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={addCustomRole}
                disabled={!customRoleInput.trim()}
              >
                <Plus size={13} /> Add Role
              </button>
            </div>
          </div>

          {/* 2. Task / Topic */}
          <div className="two-col">
            <label className="field">
              <span>2. Task / Discussion Topic {topicError && <em className="field-err">Required</em>}</span>
              <input
                ref={topicInputRef}
                type="text"
                className={topicError ? 'input-error' : undefined}
                value={topic}
                onChange={(e) => {
                  setTopic(e.target.value);
                  if (topicError && e.target.value.trim()) setTopicError(false);
                }}
                placeholder="e.g. Design multi-tenant RBAC schema & API migration"
                autoFocus
              />
            </label>
            <label className="field">
              <span>Meeting Style</span>
              <div className="mode-pills">
                {MODE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`mode-pill ${mode === opt.id ? 'is-active' : ''}`}
                    onClick={() => setMode(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </label>
          </div>

          <label className="field">
            <span>Task Details / Requirements (optional)</span>
            <textarea
              rows={2}
              value={agenda}
              onChange={(e) => setAgenda(e.target.value)}
              placeholder="Constraints, files to reference, performance goals, or questions for the specialists..."
            />
          </label>

          {/* 3. Project Folder */}
          <div className="field">
            <span>3. Project Workspace Folder (read-only context for specialists)</span>
            <input
              type="text"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="/path/to/repo"
            />
            {recentWorkspaces.length > 0 && (
              <div className="quick-prompts">
                {recentWorkspaces.slice(0, 5).map((dir) => {
                  const label = dir.split('/').filter(Boolean).pop() || dir;
                  return (
                    <button
                      key={dir}
                      type="button"
                      className="chip"
                      title={dir}
                      onClick={() => setCwd(dir)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="modal-footer modal-footer-split">
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={startDryRun}
                onChange={(e) => setStartDryRun(e.target.checked)}
              />
              <span>Dry-run preview (don’t invoke live models yet)</span>
            </label>
            <div className="footer-btn-group">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || selectedRoles.length === 0}
              >
                <Play size={14} />
                {busy
                  ? 'Starting…'
                  : startDryRun
                    ? `Preview Meeting (${selectedRoles.length} roles)`
                    : `Start Live Meeting (${selectedRoles.length} roles)`}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="live-meeting-layout">
          {/* Seated Squad Sidebar */}
          <div className="meeting-sidebar">
            <div className="meeting-sidebar-head">
              <strong>
                <Users size={14} /> Table ({seatedAgents.length + 1})
              </strong>
              {!confirmingEnd && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  title="Review conclusion note and each agent's planned actions before ending or approving execution"
                  onClick={handleOpenEndFlow}
                >
                  <FileCheck2 size={12} /> Review &amp; End
                </button>
              )}
            </div>
            <div className="meeting-roster scroller">
              <div className="seated-item is-seated is-gm-row">
                <span className="dot" style={{ background: '#eab308', marginTop: 4 }} />
                <div className="seated-info">
                  <span className="seated-name">GM (You)</span>
                  <span className="seated-sub" style={{ color: '#eab308' }}>
                    Meeting Host · Lead
                  </span>
                </div>
              </div>
              {seatedAgents.map((a) => {
                const speaking = meeting.activeSpeakerId === a.id;
                const muted = Boolean(meeting.mutedIds?.includes(a.id));
                const palette = PROVIDER_COLORS[a.provider];
                const roleLabel = meeting.roleAssignments?.[a.id] || a.role;
                return (
                  <div
                    key={a.id}
                    className={`seated-item is-seated ${speaking ? 'is-speaking' : ''} ${
                      muted ? 'is-muted' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="seated-click-area"
                      title={`Click to @mention ${a.name}`}
                      onClick={() => insertMention(a.name)}
                    >
                      <span
                        className="chat-avatar-sm"
                        style={{ background: palette.primary, color: '#111112', borderColor: 'transparent' }}
                      >
                        {initialsFor(a.name)}
                      </span>
                      <div className="seated-info">
                        <span className="seated-name">
                          {a.name}
                          {speaking && <em className="speaking-tag"> typing…</em>}
                        </span>
                        <span className="seated-sub" style={{ color: palette.primary }}>
                          {roleLabel} · {palette.label}
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm mute-btn"
                      title={muted ? `Unmute ${a.name}` : `Mute ${a.name} (listen only)`}
                      aria-label={muted ? `Unmute ${a.name}` : `Mute ${a.name}`}
                      onClick={() => handleToggleMute(a.id)}
                    >
                      {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Live Shared Chat Thread OR Explicit End & Conclusion Record Panel */}
          <div className="meeting-main">
            {confirmingEnd ? (
              <form onSubmit={handleConfirmEnd} className="conclusion-panel">
                <div className="conclusion-head">
                  <div>
                    <strong>Review Meeting Note &amp; Planned Agent Actions</strong>
                    <p>
                      Agents will <strong>not</strong> run automatically when the meeting ends.
                      Inspect what each role plans to do, then clarify more, end without running, or
                      explicitly approve &amp; start the sequence.
                    </p>
                  </div>
                </div>

                <div className="review-scroll-area scroller">
                  {/* 1. Per-Agent Planned Post-Meeting Actions */}
                  {plannedActions.length > 0 && (
                    <div className="review-plan-box">
                      <div className="review-plan-head">
                        <span>Planned Execution Order (1 → {scheduleOrder.filter((id) => !scheduleExcluded.has(id)).length})</span>
                        <label
                          className="check-inline"
                          title="Allow approved agents to modify workspace files during execution"
                        >
                          <input
                            type="checkbox"
                            checked={scheduleAllowEdits}
                            onChange={(e) => setScheduleAllowEdits(e.target.checked)}
                          />
                          <span>Allow code edits when approved</span>
                        </label>
                      </div>
                      <div className="review-plan-list">
                        {scheduleOrder.map((aid, idx) => {
                          const plan = plannedActions.find((a) => a.agentId === aid);
                          if (!plan) return null;
                          const pal = PROVIDER_COLORS[plan.provider];
                          const excluded = scheduleExcluded.has(aid);
                          const stepNum = excluded
                            ? null
                            : scheduleOrder
                                .slice(0, idx + 1)
                                .filter((id) => !scheduleExcluded.has(id)).length;
                          return (
                            <div
                              key={aid}
                              className={`review-plan-card ${excluded ? 'is-excluded' : ''}`}
                            >
                              <div className="review-plan-card-top">
                                <input
                                  type="checkbox"
                                  checked={!excluded}
                                  onChange={() => toggleScheduleExclude(aid)}
                                  aria-label={`Include ${plan.agentName} in approved plan`}
                                />
                                <span className="exec-order-badge">{stepNum ?? '—'}</span>
                                <span className="dot" style={{ background: pal.primary }} />
                                <strong className="exec-row-name">{plan.agentName}</strong>
                                <span className="claw-role-tag">{plan.role}</span>
                                <span
                                  className="claw-engine-tag"
                                  style={{ background: pal.primary, color: '#111112' }}
                                >
                                  {pal.label}
                                </span>
                                <div className="exec-row-arrows">
                                  <button
                                    type="button"
                                    className="icon-btn-sm"
                                    disabled={idx === 0}
                                    title="Move earlier"
                                    onClick={() => moveScheduleItem(idx, -1)}
                                  >
                                    <ArrowUp size={11} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn-sm"
                                    disabled={idx === scheduleOrder.length - 1}
                                    title="Move later"
                                    onClick={() => moveScheduleItem(idx, 1)}
                                  >
                                    <ArrowDown size={11} />
                                  </button>
                                </div>
                              </div>
                              <p className={`review-plan-summary ${!plan.hasSpoken ? 'is-muted' : ''}`}>
                                {plan.summary}
                              </p>
                              {!excluded && (
                                <input
                                  type="text"
                                  className="review-step-prompt-input"
                                  value={stepPrompts[aid] ?? ''}
                                  onChange={(e) =>
                                    setStepPrompts((prev) => ({ ...prev, [aid]: e.target.value }))
                                  }
                                  placeholder={`Optional custom instruction for ${plan.agentName} (overrides or refines their step)…`}
                                  aria-label={`Custom step instruction for ${plan.agentName}`}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 2. Editable Conclusion Note */}
                  <label className="field">
                    <span>Meeting Conclusion Note (saved to Meeting History &amp; Notes)</span>
                    <textarea
                      rows={6}
                      value={
                        loadingDraft
                          ? 'Generating conclusion summary from discussion…'
                          : conclusionDraft
                      }
                      onChange={(e) => setConclusionDraft(e.target.value)}
                      disabled={loadingDraft || ending || startingSchedule}
                      placeholder="Summarize the agreed solution, decisions, and next steps..."
                    />
                  </label>
                </div>

                <div className="modal-footer modal-footer-split">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setConfirmingEnd(false)}
                    disabled={ending || startingSchedule}
                  >
                    <ArrowLeft size={14} /> Need More Clarification
                  </button>
                  <div className="footer-btn-group">
                    <button
                      type="submit"
                      className="btn btn-secondary"
                      disabled={loadingDraft || ending || startingSchedule}
                      title="Save note and end meeting cleanly without running any agents"
                    >
                      <LogOut size={13} />
                      {ending ? 'Saving…' : 'End & Save Note Only'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={
                        loadingDraft ||
                        ending ||
                        startingSchedule ||
                        Boolean(meeting.execution?.running) ||
                        scheduleOrder.filter((id) => !scheduleExcluded.has(id)).length === 0
                      }
                      title="Explicitly approve this plan and start agents sequentially (1 → N) while tracing updates in Meeting Chat"
                      onClick={() => void handleApproveAndRunFromReview()}
                    >
                      {startingSchedule ? (
                        <Loader2 size={13} className="spin" />
                      ) : (
                        <Play size={13} />
                      )}
                      Approve &amp; Run (
                      {scheduleOrder.filter((id) => !scheduleExcluded.has(id)).length})
                    </button>
                  </div>
                </div>
              </form>
            ) : (
              <>
                {meeting.execution && meeting.execution.steps.length > 0 && (
                  <div className="exec-strip" aria-label="Scheduled execution progress">
                    <div className="exec-strip-steps">
                      {meeting.execution.steps.map((step) => {
                        const canRecover =
                          !meeting.execution?.running &&
                          (step.status === 'failed' || step.status === 'skipped');
                        return (
                          <span
                            key={step.agentId}
                            className={`exec-step-pill is-${step.status}`}
                            title={
                              step.summary ||
                              `${step.order}. ${step.agentName} (${step.role}) — ${step.status}`
                            }
                          >
                            {step.status === 'running' ? (
                              <Loader2 size={11} className="spin" />
                            ) : step.status === 'done' ? (
                              <Check size={11} />
                            ) : (
                              <span className="exec-step-num">{step.order}</span>
                            )}
                            <strong>{step.agentName}</strong>
                            <span className="exec-step-role">{step.role}</span>
                            {canRecover && (
                              <span className="exec-step-actions">
                                <button
                                  type="button"
                                  className="exec-mini-action"
                                  title={`Retry Step ${step.order} (${step.agentName})`}
                                  disabled={retryingStepId === step.agentId}
                                  onClick={() => void handleRetryStep(step.agentId)}
                                >
                                  <RefreshCw
                                    size={10}
                                    className={retryingStepId === step.agentId ? 'spin' : undefined}
                                  />
                                  Retry
                                </button>
                                {step.status === 'failed' && (
                                  <button
                                    type="button"
                                    className="exec-mini-action"
                                    title={`Mark Step ${step.order} (${step.agentName}) skipped`}
                                    onClick={() => void handleSkipStep(step.agentId)}
                                  >
                                    Skip
                                  </button>
                                )}
                              </span>
                            )}
                          </span>
                        );
                      })}
                    </div>
                    {meeting.execution.running && (
                      <button
                        type="button"
                        className="btn btn-warn btn-xs"
                        onClick={handleStopExecution}
                      >
                        <Square size={11} /> Stop
                      </button>
                    )}
                  </div>
                )}

                {(meeting.roundtableRunning || (meeting.pendingReplies && meeting.pendingReplies.length > 0)) && !meeting.execution?.running && (
                  <div className="roundtable-banner">
                    <div className="roundtable-banner-left">
                      <Radio size={13} className="text-ok" />
                      <span>
                        {meeting.roundtableRunning
                          ? `Round #${meeting.roundCount || 1} live — ${
                              meeting.pendingReplies?.[0]?.agentName || 'specialist'
                            } is writing a reply…`
                          : `Watching replies from: ${meeting.pendingReplies
                              ?.map((p) => p.agentName)
                              .join(', ')}`}
                      </span>
                    </div>
                    {meeting.roundtableRunning && (
                      <button
                        type="button"
                        className="btn btn-warn btn-xs"
                        onClick={handleStopRound}
                      >
                        <Square size={11} /> Stop
                      </button>
                    )}
                  </div>
                )}

                <div className="claw-chat-feed scroller">
                  {meeting.messages.map((msg) => {
                    const isSystem = msg.senderId === 'system';
                    const isUser = msg.senderId === 'user';
                    const isPass = msg.kind === 'pass';
                    const palette = msg.provider ? PROVIDER_COLORS[msg.provider] : null;
                    const knownNames = seatedAgents.map((a) => a.name);

                    if (isSystem) {
                      const lines = msg.content.split('\n').filter((l) => l.trim().length > 0);
                      const isMultiLine = lines.length > 1 || msg.content.length > 100;
                      return (
                        <div
                          key={msg.id}
                          className={`chat-system-divider ${isMultiLine ? 'is-card' : ''}`}
                        >
                          {isMultiLine ? (
                            <div className="chat-system-card">
                              <strong className="chat-system-title">{lines[0]}</strong>
                              {lines.length > 1 && (
                                <div className="chat-system-lines">
                                  {lines.slice(1).map((line, i) => (
                                    <div key={i}>{line}</div>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span>{msg.content}</span>
                          )}
                        </div>
                      );
                    }

                    if (isPass) {
                      return (
                        <div key={msg.id} className="chat-pass-row">
                          <Check size={12} />
                          <strong>{msg.senderName}</strong>
                          {msg.role && <span className="muted-inline">({msg.role})</span>}
                          <span>agreed &amp; passed</span>
                          <time>{new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                        </div>
                      );
                    }

                    return (
                      <article
                        key={msg.id}
                        className={`claw-msg ${isUser ? 'is-gm' : 'is-agent'}`}
                      >
                        <div
                          className="chat-avatar"
                          style={
                            isUser
                              ? { background: '#d4a146', color: '#111112', borderColor: 'transparent' }
                              : palette
                                ? { background: palette.primary, color: '#111112', borderColor: 'transparent' }
                                : undefined
                          }
                        >
                          {isUser ? 'GM' : initialsFor(msg.senderName)}
                        </div>
                        <div className="claw-msg-content">
                          <div className="claw-msg-head">
                            <strong className="claw-author">{msg.senderName}</strong>
                            {isUser && (
                              <span
                                className="claw-engine-tag"
                                style={{ background: '#d4a146', color: '#111112' }}
                              >
                                You
                              </span>
                            )}
                            {msg.role && <span className="claw-role-tag">{msg.role}</span>}
                            {palette && (
                              <span
                                className="claw-engine-tag"
                                style={{ background: palette.primary, color: '#111112' }}
                              >
                                {palette.label}
                              </span>
                            )}
                            {msg.round && <span className="claw-round-tag">R{msg.round}</span>}
                            {msg.executionStep && (
                              <span
                                className={`claw-exec-tag is-${msg.executionStep.status}`}
                              >
                                Step {msg.executionStep.index}/{msg.executionStep.total} ·{' '}
                                {msg.executionStep.status}
                              </span>
                            )}
                            {msg.deliveryStatus === 'dry_run' && (
                              <span className="pill mini muted-pill">dry-run</span>
                            )}
                            <time className="claw-time">
                              {new Date(msg.timestamp).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </time>
                          </div>
                          <div className="claw-msg-bubble">
                            <ChatMessageBody
                              text={stripRoundPrefix(msg.content)}
                              mentionNames={knownNames}
                              onClickMention={insertMention}
                            />
                          </div>
                        </div>
                      </article>
                    );
                  })}

                  {/* Live multi-agent typing indicator bubble */}
                  {meeting.activeSpeakerId && (() => {
                    const speaker = seatedAgents.find((a) => a.id === meeting.activeSpeakerId);
                    if (!speaker) return null;
                    const pal = PROVIDER_COLORS[speaker.provider];
                    const rLabel = meeting.roleAssignments?.[speaker.id] || speaker.role;
                    return (
                      <div className="claw-typing-row">
                        <div
                          className="chat-avatar"
                          style={{ background: pal.primary, color: '#111112', borderColor: 'transparent' }}
                        >
                          {initialsFor(speaker.name)}
                        </div>
                        <div className="typing-bubble">
                          <div className="typing-bubble-head">
                            <strong>{speaker.name}</strong>
                            <span className="claw-role-tag">{rLabel}</span>
                            {speaker.streamingText ? (
                              <span className="streaming-live-pill">Live</span>
                            ) : (
                              <span className="typing-dots" aria-label="typing">
                                <i />
                                <i />
                                <i />
                              </span>
                            )}
                          </div>
                          {speaker.streamingText && (
                            <div className="typing-stream-body">
                              <ChatMessageBody
                                text={speaker.streamingText}
                                mentionNames={seatedAgents.map((a) => a.name)}
                                onClickMention={insertMention}
                              />
                              <span className="streaming-cursor" aria-hidden="true" />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                  <div ref={feedEndRef} />
                </div>

                <form
                  onSubmit={(e) => handleSendMeeting(e)}
                  className={`meeting-composer ${dragOver ? 'is-drag-over' : ''}`}
                  onDragOver={(e) => {
                    if (e.dataTransfer?.types?.includes('Files')) {
                      e.preventDefault();
                      setDragOver(true);
                    }
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    const files = extractImageFilesFromDrop(e);
                    if (files.length > 0) {
                      e.preventDefault();
                      setDragOver(false);
                      void handleAttachFiles(files);
                    } else {
                      setDragOver(false);
                    }
                  }}
                >
                  {/* @Mention quick-insert bar + Delivery Mode */}
                  <div className="delivery-switch-row">
                    <div className="mention-bar">
                      <span className="mention-bar-label">Mention:</span>
                      {seatedAgents.map((a) => (
                        <button
                          key={a.id}
                          type="button"
                          className="mention-quick-btn"
                          onClick={() => insertMention(a.name)}
                        >
                          @{a.name}
                        </button>
                      ))}
                    </div>
                    <div className="delivery-switch" role="group" aria-label="Chat flow mode">
                      <button
                        type="button"
                        className={`delivery-tab ${deliveryMode === 'roundtable' ? 'is-active' : ''}`}
                        onClick={() => setDeliveryMode('roundtable')}
                      >
                        <MessageSquareMore size={12} /> Debate
                      </button>
                      <button
                        type="button"
                        className={`delivery-tab ${deliveryMode === 'broadcast' ? 'is-active' : ''}`}
                        onClick={() => setDeliveryMode('broadcast')}
                      >
                        <Send size={12} /> All at Once
                      </button>
                    </div>
                  </div>

                  <div className="quick-prompts">
                    <button
                      type="button"
                      className="chip"
                      onClick={() =>
                        setDirective(
                          'Critique each other’s proposals above — @mention teammates to correct any flaws, missing edge cases, or schema/API mismatches.'
                        )
                      }
                    >
                      <RefreshCw size={12} /> Critique &amp; Correct
                    </button>
                    <button
                      type="button"
                      className="chip"
                      onClick={() =>
                        setDirective(
                          'Converge on one final solution and list the exact files, schema/API contract, and implementation order.'
                        )
                      }
                    >
                      <CheckSquare size={12} /> Converge Final Plan
                    </button>
                    <button
                      type="button"
                      className={`chip chip-schedule ${scheduleOpen ? 'is-active' : ''}`}
                      disabled={Boolean(meeting.execution?.running)}
                      title="Schedule agents to execute & evaluate each other sequentially (1 → N) and log live trace updates here"
                      onClick={() => setScheduleOpen((v) => !v)}
                    >
                      <ListOrdered size={12} />
                      {meeting.execution?.running ? 'Executing Schedule…' : 'Run Schedule (1 → N)'}
                    </button>
                  </div>

                  {scheduleOpen && (
                    <div className="exec-schedule-panel" aria-label="Configure sequential execution schedule">
                      <div className="exec-schedule-head">
                        <div>
                          <strong>Sequential Execution Schedule</strong>
                          <span>
                            Agents move to desks one-by-one, evaluate earlier steps, and post trace updates here
                          </span>
                        </div>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          aria-label="Close schedule panel"
                          onClick={() => setScheduleOpen(false)}
                        >
                          <X size={12} />
                        </button>
                      </div>

                      <div className="exec-schedule-list">
                        {scheduleOrder.map((aid, idx) => {
                          const ag = seatedAgents.find((a) => a.id === aid);
                          if (!ag) return null;
                          const pal = PROVIDER_COLORS[ag.provider];
                          const roleLabel = meeting.roleAssignments?.[ag.id] || ag.role;
                          const excluded = scheduleExcluded.has(aid);
                          const stepNum = excluded
                            ? null
                            : scheduleOrder
                                .slice(0, idx + 1)
                                .filter((id) => !scheduleExcluded.has(id)).length;
                          return (
                            <div
                              key={aid}
                              className={`exec-step-row ${excluded ? 'is-excluded' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={!excluded}
                                onChange={() => toggleScheduleExclude(aid)}
                                aria-label={`Include ${ag.name} in schedule`}
                              />
                              <span className="exec-order-badge">{stepNum ?? '—'}</span>
                              <span className="dot" style={{ background: pal.primary }} />
                              <strong className="exec-row-name">{ag.name}</strong>
                              <span className="claw-role-tag">{roleLabel}</span>
                              <span className="exec-row-provider">{pal.label}</span>
                              <div className="exec-row-arrows">
                                <button
                                  type="button"
                                  className="icon-btn-sm"
                                  disabled={idx === 0}
                                  title="Move earlier"
                                  aria-label={`Move ${ag.name} earlier`}
                                  onClick={() => moveScheduleItem(idx, -1)}
                                >
                                  <ArrowUp size={11} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn-sm"
                                  disabled={idx === scheduleOrder.length - 1}
                                  title="Move later"
                                  aria-label={`Move ${ag.name} later`}
                                  onClick={() => moveScheduleItem(idx, 1)}
                                >
                                  <ArrowDown size={11} />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <div className="exec-schedule-foot">
                        <input
                          type="text"
                          className="exec-note-input"
                          value={scheduleNote}
                          onChange={(e) => setScheduleNote(e.target.value)}
                          placeholder="Optional handoff note (e.g. fix auth bug first, then run tests & audit)…"
                        />
                        <label className="check-inline" title="Allow executing agents to modify files in the workspace">
                          <input
                            type="checkbox"
                            checked={scheduleAllowEdits}
                            onChange={(e) => setScheduleAllowEdits(e.target.checked)}
                          />
                          <span>Allow edits</span>
                        </label>
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={
                            startingSchedule ||
                            scheduleOrder.filter((id) => !scheduleExcluded.has(id)).length === 0
                          }
                          onClick={() => void handleStartScheduledExecution()}
                        >
                          {startingSchedule ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Play size={11} />
                          )}
                          Start Sequence ({scheduleOrder.filter((id) => !scheduleExcluded.has(id)).length})
                        </button>
                      </div>
                    </div>
                  )}

                  <ImageAttachPreviewStrip
                    attachments={attachments}
                    onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
                  />
                  <textarea
                    ref={composerRef}
                    rows={2}
                    value={directive}
                    onChange={(e) => setDirective(e.target.value)}
                    onPaste={(e) => {
                      const files = extractImageFilesFromClipboard(e);
                      if (files.length > 0) {
                        e.preventDefault();
                        void handleAttachFiles(files);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSendMeeting(e);
                      }
                    }}
                    placeholder={
                      deliveryMode === 'roundtable'
                        ? 'Message the room, @Name a specialist, paste Ctrl+V images, or press Enter…'
                        : 'Ask all specialists at once (Ctrl+V to paste images, Enter to send)…'
                    }
                  />
                  <div className="composer-bar">
                    <div className="composer-flags">
                      <ImageAttachButton
                        disabled={busy || Boolean(meeting.roundtableRunning)}
                        uploading={uploadingImages}
                        onFiles={(files) => void handleAttachFiles(files)}
                      />
                      {managedSeated.length > 0 && (
                        <>
                          <EditAccessToggle
                            allowed={managedSeated.every((a) => a.allowEdits)}
                            scope="everyone in this meeting"
                            onChange={(next) => setSeatedPermission('edits', next)}
                          />
                          <AutoModeToggle
                            allowed={managedSeated.every((a) => a.autoMode)}
                            scope="everyone in this meeting"
                            onChange={(next) => setSeatedPermission('auto', next)}
                          />
                        </>
                      )}
                      <label className="checkbox-inline">
                        <input
                          type="checkbox"
                          checked={dryRun}
                          onChange={(e) => setDryRun(e.target.checked)}
                        />
                        <span>Dry-run</span>
                      </label>
                      {deliveryMode === 'broadcast' && (
                        <label className="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={expectReply}
                            onChange={(e) => setExpectReply(e.target.checked)}
                          />
                          <span>Watch replies</span>
                        </label>
                      )}
                      <label className="checkbox-inline">
                        <input
                          type="checkbox"
                          checked={createTasks}
                          onChange={(e) => setCreateTasks(e.target.checked)}
                        />
                        <span>Save to Tasks</span>
                      </label>
                    </div>
                    <div className="footer-btn-group">
                      {deliveryMode === 'roundtable' && !dryRun && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busy || Boolean(meeting.roundtableRunning) || seatedAgents.length === 0}
                          title="Run 2 consecutive rounds: Propose then Cross-Critique & Correct"
                          onClick={(e) => void handleSendMeeting(e, 2)}
                        >
                          2-Round Debate
                        </button>
                      )}
                      <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={
                          busy ||
                          uploadingImages ||
                          Boolean(meeting.roundtableRunning) ||
                          seatedAgents.length === 0 ||
                          (deliveryMode === 'broadcast' &&
                            !directive.trim() &&
                            attachments.length === 0)
                        }
                      >
                        {dryRun ? (
                          <Eye size={14} />
                        ) : deliveryMode === 'roundtable' ? (
                          <MessageSquareMore size={14} />
                        ) : (
                          <Send size={14} />
                        )}
                        {busy
                          ? 'Running…'
                          : deliveryMode === 'roundtable'
                            ? dryRun
                              ? `Preview Round (${seatedAgents.length})`
                              : directive.trim()
                                ? 'Send'
                                : 'Next Round'
                            : dryRun
                              ? `Dry-Run (${seatedAgents.length})`
                              : `Ask All (${seatedAgents.length})`}
                      </button>
                    </div>
                  </div>
                </form>
              </>
            )}
          </div>
        </div>
      )}
    </ModalDialog>
  );
};
