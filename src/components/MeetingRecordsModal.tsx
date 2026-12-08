import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Download,
  FileText,
  FolderGit2,
  ListPlus,
  Loader2,
  MessageSquare,
  RotateCcw,
  Search,
  Trash2,
  Users,
} from 'lucide-react';
import type { MeetingSession } from '../../shared/types';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import { roomApi } from '../api/roomClient';
import { ChatMessageBody } from './ChatMessageBody';
import { ModalDialog } from './ModalDialog';

interface MeetingRecordsModalProps {
  open: boolean;
  records: MeetingSession[];
  initialRecordId?: string | null;
  hasActiveMeeting?: boolean;
  resumingMeetingId?: string | null;
  onResumeMeeting?: (meetingId: string) => void;
  onOpenTasks?: () => void;
  onNotify?: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
  onClose: () => void;
}

function buildMeetingMarkdown(rec: MeetingSession): string {
  const lines: string[] = [
    `# ${rec.topic}`,
    '',
    `- **Date**: ${new Date(rec.endedAt || rec.startedAt).toLocaleString()}`,
    rec.repoName ? `- **Workspace**: \`${rec.repoName}\`${rec.cwd ? ` (\`${rec.cwd}\`)` : ''}` : '',
    rec.participantSummary?.length
      ? `- **Participants**: GM (Host), ${rec.participantSummary
          .map((p) => `${p.name} (${p.role} · ${p.provider})`)
          .join(', ')}`
      : '',
    '',
    '## Conclusion',
    '',
    rec.conclusion?.trim() || '_No conclusion summary recorded._',
    '',
    '## Transcript',
    '',
  ];

  for (const msg of rec.messages || []) {
    if (msg.senderId === 'system') continue;
    const tag = [msg.role, msg.round ? `R${msg.round}` : '', msg.executionStep ? `Step ${msg.executionStep.index}/${msg.executionStep.total}` : '']
      .filter(Boolean)
      .join(' · ');
    lines.push(`### ${msg.senderName}${tag ? ` (${tag})` : ''}`);
    lines.push('');
    lines.push(stripRoundPrefix(msg.content));
    lines.push('');
  }

  return lines.filter((l, idx) => !(l === '' && lines[idx - 1] === '')).join('\n');
}

function extractActionItems(rec: MeetingSession): Array<{ title: string; description: string }> {
  const items: Array<{ title: string; description: string }> = [];
  const conclusion = rec.conclusion || '';
  for (const rawLine of conclusion.split('\n')) {
    const line = rawLine.trim();
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (!bullet) continue;
    const text = bullet[1].replace(/\*\*/g, '').trim();
    if (text.length < 6) continue;
    if (/^(topic|date|workspace|participants|mode):/i.test(text)) continue;
    items.push({
      title: text.length > 96 ? `${text.slice(0, 93).trimEnd()}…` : text,
      description: `From meeting "${rec.topic}" (${rec.repoName || 'workspace'}): ${text}`,
    });
    if (items.length >= 6) break;
  }

  if (items.length === 0 && rec.participantSummary?.length) {
    for (const p of rec.participantSummary.slice(0, 5)) {
      const lastMsg = [...(rec.messages || [])]
        .reverse()
        .find((m) => m.senderName === p.name && m.senderId !== 'system' && m.kind !== 'pass');
      const snippet = lastMsg
        ? stripRoundPrefix(lastMsg.content).replace(/\s+/g, ' ').trim().slice(0, 140)
        : `Follow up on "${rec.topic}" as ${p.role}`;
      items.push({
        title: `[${p.role}] ${rec.topic}`.slice(0, 96),
        description: `${p.name} (${p.role}): ${snippet}`,
      });
    }
  }

  if (items.length === 0) {
    items.push({
      title: `Follow up: ${rec.topic}`.slice(0, 96),
      description: `Action item created from concluded meeting "${rec.topic}".`,
    });
  }

  return items;
}

