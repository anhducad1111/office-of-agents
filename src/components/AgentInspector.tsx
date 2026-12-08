import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  Cpu,
  FileText,
  FolderGit2,
  GitBranch,
  Info,
  Loader2,
  LogOut,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Users,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AgentSession,
  AgentTraceDetails,
  MeetingSession,
  PendingOrchestrationApproval,
  UploadedImageAttachment,
} from '../../shared/types';
import { PROVIDER_COLORS, STATUS_COLORS } from '../scene/roomLayout';
import { roomApi } from '../api/roomClient';
import { ChatMessageBody } from './ChatMessageBody';
import { AutoModeToggle, EditAccessToggle } from './EditAccessToggle';
import { HudSelect } from './HudSelect';
import {
  composeMessageWithAttachments,
  extractImageFilesFromClipboard,
  extractImageFilesFromDrop,
  ImageAttachButton,
  ImageAttachPreviewStrip,
  uploadImageFileList,
} from './ImageAttachStrip';

interface AgentInspectorProps {
  agent: AgentSession;
  allAgents: AgentSession[];
  directorName?: string;
  recentWorkspaces?: string[];
  pendingApprovals?: PendingOrchestrationApproval[];
  meeting: MeetingSession | null;
  expanded: boolean;
  onToggleExpand: () => void;
  onSelectAgent?: (agentId: string) => void;
  onFocusAgent?: () => void;
  onSpawnJuniorUnder?: (parentAgent: AgentSession) => void;
  onNewAgent: () => void;
  onSaidBye?: (agent: AgentSession) => void;
  onClose: () => void;
  onToggleMeeting: (agentId: string) => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

function initialsOf(name: string): string {
  const clean = name.trim();
  if (!clean) return 'AI';
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function shortPath(cwd: string): string {
  if (!cwd) return 'Unknown';
  return cwd
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
}

function formatTraceDuration(ms?: number): string {
  if (!ms || ms <= 0) return '<1s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
}

function formatTraceTokens(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k tokens`;
  return `${tokens} tokens`;
}

function formatTraceStatus(status: AgentSession['status']): string {
  if (status === 'working') return 'Running';
  if (status === 'waiting') return 'Waiting';
  if (status === 'error') return 'Error';
  if (status === 'idle') return 'Finished';
  return status;
}

export const AgentInspector: React.FC<AgentInspectorProps> = ({
  agent,
  allAgents,
  directorName = 'Director',
  recentWorkspaces = [],
  pendingApprovals = [],
  meeting,
  expanded,
  onToggleExpand,
  onSelectAgent,
  onFocusAgent,
  onSpawnJuniorUnder,
  onNewAgent,
  onSaidBye,
  onClose,
  onToggleMeeting,
  onNotify,
}) => {
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(agent.name);
  const [savingName, setSavingName] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sayingBye, setSayingBye] = useState(false);
  const [viewTab, setViewTab] = useState<'steps' | 'transcript'>(
    agent.isSubagent || !agent.canReceiveMessages ? 'steps' : 'transcript'
  );
  const [trace, setTrace] = useState<AgentTraceDetails | null>(null);
  const [loadingTrace, setLoadingTrace] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(true);
  const [workedOpen, setWorkedOpen] = useState(true);
  const [savingCwd, setSavingCwd] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
  const [attachments, setAttachments] = useState<UploadedImageAttachment[]>([]);
  const [uploadingImages, setUploadingImages] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const handleSayBye = async () => {
    if (sayingBye) return;
    setSayingBye(true);
    try {
      const res = await roomApi.removeAgent(agent.id);
      if (res.ok) {
        onNotify('info', `Said bye to ${agent.name} — walking out of the office.`);
        onSaidBye?.(agent);
        onClose();
      } else {
        onNotify('warn', `Could not dismiss ${agent.name}`);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to dismiss agent');
    } finally {
      setSayingBye(false);
    }
  };

  const feedRef = useRef<HTMLDivElement>(null);
  const traceRef = useRef<HTMLDivElement>(null);
  const programmaticScrollRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const scrollActiveToBottom = (smooth = false) => {
    const el = viewTab === 'steps' ? traceRef.current : feedRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, smooth ? 350 : 60);
  };

  const handleScrollContainer = (e: React.UIEvent<HTMLDivElement>) => {
    if (programmaticScrollRef.current) return;
    const el = e.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 64) {
      if (autoScroll) setAutoScroll(false);
    } else if (distanceFromBottom <= 24) {
      if (!autoScroll) setAutoScroll(true);
    }
  };

  useEffect(() => {
    setDraftName(agent.name);
    setEditingName(false);
    setViewTab(agent.isSubagent || !agent.canReceiveMessages ? 'steps' : 'transcript');
    setAutoScroll(true);
    setPromptOpen(false);
    setToolsOpen(true);
    setExpandedToolIds({});
    setAttachments([]);
    setDragOver(false);
    setTrace(null);
    // Focus the chat composer immediately when opening or switching to an agent conversation
    if (agent.canReceiveMessages) {
      window.setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [agent.id, agent.name, agent.canReceiveMessages, agent.isSubagent]);

  useEffect(() => {
    let cancelled = false;
    const loadTrace = async () => {
      setLoadingTrace(true);
      try {
        const res = await roomApi.getAgentTrace(agent.id);
        if (!cancelled && res.ok) {
          setTrace(res.trace);
        }
      } catch {
        // Trace endpoint falls back gracefully to AgentSession metrics
      } finally {
        if (!cancelled) setLoadingTrace(false);
      }
    };

    const delay = trace && trace.agentId === agent.id ? 400 : 0;
    const timer = window.setTimeout(() => {
      void loadTrace();
    }, delay);
    const poll =
      agent.status === 'working'
        ? window.setInterval(() => {
            void loadTrace();
          }, 2000)
        : null;
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (poll !== null) window.clearInterval(poll);
    };
  }, [agent.id, agent.updatedAt, agent.toolCallCount, agent.status]);

  // Smart auto-scroll: follow newest entries when enabled, pause cleanly when Duke scrolls up
  useEffect(() => {
    if (!autoScroll) return;
    scrollActiveToBottom(false);
  }, [
    autoScroll,
    viewTab,
    trace?.transcript.length,
    trace?.toolCalls.length,
    agent.recentActivity.length,
    agent.streamingText,
    agent.status,
    sending,
    expanded,
  ]);

  const handleSaveName = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (savingName) return;
    setSavingName(true);
    try {
      await roomApi.renameAgent(agent.id, draftName.trim());
      setEditingName(false);
      onNotify(
        'success',
        draftName.trim() ? `Renamed to "${draftName.trim()}"` : 'Reset to original session name'
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to rename');
    } finally {
      setSavingName(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 1600);
    } catch {
      onNotify('warn', 'Could not copy message');
    }
  };

  const handleToggleEdits = async (next: boolean) => {
    try {
      const res = await roomApi.setAgentAllowEdits(agent.id, next);
      if (!res.ok) onNotify('warn', 'Could not change edit permission');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to change edit permission');
    }
  };

  const handleToggleAuto = async (next: boolean) => {
    try {
      const res = await roomApi.setAgentAutoMode(agent.id, next);
      if (!res.ok) onNotify('warn', 'Could not change auto mode');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to change auto mode');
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

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = prompt.trim();
    if ((!clean && attachments.length === 0) || sending || uploadingImages) return;
    if (
      attachments.length === 0 &&
      agent.zone === 'rest' &&
      /^(bye|goodbye|bye\s*bye|see\s*ya)[!.?]*$/i.test(clean)
    ) {
      setPrompt('');
      await handleSayBye();
      return;
    }
    if (!agent.canReceiveMessages) return;
    const sentAttachments = [...attachments];
    const outgoing = composeMessageWithAttachments(clean, sentAttachments);
    onFocusAgent?.();
    setSending(true);
    setPrompt('');
    setAttachments([]);
    try {
      const res = await roomApi.dispatch({
        agentId: agent.id,
        message: outgoing,
        expectReply: true,
        waitSeconds: 0, // Return immediately; live WS snapshot streams the response as soon as it finishes!
      });
      if (!res.ok) {
        setPrompt(clean);
        setAttachments(sentAttachments);
        onNotify('warn', `${agent.name}: ${res.detail || res.status}`);
      }
    } catch (err) {
      setPrompt(clean);
      setAttachments(sentAttachments);
      onNotify('error', err instanceof Error ? err.message : 'Failed to send message');
    } finally {
      setSending(false);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  };

  const palette = PROVIDER_COLORS[agent.provider];
  const statusColor = STATUS_COLORS[agent.status] || '#71717a';
  const isWorking = agent.status === 'working' || sending;

  const parentAgent = agent.parentAgentId
    ? allAgents.find((a) => a.id === agent.parentAgentId)
    : undefined;
  const seniorSupervisor =
    parentAgent?.hierarchy?.tier === 1
      ? parentAgent
      : agent.hierarchy?.assignedSeniorId
        ? allAgents.find((a) => a.id === agent.hierarchy?.assignedSeniorId)
        : undefined;
  const childAgents = allAgents.filter((a) => a.parentAgentId === agent.id);
  const potentialParents = allAgents.filter(
    (a) => a.id !== agent.id && (a.hierarchy?.tier === 1 || a.hierarchy?.tier === 2)
  );

  return (
    <aside
      className={`agent-chat-drawer ${expanded ? 'is-expanded' : ''}`}
      aria-label={`Conversation with ${agent.name}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Compact Conversation Header */}
      <div className="agent-chat-head">
        <div className="agent-chat-identity">
          <div className="agent-chat-avatar" style={{ borderColor: palette.primary }}>
            {initialsOf(agent.name)}
          </div>
          <div className="agent-chat-title-col">
            {editingName ? (
              <form onSubmit={handleSaveName} className="rename-inline-form">
                <input
                  type="text"
                  className="rename-input"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  placeholder="Display name…"
                  maxLength={32}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setDraftName(agent.name);
                      setEditingName(false);
                    }
                  }}
                />
                <button type="submit" className="icon-btn-sm" title="Save name" disabled={savingName}>
                  <Check size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  title="Cancel"
                  onClick={() => {
                    setDraftName(agent.name);
                    setEditingName(false);
                  }}
                >
                  <X size={13} />
                </button>
              </form>
            ) : (
              <div className="agent-chat-name-row">
                <h2 className="agent-chat-name" title="Click to rename" onClick={() => setEditingName(true)}>
                  {agent.name}
                </h2>
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label="Rename agent"
                  title="Rename"
                  onClick={() => setEditingName(true)}
                >
                  <Pencil size={11} />
                </button>
                <span className="pill mini">
                  <span className="dot" style={{ background: palette.primary }} />
                  {palette.label}
                </span>
                <span className="pill mini status-pill">
                  <span className="dot" style={{ background: statusColor }} />
                  {isWorking ? 'Working' : agent.status}
                </span>
              </div>
            )}
            <div className="agent-chat-sub">
              <span>{agent.role}</span>
              <span>·</span>
              <span className="mono">{agent.repoName || shortPath(agent.cwd)}</span>
              {agent.model && (
                <>
                  <span>·</span>
                  <span>{agent.model}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="agent-chat-head-actions">
          {agent.zone === 'rest' && (
            <button
              type="button"
              className="dock-mini-btn dock-bye-btn"
              disabled={sayingBye}
              title={`Say bye to ${agent.name} — waves goodbye and walks out of the office`}
              onClick={() => void handleSayBye()}
            >
              <LogOut size={12} /> {sayingBye ? 'Leaving…' : 'Say Bye'}
            </button>
          )}
          <button
            type="button"
            className="dock-mini-btn is-accent"
            title="Start a new agent session from the bottom Command Dock"
            onClick={onNewAgent}
          >
            <Plus size={12} /> New
          </button>
          <button
            type="button"
            className={`icon-btn ${showInfo ? 'is-active' : ''}`}
            title="Session details & workspace info"
            aria-label="Toggle session details"
            onClick={() => setShowInfo((v) => !v)}
          >
            <Info size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={expanded ? 'Dock to side panel' : 'Expand focused reading view'}
            aria-label={expanded ? 'Collapse chat' : 'Expand chat'}
            onClick={onToggleExpand}
          >
            {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <button type="button" className="icon-btn" aria-label="Close chat" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
      </div>

      {/* 4-Tier Hierarchy Breadcrumb & Child Subagents Strip */}
      <div className="hierarchy-strip">
        <div className="hierarchy-breadcrumbs">
          <span className="hierarchy-crumb is-director">Director ({directorName})</span>
          {seniorSupervisor && seniorSupervisor.id !== agent.id && (
            <>
              <ChevronRight size={11} />
              <button
                type="button"
                className="hierarchy-crumb is-link"
                onClick={() => onSelectAgent?.(seniorSupervisor.id)}
              >
                {seniorSupervisor.name} (SR)
              </button>
            </>
          )}
          {parentAgent &&
            parentAgent.id !== seniorSupervisor?.id &&
            parentAgent.id !== agent.id && (
              <>
                <ChevronRight size={11} />
                <button
                  type="button"
                  className="hierarchy-crumb is-link"
                  onClick={() => onSelectAgent?.(parentAgent.id)}
                >
                  {parentAgent.name} (MID)
                </button>
              </>
            )}
          <ChevronRight size={11} />
          <span className="hierarchy-crumb is-current">
            {agent.name} ({agent.hierarchy?.tier === 1 ? 'SR' : agent.hierarchy?.tier === 3 ? 'JR' : 'MID'})
          </span>
        </div>

        {agent.hierarchy?.tier === 1 && (
          <div className="senior-cwd-row">
            <FolderGit2 size={12} />
            <span className="senior-cwd-label">Repo Access</span>
            <HudSelect
              className="is-senior-cwd"
              ariaLabel="Repository Access"
              title={agent.cwd}
              value={agent.cwd}
              disabled={savingCwd}
              menuAlign="right"
              mono
              options={[agent.cwd, ...recentWorkspaces.filter((w) => w && w !== agent.cwd)].map((w) => ({
                value: w,
                label: shortPath(w),
                title: w,
              }))}
              onChange={async (nextCwd) => {
                if (!nextCwd || nextCwd === agent.cwd) return;
                setSavingCwd(true);
                try {
                  const res = await roomApi.setAgentCwd(agent.id, nextCwd);
                  if (res.ok) {
                    onNotify('success', `${agent.name} switched repo to ${shortPath(nextCwd)}`);
                  } else {
                    onNotify('warn', res.detail || 'Could not switch repository');
                  }
                } catch (err) {
                  onNotify('error', err instanceof Error ? err.message : 'Failed to switch repository');
                } finally {
                  setSavingCwd(false);
                }
              }}
            />
          </div>
        )}

        {(childAgents.length > 0 || (agent.hierarchy?.tier !== 3 && onSpawnJuniorUnder)) && (
          <div className="hierarchy-children-row">
            {childAgents.map((ch) => (
              <button
                key={ch.id}
                type="button"
                className="hierarchy-child-pill"
                title={ch.currentTask}
                onClick={() => onSelectAgent?.(ch.id)}
              >
                <GitBranch size={10} />
                <span>{ch.name}</span>
              </button>
            ))}
            {agent.hierarchy?.tier !== 3 && onSpawnJuniorUnder && (
              <button
                type="button"
                className="hierarchy-child-pill is-add"
                onClick={() => onSpawnJuniorUnder(agent)}
              >
                <Plus size={10} /> Spawn Junior Under
              </button>
            )}
          </div>
        )}
      </div>

      {/* Inspector View Switcher: Live Steps/Tools vs Full Transcript/Chat */}
      <div className="inspector-tabs" role="tablist" aria-label="Agent inspector view">
        <button
          type="button"
          role="tab"
          aria-selected={viewTab === 'steps'}
          className={`inspector-tab ${viewTab === 'steps' ? 'is-active' : ''}`}
          onClick={() => setViewTab('steps')}
        >
          <Wrench size={12} />
          <span>Steps &amp; Tools</span>
          {(trace?.toolCalls.length ?? agent.toolCallCount ?? 0) > 0 && (
            <span className="inspector-tab-count">
              {trace?.toolCalls.length ?? agent.toolCallCount}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewTab === 'transcript'}
          className={`inspector-tab ${viewTab === 'transcript' ? 'is-active' : ''}`}
          onClick={() => setViewTab('transcript')}
        >
          <FileText size={12} />
          <span>Transcript / Chat</span>
          {(trace?.transcript.length ?? agent.recentActivity.length) > 0 && (
            <span className="inspector-tab-count">
              {trace?.transcript.length ?? agent.recentActivity.length}
            </span>
          )}
        </button>
        <button
          type="button"
          className={`inspector-autoscroll-toggle ${autoScroll ? 'is-on' : ''}`}
          title={
            autoScroll
              ? 'Auto-scroll enabled — staying pinned to newest entry'
              : 'Auto-scroll paused — click to jump to latest and resume'
          }
          onClick={() => {
            const next = !autoScroll;
            setAutoScroll(next);
            if (next) scrollActiveToBottom(true);
          }}
        >
          <ArrowDownToLine size={12} />
          <span>Auto</span>
        </button>
      </div>

      {/* Collapsible Session Info & Quick Actions */}
      {showInfo && (
        <div className="agent-info-drawer">
          <div className="meta-card">
            <div className="meta-row">
              <FolderGit2 size={13} />
              <span className="meta-label">Folder</span>
              <span className="meta-val mono" title={agent.cwd}>
                {shortPath(agent.cwd)}
              </span>
            </div>
            <div className="meta-row">
              <Cpu size={13} />
              <span className="meta-label">Model</span>
              <span className="meta-val">{agent.model || 'Default'}</span>
            </div>
            <div className="meta-row">
              <Terminal size={13} />
              <span className="meta-label">Session</span>
              <span className="meta-val mono">
                {agent.rawId.slice(0, 18)}
                {agent.pid ? ` · PID ${agent.pid}` : ''}
              </span>
            </div>
            {agent.messagingNote && (
              <div className="meta-row">
                {agent.canReceiveMessages ? (
                  <CheckCircle2 size={13} className="text-ok" />
                ) : (
                  <ShieldAlert size={13} className="text-warn" />
                )}
                <span className="meta-label">Comms</span>
                <span className="meta-val">{agent.messagingNote}</span>
              </div>
            )}
            {agent.hierarchy?.tier !== 1 && (
              <div className="meta-row">
                <GitBranch size={13} />
                <span className="meta-label">Supervisor</span>
                <select
                  className="meta-select"
                  value={agent.parentAgentId || ''}
                  onChange={async (e) => {
                    const nextParent = e.target.value || null;
                    await roomApi.reassignParent(agent.id, nextParent);
                    onNotify('info', nextParent ? 'Reassigned supervisor' : 'Cleared supervisor override');
                  }}
                >
                  <option value="">Auto (Default Senior)</option>
                  {potentialParents.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.hierarchy?.tier === 1 ? 'Senior' : 'Middle'})
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          <div className="inspector-actions">
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => onToggleMeeting(agent.id)}
            >
              <Users size={13} />
              {meeting?.active ? 'Open Meeting Room' : 'Gather Meeting'}
            </button>
            {agent.isManaged && (
              <button
                type="button"
                className="btn btn-danger btn-xs"
                onClick={async () => {
                  await roomApi.removeAgent(agent.id);
                  onClose();
                  onNotify('info', `Removed ${agent.name}`);
                }}
              >
                <Trash2 size={13} /> Remove Session
              </button>
            )}
          </div>
        </div>
      )}

      {/* Scrollable Inspector Body + Floating Jump-to-Latest Button */}
      <div className="inspector-scroll-shell">
      {/* Steps & Tools Execution Trace View — Modern IDE Timeline */}
      {viewTab === 'steps' && (
        <div ref={traceRef} className="trace-view scroller" onScroll={handleScrollContainer}>
          {(() => {
            const toolCalls = trace?.toolCalls || [];
            const planSteps = trace?.planSteps || [];
            const focusLine = trace?.currentFocus || trace?.currentAction || agent.currentAction;
            const durationText = formatTraceDuration(trace?.durationMs ?? agent.durationMs);
            const tokenText = formatTraceTokens(trace?.totalTokens ?? agent.totalTokens);
            const roleTag =
              trace?.subagentType ||
              agent.hierarchy?.subagentType ||
              agent.subagentType ||
              agent.role;
            const statusText = formatTraceStatus(trace?.status || agent.status);
            const initialPrompt = trace?.initialPrompt || agent.currentTask;

            return (
              <>
                <div className="trace-meta-block">
                  <button
                    type="button"
                    className="ide-worked-header"
                    onClick={() => setWorkedOpen((v) => !v)}
                  >
                    <span>
                      {agent.status === 'working'
                        ? `Working · ${durationText}`
                        : `Worked for ${durationText}`}
                    </span>
                    {workedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {loadingTrace && <span className="trace-syncing">Syncing…</span>}
                  </button>

                  {workedOpen && (
                    <>
                      <div className="trace-meta-bar">
                        <span>{statusText}</span>
                        {roleTag && (
                          <>
                            <span>·</span>
                            <span>{roleTag}</span>
                          </>
                        )}
                        <span>·</span>
                        <span>{trace?.model || agent.model || 'Default'}</span>
                        {tokenText && (
                          <>
                            <span>·</span>
                            <span>{tokenText}</span>
                          </>
                        )}
                      </div>
                      {parentAgent && (
                        <button
                          type="button"
                          className="trace-parent-link"
                          onClick={() => onSelectAgent?.(parentAgent.id)}
                        >
                          Spawned by <strong>{parentAgent.name}</strong>
                        </button>
                      )}
                    </>
                  )}
                </div>

                {planSteps.length > 0 && (
                  <div className="ide-checklist-card">
                    {planSteps.map((st, idx) => (
                      <div
                        key={`${idx}-${st.title}`}
                        className={`ide-checklist-item is-${st.status}`}
                      >
                        <span className="ide-check-icon" aria-hidden="true">
                          {st.status === 'done' ? (
                            <CheckCircle2 size={13} />
                          ) : st.status === 'in_progress' ? (
                            <Loader2 size={13} className="spin" />
                          ) : st.status === 'failed' ? (
                            <XCircle size={13} />
                          ) : (
                            <Circle size={13} />
                          )}
                        </span>
                        <span className="ide-check-title">{st.title}</span>
                      </div>
                    ))}
                  </div>
                )}

                {focusLine && (
                  <div className="ide-focus-header" title={focusLine}>
                    <span className="ide-focus-title">{focusLine}</span>
                    <span className="ide-focus-elapsed">{durationText}</span>
                  </div>
                )}

                {agent.waitingFor && (
                  <div className="alert-callout">
                    <strong>Waiting for your input:</strong> {agent.waitingFor}
                  </div>
                )}

                <div className="trace-collapsible">
                  <button
                    type="button"
                    className="trace-collapse-btn"
                    onClick={() => setToolsOpen((v) => !v)}
                  >
                    {toolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>Steps ({toolCalls.length})</span>
                  </button>
                  {toolsOpen && (
                    <div className="ide-action-list">
                      {toolCalls.length === 0 ? (
                        <div className="trace-empty-tools">
                          {loadingTrace
                            ? 'Reading local execution timeline...'
                            : 'No tool steps logged yet.'}
                        </div>
                      ) : (
                        toolCalls.map((tc) => {
                          const isExpanded = Boolean(expandedToolIds[tc.id]);
                          const hasDrawer = Boolean(tc.detail || tc.output);
                          const extClass = tc.fileExt ? `is-${tc.fileExt.toLowerCase()}` : '';
                          return (
                            <div key={tc.id} className="ide-action-item">
                              <button
                                type="button"
                                className={`ide-action-row ${hasDrawer ? 'is-clickable' : ''}`}
                                onClick={() => {
                                  if (!hasDrawer) return;
                                  setExpandedToolIds((prev) => ({
                                    ...prev,
                                    [tc.id]: !prev[tc.id],
                                  }));
                                }}
                              >
                                <span
                                  className={`trace-tool-status is-${tc.status || 'done'}`}
                                  title={tc.status || 'done'}
                                />
                                <span className="ide-verb">{tc.verb || tc.toolName}</span>
                                {tc.fileExt && (
                                  <span className={`ide-ext-badge ${extClass}`}>{tc.fileExt}</span>
                                )}
                                <span
                                  className="ide-target"
                                  title={tc.target || tc.summary || tc.toolName}
                                >
                                  {tc.target || tc.summary || tc.toolName}
                                </span>
                                {typeof tc.addedLines === 'number' && tc.addedLines > 0 && (
                                  <span className="ide-diff-add">+{tc.addedLines}</span>
                                )}
                                {typeof tc.removedLines === 'number' && tc.removedLines > 0 && (
                                  <span className="ide-diff-del">-{tc.removedLines}</span>
                                )}
                              </button>
                              {isExpanded && hasDrawer && (
                                <div className="ide-action-drawer">
                                  <div className="ide-io-card">
                                    {tc.detail && (
                                      <div className="ide-io-row">
                                        <span className="ide-io-label">IN</span>
                                        <pre className="ide-io-pre">{tc.detail}</pre>
                                        <button
                                          type="button"
                                          className="ide-io-copy-btn"
                                          title="Copy command / input"
                                          onClick={() => void handleCopy(`${tc.id}-in`, tc.detail!)}
                                        >
                                          {copiedId === `${tc.id}-in` ? (
                                            <Check size={11} />
                                          ) : (
                                            <Copy size={11} />
                                          )}
                                        </button>
                                      </div>
                                    )}
                                    {tc.output && (
                                      <div
                                        className={`ide-io-row ${
                                          tc.status === 'error' ? 'is-error' : ''
                                        }`}
                                      >
                                        <span className="ide-io-label">OUT</span>
                                        <pre className="ide-io-pre is-output">{tc.output}</pre>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                <div className="trace-collapsible">
                  <button
                    type="button"
                    className="trace-collapse-btn"
                    onClick={() => setPromptOpen((v) => !v)}
                  >
                    {promptOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>Prompt</span>
                  </button>
                  {promptOpen && (
                    <div className="trace-prompt-body">
                      {initialPrompt ? (
                        <ChatMessageBody text={initialPrompt} />
                      ) : (
                        <span className="muted">No initial prompt recorded in local log.</span>
                      )}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="trace-open-transcript-btn"
                  onClick={() => setViewTab('transcript')}
                >
                  Open transcript
                </button>
              </>
            );
          })()}
        </div>
      )}

      {/* Chronological Claude Code / Codex Conversation Thread */}
      {viewTab === 'transcript' && (
        <div ref={feedRef} className="agent-chat-feed scroller" onScroll={handleScrollContainer}>
          {agent.waitingFor && (
            <div className="alert-callout">
              <strong>Waiting for your input:</strong> {agent.waitingFor}
            </div>
          )}

          {(() => {
            const transcriptEntries =
              trace?.transcript && trace.transcript.length > 0
                ? trace.transcript
                : agent.recentActivity;
            const traceToolById = new Map((trace?.toolCalls || []).map((t) => [t.id, t]));

            if (transcriptEntries.length === 0) {
              return (
                <div className="agent-chat-empty">
                  <p>
                    Ready to chat with <strong>{agent.name}</strong> ({agent.role}).
                  </p>
                  <span>
                    {agent.currentTask
                      ? `Current task: ${agent.currentTask}`
                      : 'Send a prompt below to inspect files, run checks, or ask questions.'}
                  </span>
                </div>
              );
            }

            return transcriptEntries.map((ev) => {
              const isUser = ev.kind === 'user';
              const isSystem = ev.kind === 'system' || ev.kind === 'tool';
              const timeStr = new Date(ev.timestamp).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              });

              if (ev.kind === 'tool') {
                const linkedTool = ev.toolCallId ? traceToolById.get(ev.toolCallId) : undefined;
                const toolIn =
                  linkedTool?.detail || ev.toolInput || (ev.text.length > 60 ? ev.text : undefined);
                const toolOut = linkedTool?.output || ev.toolOutput;
                const toolStatus =
                  linkedTool?.status || ev.toolStatus || (isWorking ? 'running' : 'done');
                const extBadge = linkedTool?.fileExt || ev.fileExt;
                const extClass = extBadge ? `is-${extBadge.toLowerCase()}` : '';
                const canExpand = Boolean(toolIn || toolOut);
                const isOpen = Boolean(expandedToolIds[ev.id]);

                return (
                  <div key={ev.id} className="ide-inline-tool-card">
                    <button
                      type="button"
                      className={`ide-inline-action ${canExpand ? 'is-clickable' : ''}`}
                      aria-expanded={canExpand ? isOpen : undefined}
                      title={
                        canExpand
                          ? 'Click to expand / collapse full command and output'
                          : ev.text
                      }
                      onClick={() => {
                        if (!canExpand) return;
                        setExpandedToolIds((prev) => ({
                          ...prev,
                          [ev.id]: !prev[ev.id],
                        }));
                      }}
                    >
                      <span className={`trace-tool-status is-${toolStatus}`} />
                      {canExpand && (
                        <span className="ide-inline-chevron" aria-hidden="true">
                          {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </span>
                      )}
                      <span className="ide-verb">{ev.label}</span>
                      {extBadge && (
                        <span className={`ide-ext-badge ${extClass}`}>{extBadge}</span>
                      )}
                      <span className="ide-target">{ev.text}</span>
                      <time>{timeStr}</time>
                    </button>
                    {isOpen && canExpand && (
                      <div className="ide-io-card is-inline">
                        {toolIn && (
                          <div className="ide-io-row">
                            <span className="ide-io-label">IN</span>
                            <pre className="ide-io-pre">{toolIn}</pre>
                            <button
                              type="button"
                              className="ide-io-copy-btn"
                              title="Copy command / input"
                              onClick={() => void handleCopy(`${ev.id}-in`, toolIn)}
                            >
                              {copiedId === `${ev.id}-in` ? (
                                <Check size={11} />
                              ) : (
                                <Copy size={11} />
                              )}
                            </button>
                          </div>
                        )}
                        {toolOut && (
                          <div
                            className={`ide-io-row ${toolStatus === 'error' ? 'is-error' : ''}`}
                          >
                            <span className="ide-io-label">OUT</span>
                            <pre className="ide-io-pre is-output">{toolOut}</pre>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              }

              if (isSystem) {
                return (
                  <div key={ev.id} className="agent-chat-system-row">
                    <span className="agent-sys-badge">{ev.label}</span>
                    <span className="agent-sys-text">{ev.text}</span>
                    <time>{timeStr}</time>
                  </div>
                );
              }

              if (isUser) {
                return (
                  <article key={ev.id} className="agent-bubble is-user">
                    <div className="agent-bubble-head">
                      <strong>You</strong>
                      <time>{timeStr}</time>
                    </div>
                    <ChatMessageBody text={ev.text} />
                  </article>
                );
              }

              return (
                <article key={ev.id} className="agent-bubble is-assistant">
                  <div className="agent-bubble-head">
                    <span className="dot" style={{ background: palette.primary }} />
                    <strong>{agent.name}</strong>
                    <span className="agent-bubble-engine" style={{ color: palette.primary }}>
                      {ev.label || palette.label}
                    </span>
                    <time>{timeStr}</time>
                    <button
                      type="button"
                      className="copy-msg-btn"
                      title="Copy response Markdown"
                      onClick={() => void handleCopy(ev.id, ev.text)}
                    >
                      {copiedId === ev.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </div>
                  <ChatMessageBody text={ev.text} />
                </article>
              );
            });
          })()}

          {/* Live Streaming Output Preview while Working */}
          {isWorking && agent.streamingText && (
            <article className="agent-bubble is-assistant is-streaming">
              <div className="agent-bubble-head">
                <span className="dot" style={{ background: palette.primary }} />
                <strong>{agent.name}</strong>
                <span className="agent-bubble-engine" style={{ color: palette.primary }}>
                  {palette.label}
                </span>
                <span className="streaming-live-pill">Live</span>
              </div>
              <ChatMessageBody text={agent.streamingText} />
              <span className="streaming-cursor" aria-hidden="true" />
            </article>
          )}

          {/* Live Animated Thinking / Working Bubble */}
          {isWorking && (
            <div className="agent-thinking-card">
              <span className="typing-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>
                <strong>{agent.name}</strong>{' '}
                {agent.currentAction ? (
                  <>
                    · <code className="thinking-action-code">{agent.currentAction}</code>
                  </>
                ) : (
                  <>
                    is reading &amp; working in{' '}
                    <code>{agent.repoName || shortPath(agent.cwd)}</code>…
                  </>
                )}
              </span>
              {agent.isManaged && (
                <button
                  type="button"
                  className="btn btn-warn btn-xs"
                  onClick={async () => {
                    await roomApi.stopAgent(agent.id);
                    onNotify('info', `Stopped ${agent.name}`);
                  }}
                >
                  <Square size={11} /> Stop
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {!autoScroll && (
        <button
          type="button"
          className="scroll-to-latest-btn"
          onClick={() => {
            setAutoScroll(true);
            scrollActiveToBottom(true);
          }}
        >
          <ArrowDown size={13} />
          <span>Jump to latest</span>
        </button>
      )}
      </div>

      {pendingApprovals.length > 0 && (
        <div className="inline-approval-banner">
          <div className="inline-approval-head">
            <ShieldCheck size={13} />
            <strong>Approval Required ({pendingApprovals.length})</strong>
          </div>
          {pendingApprovals.map((item) => (
            <div key={item.id} className="inline-approval-row">
              <div className="inline-approval-text">
                <strong>
                  {item.action === 'spawn_middle'
                    ? `Spawn ${item.name || item.role || 'Middle Worker'}`
                    : `Recall ${item.rawId?.slice(0, 12) || 'Session'}`}
                </strong>
                <span>{item.prompt || item.cwd}</span>
              </div>
              <div className="inline-approval-btns">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={Boolean(approvalBusyId)}
                  onClick={async () => {
                    setApprovalBusyId(item.id);
                    try {
                      await roomApi.rejectOrchestration(item.id);
                      onNotify('info', 'Rejected proposed delegation');
                    } catch (err) {
                      onNotify('error', err instanceof Error ? err.message : 'Reject failed');
                    } finally {
                      setApprovalBusyId(null);
                    }
                  }}
                >
                  Reject
                </button>
                <button
                  type="button"
                  className="btn btn-accent btn-xs"
                  disabled={Boolean(approvalBusyId)}
                  onClick={async () => {
                    setApprovalBusyId(item.id);
                    try {
                      const res = await roomApi.approveOrchestration(item.id);
                      if (res.ok) {
                        onNotify('success', res.detail);
                        if (res.agent) onSelectAgent?.(res.agent.id);
                      } else {
                        onNotify('warn', res.detail);
                      }
                    } catch (err) {
                      onNotify('error', err instanceof Error ? err.message : 'Approval failed');
                    } finally {
                      setApprovalBusyId(null);
                    }
                  }}
                >
                  Approve
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Focused Bottom Chat Composer */}
      <form
        className={`agent-chat-composer ${dragOver ? 'is-drag-over' : ''}`}
        onSubmit={handleSend}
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
        <ImageAttachPreviewStrip
          attachments={attachments}
          onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
        />
        <textarea
          ref={inputRef}
          rows={2}
          value={prompt}
          onFocus={() => onFocusAgent?.()}
          onChange={(e) => setPrompt(e.target.value)}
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
              void handleSend(e);
            }
          }}
          placeholder={
            agent.canReceiveMessages
              ? `Reply to ${agent.name}… (Ctrl+V to paste image, Enter to send)`
              : `${agent.name} is read-only from this external app`
          }
          disabled={!agent.canReceiveMessages || isWorking}
        />
        <div className="agent-composer-foot">
          <ImageAttachButton
            disabled={!agent.canReceiveMessages || isWorking}
            uploading={uploadingImages}
            onFiles={(files) => void handleAttachFiles(files)}
          />
          {agent.isManaged && (
            <EditAccessToggle
              allowed={Boolean(agent.allowEdits)}
              onChange={(v) => void handleToggleEdits(v)}
              scope={agent.name}
            />
          )}
          {agent.isManaged && (
            <AutoModeToggle
              allowed={Boolean(agent.autoMode)}
              onChange={(v) => void handleToggleAuto(v)}
              scope={agent.name}
            />
          )}
          <span className="agent-composer-hint">
            {isWorking
              ? 'Live steps & output stream here as the agent works.'
              : 'Paste/attach images, Markdown & tables supported.'}
          </span>
          <button
            type="submit"
            className="dock-send-btn"
            disabled={
              !agent.canReceiveMessages ||
              isWorking ||
              uploadingImages ||
              (!prompt.trim() && attachments.length === 0)
            }
          >
            <ArrowUp size={15} />
            <span>Send</span>
          </button>
        </div>
      </form>
    </aside>
  );
};
