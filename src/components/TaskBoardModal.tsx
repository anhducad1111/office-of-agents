import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  FolderGit2,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  ProviderCliStatus,
  SprintTask,
  TaskStatus,
} from '../../shared/types';
import type { RoleProfile } from '../config/roleProfiles';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import { roomApi } from '../api/roomClient';
import { ChatMessageBody } from './ChatMessageBody';
import { ModalDialog } from './ModalDialog';

interface TaskBoardModalProps {
  open: boolean;
  tasks: SprintTask[];
  agents: AgentSession[];
  roleProfiles?: RoleProfile[];
  cliStatus?: Record<AgentProvider, ProviderCliStatus>;
  defaultCwd?: string;
  recentWorkspaces?: string[];
  onFocusAgent?: (agentId: string) => void;
  onClose: () => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

const COLUMNS: Array<{ id: TaskStatus; label: string; hint: string }> = [
  { id: 'backlog', label: 'Backlog', hint: 'Assign a role or agent, then click Do It' },
  { id: 'in_progress', label: 'In Progress', hint: 'Agents actively working at desks' },
  { id: 'review', label: 'Review', hint: 'Inspect output, request revisions, or approve' },
  { id: 'done', label: 'Done', hint: 'Completed & GM-approved planned tasks' },
];

export const TaskBoardModal: React.FC<TaskBoardModalProps> = ({
  open,
  tasks,
  agents,
  roleProfiles = [],
  cliStatus,
  defaultCwd = '',
  recentWorkspaces = [],
  onFocusAgent,
  onClose,
  onNotify,
}) => {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignmentValue, setAssignmentValue] = useState('');
  const [priority, setPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [cwd, setCwd] = useState(defaultCwd);
  const [allowEdits, setAllowEdits] = useState(true);
  const [dryRun, setDryRun] = useState(false);

  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [revisingTaskId, setRevisingTaskId] = useState<string | null>(null);
  const [revisionInput, setRevisionInput] = useState('');

  useEffect(() => {
    if (open && !cwd && defaultCwd) {
      setCwd(defaultCwd);
    }
  }, [open, cwd, defaultCwd]);

  const parseAssignment = (val: string) => {
    if (!val) {
      return {
        assigneeId: '',
        assigneeRole: '',
        provider: undefined as AgentProvider | undefined,
        assigneeModel: '',
        assigneeEffort: undefined,
        assigneePersona: '',
      };
    }
    if (val.startsWith('role:')) {
      const roleId = val.slice(5);
      const profile = roleProfiles.find((r) => r.id === roleId);
      if (profile) {
        return {
          assigneeId: '',
          assigneeRole: profile.role,
          provider: profile.provider,
          assigneeModel: profile.model,
          assigneeEffort: profile.effort,
          assigneePersona: profile.intro,
        };
      }
    }
    if (val.startsWith('agent:')) {
      const aid = val.slice(6);
      const ag = agents.find((a) => a.id === aid);
      return {
        assigneeId: aid,
        assigneeRole: ag?.role || '',
        provider: ag?.provider,
        assigneeModel: '',
        assigneeEffort: undefined,
        assigneePersona: '',
      };
    }
    return {
      assigneeId: val,
      assigneeRole: '',
      provider: undefined as AgentProvider | undefined,
      assigneeModel: '',
      assigneeEffort: undefined,
      assigneePersona: '',
    };
  };

  const getTaskSelectValue = (task: SprintTask): string => {
    if (task.assigneeId && agents.some((a) => a.id === task.assigneeId)) {
      return `agent:${task.assigneeId}`;
    }
    if (task.assigneeRole) {
      const matched = roleProfiles.find(
        (r) => r.role.toLowerCase() === task.assigneeRole?.toLowerCase()
      );
      if (matched) return `role:${matched.id}`;
    }
    return '';
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const assigned = parseAssignment(assignmentValue);
    try {
      await roomApi.createTask({
        title: title.trim(),
        description: description.trim(),
        assigneeId: assigned.assigneeId || undefined,
        assigneeRole: assigned.assigneeRole || undefined,
        provider: assigned.provider,
        assigneeModel: assigned.assigneeModel || undefined,
        assigneeEffort: assigned.assigneeEffort,
        assigneePersona: assigned.assigneePersona || undefined,
        cwd: cwd.trim() || defaultCwd || undefined,
        priority,
        status: 'backlog',
      });
      setTitle('');
      setDescription('');
      onNotify('success', 'Task added to Backlog');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create task');
    }
  };

  const handleAssignOnCard = async (task: SprintTask, val: string) => {
    const assigned = parseAssignment(val);
    try {
      await roomApi.updateTask(task.id, {
        assigneeId: assigned.assigneeId,
        assigneeRole: assigned.assigneeRole,
        provider: assigned.provider,
        assigneeModel: assigned.assigneeModel,
        assigneeEffort: assigned.assigneeEffort,
        assigneePersona: assigned.assigneePersona,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to assign task');
    }
  };

  const handleDoIt = async (task: SprintTask) => {
    if (!task.assigneeId && !task.assigneeRole) {
      onNotify('warn', 'Assign a role or agent to this task first.');
      return;
    }
    if (!dryRun && cliStatus && task.provider && cliStatus[task.provider]?.installed === false) {
      onNotify(
        'error',
        `${PROVIDER_COLORS[task.provider].label} CLI is not installed on this machine.`
      );
      return;
    }
    setBusyTaskId(task.id);
    try {
      const res = await roomApi.runTask(task.id, {
        allowEdits,
        dryRun,
        cwd: task.cwd || cwd.trim() || defaultCwd || undefined,
      });
      onNotify('success', res.detail);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start task');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleSendRevision = async (e: React.FormEvent, task: SprintTask) => {
    e.preventDefault();
    if (!revisionInput.trim()) return;
    setBusyTaskId(task.id);
    try {
      const res = await roomApi.reviseTask(task.id, {
        feedback: revisionInput.trim(),
        allowEdits,
        dryRun,
      });
      setRevisingTaskId(null);
      setRevisionInput('');
      onNotify('info', res.detail);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not send revision');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleApproveDone = async (task: SprintTask) => {
    setBusyTaskId(task.id);
    try {
      await roomApi.approveTask(task.id);
      onNotify('success', `Approved "${task.title}" → moved to Done`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to approve task');
    } finally {
      setBusyTaskId(null);
    }
  };

  const renderAssigneeOptions = () => (
    <>
      <option value="">Unassigned</option>
      {roleProfiles.length > 0 && (
        <optgroup label="Roles (Fresh Specialist)">
          {roleProfiles.map((r) => {
            const missing = cliStatus?.[r.provider]?.installed === false;
            return (
              <option key={r.id} value={`role:${r.id}`} disabled={missing && !dryRun}>
                {r.role} ({PROVIDER_COLORS[r.provider].label}
                {r.model ? ` · ${r.model}` : ''}
                {missing ? ' · not installed' : ''})
              </option>
            );
          })}
        </optgroup>
      )}
      {agents.length > 0 && (
        <optgroup label="Office Agents">
          {agents.map((a) => (
            <option key={a.id} value={`agent:${a.id}`}>
              {a.name} · {a.role} ({PROVIDER_COLORS[a.provider].label})
            </option>
          ))}
        </optgroup>
      )}
    </>
  );

  return (
    <ModalDialog
      open={open}
      wide
      title="Sprint Task Board"
      subtitle="Plan tasks in Backlog → assign any Role or Agent → click Do It → review, request revisions, and approve to Done"
      onClose={onClose}
    >
      <form onSubmit={handleCreate} className="task-create-shell">
        <div className="task-create-bar">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="New backlog task title..."
            required
            autoFocus
          />
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Details / acceptance criteria..."
          />
          <select
            aria-label="Assign role or agent"
            value={assignmentValue}
            onChange={(e) => setAssignmentValue(e.target.value)}
          >
            {renderAssigneeOptions()}
          </select>
          <select
            aria-label="Task priority"
            value={priority}
            onChange={(e) => setPriority(e.target.value as 'low' | 'medium' | 'high')}
          >
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
          <button type="submit" className="btn btn-primary btn-sm">
            <Plus size={14} /> Add Task
          </button>
        </div>

        <div className="task-exec-options">
          <div className="task-cwd-field">
            <FolderGit2 size={12} />
            <input
              type="text"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="Workspace directory..."
              aria-label="Task workspace directory"
            />
            {recentWorkspaces.slice(0, 3).map((w) => {
              const label = w.split('/').filter(Boolean).pop() || w;
              return (
                <button
                  key={w}
                  type="button"
                  className={`task-cwd-chip ${cwd === w ? 'is-active' : ''}`}
                  onClick={() => setCwd(w)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div className="task-exec-flags">
            <label className="check-inline">
              <input
                type="checkbox"
                checked={allowEdits}
                onChange={(e) => setAllowEdits(e.target.checked)}
              />
              <span>Allow edits</span>
            </label>
            <label className="check-inline">
              <input
                type="checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
              />
              <span>Dry-run</span>
            </label>
          </div>
        </div>
      </form>

      <div className="kanban-grid">
        {COLUMNS.map((col) => {
          const items = tasks.filter((t) => t.status === col.id);
          return (
            <div key={col.id} className={`kanban-col is-${col.id}`}>
              <div className="kanban-col-head">
                <strong>{col.label}</strong>
                <span className="pill mini muted-pill">{items.length}</span>
              </div>
              <div className="kanban-cards scroller">
                {items.length === 0 && <p className="empty-hint">{col.hint}</p>}
                {items.map((task) => {
                  const palette = task.provider ? PROVIDER_COLORS[task.provider] : null;
                  const isBusy = busyTaskId === task.id || Boolean(task.running);
                  const canDoIt = Boolean(task.assigneeId || task.assigneeRole);
                  const isRevisingThis = revisingTaskId === task.id;

                  return (
                    <div
                      key={task.id}
                      className={`kanban-card prio-${task.priority} ${
                        task.running ? 'is-running' : ''
                      }`}
                    >
                      <div className="kanban-card-top">
                        <strong>{task.title}</strong>
                        <span className={`prio-tag prio-${task.priority}`}>{task.priority}</span>
                      </div>

                      {task.description && <p className="kanban-desc">{task.description}</p>}

                      {/* Backlog: inline Role / Agent assignment + Do It launch */}
                      {col.id === 'backlog' && (
                        <div className="kanban-backlog-controls">
                          <select
                            className="kanban-assign-select"
                            aria-label={`Assign role or agent for ${task.title}`}
                            value={getTaskSelectValue(task)}
                            onChange={(e) => void handleAssignOnCard(task, e.target.value)}
                          >
                            {renderAssigneeOptions()}
                          </select>
                          <div className="kanban-card-foot">
                            <button
                              type="button"
                              className="btn btn-primary btn-xs kanban-do-btn"
                              disabled={!canDoIt || isBusy}
                              title={
                                canDoIt
                                  ? `Have ${task.assigneeName || task.assigneeRole} pick up this task and move to Review when done`
                                  : 'Assign a role or agent above first'
                              }
                              onClick={() => void handleDoIt(task)}
                            >
                              {isBusy ? (
                                <Loader2 size={11} className="spin" />
                              ) : (
                                <Play size={11} />
                              )}
                              Do It
                            </button>
                            <button
                              type="button"
                              className="icon-btn-sm"
                              title="Delete task"
                              onClick={() => void roomApi.deleteTask(task.id)}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      )}

                      {/* In Progress: live running banner / error retry + Watch agent */}
                      {col.id === 'in_progress' && (
                        <>
                          {task.running ? (
                            <div className="kanban-running-pill">
                              <Loader2 size={11} className="spin" />
                              <span>
                                {task.assigneeName || 'Agent'} working
                                {task.revisionCount ? ` (Rev #${task.revisionCount})` : ''}…
                              </span>
                            </div>
                          ) : task.runError ? (
                            <div className="kanban-error-box">
                              <span>{task.runError}</span>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                disabled={isBusy}
                                onClick={() => void handleDoIt(task)}
                              >
                                <RotateCcw size={11} /> Retry
                              </button>
                            </div>
                          ) : null}

                          <div className="kanban-card-foot">
                            <span
                              className="pill mini"
                              style={
                                palette
                                  ? { color: palette.primary, borderColor: palette.primary }
                                  : undefined
                              }
                            >
                              {task.assigneeName || task.assigneeRole || 'Assigned'}
                            </span>
                            <div className="kanban-actions">
                              {task.assigneeId && onFocusAgent && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  title="Watch agent working at desk & view live output"
                                  onClick={() => onFocusAgent(task.assigneeId!)}
                                >
                                  <Eye size={11} /> Watch
                                </button>
                              )}
                              {!task.running && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  title="Move directly to Review"
                                  onClick={() =>
                                    void roomApi.updateTask(task.id, { status: 'review' })
                                  }
                                >
                                  Review
                                </button>
                              )}
                            </div>
                          </div>
                        </>
                      )}

                      {/* Review: inspect agent result, Revise with feedback, or Approve -> Done */}
                      {col.id === 'review' && (
                        <>
                          {task.resultSummary && (
                            <div className="kanban-result-box scroller">
                              <div className="kanban-result-head">
                                <span>Agent Result</span>
                                {Boolean(task.revisionCount) && (
                                  <span className="pill mini">Rev #{task.revisionCount}</span>
                                )}
                              </div>
                              <div className="kanban-result-body">
                                <ChatMessageBody text={task.resultSummary} />
                              </div>
                            </div>
                          )}

                          {isRevisingThis ? (
                            <form
                              className="kanban-revise-form"
                              onSubmit={(e) => void handleSendRevision(e, task)}
                            >
                              <textarea
                                rows={2}
                                value={revisionInput}
                                onChange={(e) => setRevisionInput(e.target.value)}
                                placeholder={`What should ${task.assigneeName || 'the agent'} revise or fix?`}
                                autoFocus
                              />
                              <div className="kanban-revise-actions">
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  onClick={() => {
                                    setRevisingTaskId(null);
                                    setRevisionInput('');
                                  }}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="submit"
                                  className="btn btn-primary btn-xs"
                                  disabled={!revisionInput.trim() || isBusy}
                                >
                                  {isBusy ? (
                                    <Loader2 size={11} className="spin" />
                                  ) : (
                                    <RotateCcw size={11} />
                                  )}
                                  Send Revision
                                </button>
                              </div>
                            </form>
                          ) : (
                            <div className="kanban-review-actions">
                              <div className="kanban-review-top">
                                <span
                                  className="pill mini"
                                  style={
                                    palette
                                      ? { color: palette.primary, borderColor: palette.primary }
                                      : undefined
                                  }
                                >
                                  {task.assigneeName || task.assigneeRole || 'Agent'}
                                </span>
                                {task.assigneeId && onFocusAgent && (
                                  <button
                                    type="button"
                                    className="icon-btn-sm"
                                    title="Open agent conversation"
                                    onClick={() => onFocusAgent(task.assigneeId!)}
                                  >
                                    <MessageSquare size={12} />
                                  </button>
                                )}
                              </div>
                              <div className="kanban-review-btns">
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setRevisingTaskId(task.id);
                                    setRevisionInput('');
                                  }}
                                >
                                  <RotateCcw size={11} /> Revise
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-xs kanban-approve-btn"
                                  disabled={isBusy}
                                  onClick={() => void handleApproveDone(task)}
                                >
                                  <CheckCircle2 size={11} /> Approve → Done
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      {/* Done: completed & approved summary */}
                      {col.id === 'done' && (
                        <>
                          {task.resultSummary && (
                            <p className="kanban-done-summary">{task.resultSummary}</p>
                          )}
                          <div className="kanban-card-foot">
                            <span className="kanban-done-pill">
                              <CheckCircle2 size={11} />
                              {task.assigneeName || task.assigneeRole || 'Completed'}
                            </span>
                            <button
                              type="button"
                              className="icon-btn-sm"
                              title="Delete task"
                              onClick={() => void roomApi.deleteTask(task.id)}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </ModalDialog>
  );
};