function stripRoundPrefix(text: string): string {
  return text.replace(/^\s*\[Round(?:table)?\s*#\d+(?:\s+Dry-Run)?\]\s*/i, '');
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase() || 'AI';
}

export const MeetingRecordsModal: React.FC<MeetingRecordsModalProps> = ({
  open,
  records,
  initialRecordId,
  hasActiveMeeting = false,
  resumingMeetingId = null,
  onResumeMeeting,
  onOpenTasks,
  onNotify,
  onClose,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewTab, setViewTab] = useState<'chat' | 'notes'>('chat');
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedMd, setCopiedMd] = useState(false);
  const [creatingTasks, setCreatingTasks] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return records;
    return records.filter((rec) => {
      const participants = (rec.participantSummary || [])
        .map((p) => `${p.name} ${p.role}`)
        .join(' ')
        .toLowerCase();
      return (
        rec.topic.toLowerCase().includes(q) ||
        (rec.repoName || '').toLowerCase().includes(q) ||
        (rec.conclusion || '').toLowerCase().includes(q) ||
        participants.includes(q)
      );
    });
  }, [records, searchQuery]);

  const handleDeleteRecord = async (e: React.MouseEvent, rec: MeetingSession) => {
    e.stopPropagation();
    if (deletingId) return;
    setDeletingId(rec.id);
    try {
      await roomApi.deleteMeetingRecord(rec.id);
      onNotify?.('info', `Deleted meeting chat "${rec.topic}"`);
    } catch {
      onNotify?.('error', 'Could not delete meeting chat');
    } finally {
      setDeletingId(null);
    }
  };

  useEffect(() => {
    if (!open || records.length === 0) return;
    if (initialRecordId && records.some((r) => r.id === initialRecordId)) {
      setSelectedId(initialRecordId);
      setViewTab('chat');
      return;
    }
    if (!selectedId || !records.some((r) => r.id === selectedId)) {
      setSelectedId(records[0].id);
    }
  }, [open, records, initialRecordId, selectedId]);

  const activeRecord = records.find((r) => r.id === selectedId) || records[0] || null;
  const isResumingThis = Boolean(activeRecord && resumingMeetingId === activeRecord.id);

  const knownMentionNames = useMemo(() => {
    if (!activeRecord) return ['GM'];
    const names = new Set<string>(['GM']);
    for (const p of activeRecord.participantSummary || []) {
      if (p.name) names.add(p.name);
    }
    for (const m of activeRecord.messages || []) {
      if (m.senderId !== 'system' && m.senderName) names.add(m.senderName);
    }
    return Array.from(names);
  }, [activeRecord]);

  const chatMessageCount = useMemo(() => {
    if (!activeRecord) return 0;
    return (activeRecord.messages || []).filter((m) => m.senderId !== 'system').length;
  }, [activeRecord]);

  const handleCopyMarkdown = async () => {
    if (!activeRecord) return;
    try {
      await navigator.clipboard.writeText(buildMeetingMarkdown(activeRecord));
      setCopiedMd(true);
      onNotify?.('success', 'Meeting note copied as Markdown.');
      window.setTimeout(() => setCopiedMd(false), 1800);
    } catch {
      onNotify?.('error', 'Could not copy to clipboard.');
    }
  };

  const handleDownloadMarkdown = () => {
    if (!activeRecord) return;
    const md = buildMeetingMarkdown(activeRecord);
    const slug =
      activeRecord.topic
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48) || 'meeting-note';
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onNotify?.('success', `Downloaded ${slug}.md`);
  };

  const handleCreateSprintTasks = async () => {
    if (!activeRecord || creatingTasks) return;
    setCreatingTasks(true);
    try {
      const items = extractActionItems(activeRecord);
      for (const item of items) {
        await roomApi.createTask({
          title: item.title,
          description: item.description,
          priority: 'medium',
          status: 'backlog',
        });
      }
      onNotify?.(
        'success',
        `Created ${items.length} sprint task${items.length === 1 ? '' : 's'} on the Task Board.`
      );
      onOpenTasks?.();
    } catch (err) {
      onNotify?.('error', err instanceof Error ? err.message : 'Failed to create sprint tasks');
    } finally {
      setCreatingTasks(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      wide
      title="Meeting Chat History"
      subtitle="Concluded group meeting conversations — read full threads or gather participants back into the Meeting Room to follow up"
      onClose={onClose}
    >
      {records.length === 0 ? (
        <div className="empty-state">
          <p>No concluded meetings yet</p>
          <span>
            When you end a meeting, its full group conversation and conclusion summary are stored
            here and in the left sidebar.
          </span>
        </div>
      ) : (
        <div className="records-layout">
          {/* Left Group Chats Sidebar */}
          <aside className="records-sidebar" aria-label="Group meeting chats">
            <div className="records-sidebar-head">
              <div className="records-search-wrap">
                <Search size={12} />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search group chats…"
                  aria-label="Search meeting chats"
                />
              </div>
              <span className="records-count-pill">{filteredRecords.length}</span>
            </div>

            <div className="records-list scroller">
              {filteredRecords.length === 0 ? (
                <div className="records-empty-filter">No matching chats</div>
              ) : (
                filteredRecords.map((rec) => {
                  const isSelected = rec.id === activeRecord?.id;
                  const nonSys = (rec.messages || []).filter((m) => m.senderId !== 'system');
                  const msgCount = nonSys.length;
                  const lastMsg = nonSys[nonSys.length - 1];
                  const rawPreview = lastMsg
                    ? `${lastMsg.senderName}: ${stripRoundPrefix(lastMsg.content)}`
                    : rec.conclusion || rec.agenda || 'Ended meeting';
                  const preview = rawPreview.replace(/\s+/g, ' ').trim();
                  const squad = (rec.participantSummary || []).slice(0, 3);
                  const timeStr = rec.endedAt
                    ? new Date(rec.endedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : '';

                  return (
                    <div
                      key={rec.id}
                      role="button"
                      tabIndex={0}
                      className={`record-item ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => {
                        setSelectedId(rec.id);
                        setViewTab('chat');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedId(rec.id);
                          setViewTab('chat');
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
                          <span className="record-mini-avatar" style={{ background: '#d4a146' }}>
                            GM
                          </span>
                        )}
                      </div>

                      <div className="record-item-body">
                        <div className="record-item-top">
                          <strong className="record-title">{rec.topic}</strong>
                          <time className="record-time">{timeStr}</time>
                        </div>
                        <p className="record-preview">{preview}</p>
                        <div className="record-meta">
                          <span className="record-repo-chip">{rec.repoName || 'workspace'}</span>
                          <span className="record-msg-count">{msgCount} msgs</span>
                          <button
                            type="button"
                            className="record-delete-btn"
                            disabled={deletingId === rec.id}
                            title={`Delete "${rec.topic}"`}
                            aria-label={`Delete meeting chat ${rec.topic}`}
                            onClick={(e) => void handleDeleteRecord(e, rec)}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right Conversation Column (matching live Group Meeting Chat format) */}
          {activeRecord && (
            <div className="record-chat-shell">
              {/* Compact Header + Tabs */}
              <div className="record-chat-header">
                <div className="record-detail-top">
                  <div className="record-title-block">
                    <h2>{activeRecord.topic}</h2>
                    <div className="record-inline-facts">
                      <span>
                        <Clock size={11} />
                        {activeRecord.endedAt
                          ? new Date(activeRecord.endedAt).toLocaleString([], {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : activeRecord.startedAt}
                      </span>
                      {activeRecord.repoName && (
                        <>
                          <span>·</span>
                          <span className="mono">
                            <FolderGit2 size={11} />
                            {activeRecord.repoName}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="record-view-tabs" role="tablist" aria-label="Meeting record view">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewTab === 'chat'}
                      className={`record-view-tab ${viewTab === 'chat' ? 'is-active' : ''}`}
                      onClick={() => setViewTab('chat')}
                    >
                      <MessageSquare size={12} />
                      Conversation
                      <span>{chatMessageCount}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewTab === 'notes'}
                      className={`record-view-tab ${viewTab === 'notes' ? 'is-active' : ''}`}
                      onClick={() => setViewTab('notes')}
                    >
                      <FileText size={12} />
                      Conclusion
                    </button>
                  </div>
                </div>

                <div className="record-participants">
                  <Users size={11} />
                  <span className="pill mini">
                    <span className="dot" style={{ background: '#d4a146' }} />
                    GM (Host)
                  </span>
                  {(activeRecord.participantSummary || []).map((p, idx) => {
                    const pal = PROVIDER_COLORS[p.provider];
                    return (
                      <span key={`${p.name}-${idx}`} className="pill mini">
                        <span className="dot" style={{ background: pal.primary }} />
                        {p.name} · {p.role}
                      </span>
                    );
                  })}
                </div>
              </div>

              {/* Primary Group Conversation Feed */}
              {viewTab === 'chat' ? (
                <div className="claw-chat-feed scroller" aria-label="Archived meeting conversation">
                  {activeRecord.messages.map((msg) => {
                    if (msg.senderId === 'system') {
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
                    if (msg.kind === 'pass') {
                      return (
                        <div key={msg.id} className="chat-pass-row">
                          <Check size={12} />
                          <strong>{msg.senderName}</strong>
                          <span>agreed with the discussion — no extra edits.</span>
                          <time>
                            {new Date(msg.timestamp).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </time>
                        </div>
                      );
                    }

                    const isUser = msg.senderId === 'user';
                    const palette = msg.provider ? PROVIDER_COLORS[msg.provider] : null;
                    return (
                      <article
                        key={msg.id}
                        className={`claw-msg ${isUser ? 'is-gm' : 'is-agent'}`}
                      >
                        <div
                          className="chat-avatar"
                          style={
                            isUser
                              ? {
                                  background: '#d4a146',
                                  color: '#111112',
                                  borderColor: 'transparent',
                                }
                              : palette
                                ? {
                                    background: palette.primary,
                                    color: '#111112',
                                    borderColor: 'transparent',
                                  }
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
                              mentionNames={knownMentionNames}
                            />
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="record-notes-pane scroller">
                  <div className="record-export-bar">
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => void handleCopyMarkdown()}
                    >
                      {copiedMd ? <Check size={12} /> : <Copy size={12} />}
                      {copiedMd ? 'Copied' : 'Copy Markdown'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={handleDownloadMarkdown}
                    >
                      <Download size={12} />
                      Download .md
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      disabled={creatingTasks}
                      onClick={() => void handleCreateSprintTasks()}
                    >
                      {creatingTasks ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <ListPlus size={12} />
                      )}
                      {creatingTasks ? 'Creating Tasks…' : 'Send Action Items to Tasks'}
                    </button>
                  </div>
                  <section className="record-section">
                    <h3 className="section-heading">Conclusion Summary</h3>
                    <div className="conclusion-box">
                      <ChatMessageBody
                        text={activeRecord.conclusion || 'No conclusion summary recorded.'}
                        mentionNames={knownMentionNames}
                      />
                    </div>
                  </section>
                  {activeRecord.noteFilePath && (
                    <div className="record-note-path mono">
                      <FileText size={12} />
                      Saved Markdown note: {activeRecord.noteFilePath.replace(/^.*\/data\//, 'data/')}
                    </div>
                  )}
                </div>
              )}

              {/* Bottom Archived Banner with One-Click Gather & Resume */}
              {onResumeMeeting && (
                <div className="record-resume-bar">
                  <div className="record-resume-copy">
                    <strong>Ended meeting</strong>
                    <span>Gather participants back to the table to follow up with full context.</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={hasActiveMeeting || Boolean(resumingMeetingId)}
                    title={
                      hasActiveMeeting
                        ? 'End the current active meeting first before resuming another'
                        : 'Gather these participants back to the Meeting Room and continue chatting'
                    }
                    onClick={() => onResumeMeeting(activeRecord.id)}
                  >
                    {isResumingThis ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <RotateCcw size={13} />
                    )}
                    {isResumingThis ? 'Gathering…' : 'Gather & Resume Chat'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </ModalDialog>
  );
};
