import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  FolderGit2,
  GitBranch,
  Play,
  Search,
  Sparkles,
  UserCheck,
  Wrench,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  AgentTraceDetails,
  HistoricalContextDigest,
  HistoricalConversationSummary,
  SeniorSlot,
} from '../../shared/types';
import { roomApi } from '../api/roomClient';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import { ModalDialog } from './ModalDialog';

interface HistoricalRecallDrawerProps {
  open: boolean;
  initialSeniorSlot: SeniorSlot;
  agents: AgentSession[];
  onClose: () => void;
  onRecalled: (agent: AgentSession) => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

export const HistoricalRecallDrawer: React.FC<HistoricalRecallDrawerProps> = ({
  open,
  initialSeniorSlot,
  agents,
  onClose,
  onRecalled,
  onNotify,
}) => {
  const [seniorSlot, setSeniorSlot] = useState<SeniorSlot>(initialSeniorSlot);
  const [providerFilter, setProviderFilter] = useState<AgentProvider | 'all'>('all');
  const [query, setQuery] = useState('');
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<HistoricalConversationSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [selectedItem, setSelectedItem] = useState<HistoricalConversationSummary | null>(null);
  const [digest, setDigest] = useState<HistoricalContextDigest | null>(null);
  const [loadingDigest, setLoadingDigest] = useState(false);
  const [detailTab, setDetailTab] = useState<'digest' | 'trace'>('digest');
  const [trace, setTrace] = useState<AgentTraceDetails | null>(null);
  const [loadingTrace, setLoadingTrace] = useState(false);
  const [tracePromptOpen, setTracePromptOpen] = useState(false);
  const [traceToolsOpen, setTraceToolsOpen] = useState(true);
  const [targetTier, setTargetTier] = useState<2 | 3>(2);
  const [parentMiddleId, setParentMiddleId] = useState<string>('');
  const [prompt, setPrompt] = useState('');
  const [dryRun, setDryRun] = useState(false);
  const [deploying, setDeploying] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSeniorSlot(initialSeniorSlot);
    setProviderFilter(initialSeniorSlot === 'claude-main' ? 'claude' : 'gemini');
  }, [open, initialSeniorSlot]);

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    try {
      const res = await roomApi.listHistoricalConversations({
        q: query.trim() || undefined,
        provider: providerFilter,
        includeSubagents,
        limit: 30,
      });
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to search local history');
    } finally {
      setLoading(false);
    }
  }, [includeSubagents, onNotify, providerFilter, query]);

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      void fetchHistory();
    }, 180);
    return () => window.clearTimeout(t);
  }, [open, fetchHistory]);

  const loadHistoricalTraceFor = useCallback(async (item: HistoricalConversationSummary) => {
    setLoadingTrace(true);
    try {
      const res = await roomApi.getHistoricalTrace(item.provider, item.rawId);
      if (res.ok) setTrace(res.trace);
    } catch {
      // trace optional
    } finally {
      setLoadingTrace(false);
    }
  }, []);

  const handleSelectSession = async (item: HistoricalConversationSummary) => {
    setSelectedItem(item);
    setDigest(null);
    setTrace(null);
    setTracePromptOpen(false);
    setTraceToolsOpen(true);
    setLoadingDigest(true);
    const tracePromise =
      detailTab === 'trace' ? loadHistoricalTraceFor(item) : Promise.resolve();
    try {
      const [res] = await Promise.all([
        roomApi.getHistoricalSummary(item.provider, item.rawId),
        tracePromise,
      ]);
      if (res.ok) setDigest(res.digest);
    } catch {
      // summary optional
    } finally {
      setLoadingDigest(false);
    }
  };

  const handleSwitchDetailTab = async (tab: 'digest' | 'trace') => {
    setDetailTab(tab);
    if (tab === 'trace' && selectedItem && !trace && !loadingTrace) {
      await loadHistoricalTraceFor(selectedItem);
    }
  };

  const handleDeploy = async () => {
    if (!selectedItem || deploying) return;
    setDeploying(true);
    try {
      const seniorAgentId =
        agents.find((a) => a.hierarchy?.seniorSlot === seniorSlot)?.id || undefined;
      const res = await roomApi.resumeMiddleSession({
        provider: selectedItem.provider,
        rawId: selectedItem.rawId,
        prompt: prompt.trim() || undefined,
        cwd: selectedItem.cwd || undefined,
        assignedSeniorId: seniorAgentId,
        parentAgentId: targetTier === 3 && parentMiddleId ? parentMiddleId : seniorAgentId,
        targetTier,
        dryRun,
      });
      if (!res.ok || !res.agent) {
        onNotify('warn', res.detail || 'Could not recall session');
        return;
      }
      if (res.accountWarning) {
        onNotify('info', res.accountWarning);
      }
      onRecalled(res.agent);
      onClose();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to deploy recalled session');
    } finally {
      setDeploying(false);
    }
  };

  const middleOptions = agents.filter(
    (a) => a.hierarchy?.tier === 2 && a.id !== selectedItem?.id
  );

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      wide
      title={`Recall Local History (${seniorSlot === 'claude-main' ? 'Claude Main' : 'AGY Main'})`}
      subtitle="Account-agnostic local search & zero-token context digest"
    >
      <div className="recall-layout">
        <div className="recall-controls">
          <div className="recall-senior-tabs">
            {(['claude-main', 'agy-main'] as const).map((slot) => (
              <button
                key={slot}
                type="button"
                className={`filter-tab ${seniorSlot === slot ? 'is-active' : ''}`}
                onClick={() => {
                  setSeniorSlot(slot);
                  setProviderFilter(slot === 'claude-main' ? 'claude' : 'gemini');
                }}
              >
                <UserCheck size={12} />
                {slot === 'claude-main' ? 'Claude Main' : 'AGY Main'}
              </button>
            ))}
          </div>

          <div className="recall-search-row">
            <div className="search-box">
              <Search size={13} />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search all local sessions across accounts..."
                aria-label="Search historical conversations"
              />
            </div>
            <select
              className="recall-select"
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value as AgentProvider | 'all')}
            >
              <option value="all">All Engines</option>
              <option value="claude">Claude Code</option>
              <option value="gemini">Antigravity (AGY)</option>
              <option value="codex">Codex</option>
            </select>
            <label className="recall-checkbox">
              <input
                type="checkbox"
                checked={includeSubagents}
                onChange={(e) => setIncludeSubagents(e.target.checked)}
              />
              Subagents
            </label>
          </div>
        </div>

        <div className="recall-split">
          <div className="recall-list scroller">
            <div className="recall-list-meta">
              <span>{loading ? 'Searching local disk...' : `${total} local sessions found (0 quota)`}</span>
            </div>
            {items.map((item) => {
              const pal = PROVIDER_COLORS[item.provider];
              const isSel = selectedItem?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`recall-item ${isSel ? 'is-selected' : ''}`}
                  onClick={() => void handleSelectSession(item)}
                >
                  <div className="recall-item-top">
                    <span className="recall-provider-dot" style={{ background: pal.primary }} />
                    <strong className="recall-item-title">{item.title}</strong>
                    <span className="recall-item-time">
                      {new Date(item.updatedAt).toLocaleDateString()}
                    </span>
                  </div>
                  <p className="recall-item-preview">{item.preview}</p>
                  <div className="recall-item-foot">
                    <span className="record-repo-chip">
                      <FolderGit2 size={10} /> {item.repoName}
                    </span>
                    {item.subagentCount > 0 && (
                      <span className="org-sub-badge">
                        <GitBranch size={10} /> {item.subagentCount} sub
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="recall-detail scroller">
            {!selectedItem ? (
              <div className="empty-state">
                <Sparkles size={20} />
                <p>Select any local session</p>
                <span>
                  Reading and summarizing history uses zero LLM tokens and works across all signed-in accounts.
                </span>
              </div>
            ) : (
              <div className="recall-detail-body">
                <h4>{selectedItem.title}</h4>
                <div className="recall-detail-meta mono">
                  <span>{selectedItem.provider.toUpperCase()}</span>
                  <span>{selectedItem.rawId}</span>
                </div>
                <div className="recall-detail-tabs" role="tablist" aria-label="Historical inspection mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'digest'}
                    className={`inspector-tab ${detailTab === 'digest' ? 'is-active' : ''}`}
                    onClick={() => void handleSwitchDetailTab('digest')}
                  >
                    <Sparkles size={12} />
                    <span>Digest</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === 'trace'}
                    className={`inspector-tab ${detailTab === 'trace' ? 'is-active' : ''}`}
                    onClick={() => void handleSwitchDetailTab('trace')}
                  >
                    <Wrench size={12} />
                    <span>Steps &amp; Transcript</span>
                    {trace && trace.toolCalls.length > 0 && (
                      <span className="inspector-tab-count">{trace.toolCalls.length}</span>
                    )}
                  </button>
                </div>

                {detailTab === 'digest' ? (
                  <div className="recall-digest-box">
                    <div className="recall-digest-head">
                      <strong>Extractive Local Context (0 Tokens)</strong>
                    </div>
                    {loadingDigest ? (
                      <p className="muted">Extracting prompts &amp; child subagent summaries...</p>
                    ) : (
                      <pre className="recall-digest-pre">
                        {digest?.digestMarkdown || selectedItem.preview}
                      </pre>
                    )}
                  </div>
                ) : (
                  <div className="recall-trace-panel">
                    {loadingTrace ? (
                      <p className="muted">Loading local tool call steps and transcript...</p>
                    ) : !trace ? (
                      <p className="muted">No local trace file found for this session.</p>
                    ) : (
                      <>
                        <div className="trace-metrics-row">
                          <span>{trace.model || 'Default'}</span>
                          {trace.durationMs ? (
                            <>
                              <span>·</span>
                              <span>
                                {Math.round(trace.durationMs / 1000) >= 60
                                  ? `${Math.floor(Math.round(trace.durationMs / 1000) / 60)}m ${Math.round(trace.durationMs / 1000) % 60}s`
                                  : `${Math.max(1, Math.round(trace.durationMs / 1000))}s`}
                              </span>
                            </>
                          ) : null}
                          {trace.totalTokens ? (
                            <>
                              <span>·</span>
                              <span>
                                {trace.totalTokens >= 1000
                                  ? `${(trace.totalTokens / 1000).toFixed(1)}k tokens`
                                  : `${trace.totalTokens} tokens`}
                              </span>
                            </>
                          ) : null}
                        </div>

                        {trace.initialPrompt && (
                          <div className="trace-collapsible">
                            <button
                              type="button"
                              className="trace-collapse-btn"
                              onClick={() => setTracePromptOpen((v) => !v)}
                            >
                              {tracePromptOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              <span>Prompt</span>
                            </button>
                            {tracePromptOpen && (
                              <pre className="recall-digest-pre">{trace.initialPrompt}</pre>
                            )}
                          </div>
                        )}

                        <div className="trace-collapsible">
                          <button
                            type="button"
                            className="trace-collapse-btn"
                            onClick={() => setTraceToolsOpen((v) => !v)}
                          >
                            {traceToolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            <span>Tool calls ({trace.toolCalls.length})</span>
                          </button>
                          {traceToolsOpen && (
                            <div className="trace-tool-list">
                              {trace.toolCalls.length === 0 ? (
                                <div className="trace-empty-tools">No tool calls recorded.</div>
                              ) : (
                                trace.toolCalls.map((tc) => (
                                  <div key={tc.id} className="trace-tool-row is-static">
                                    <span className={`trace-tool-status is-${tc.status || 'done'}`} />
                                    <strong className="trace-tool-name">{tc.toolName}</strong>
                                    <span className="trace-tool-summary" title={tc.summary}>
                                      {tc.summary}
                                    </span>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>

                        <div className="trace-collapsible">
                          <div className="trace-collapse-head-static">
                            <FileText size={13} />
                            <span>Transcript ({trace.transcript.length})</span>
                          </div>
                          <div className="recall-transcript-list">
                            {trace.transcript.map((entry) => (
                              <div key={entry.id} className="recall-transcript-entry">
                                <span className="recall-transcript-label">{entry.label}</span>
                                <span className="recall-transcript-text">{entry.text}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}

                <div className="recall-assign-box">
                  <label className="recall-field-label">Assign Floor Tier</label>
                  <div className="recall-tier-radios">
                    <label>
                      <input
                        type="radio"
                        name="recallTier"
                        checked={targetTier === 2}
                        onChange={() => setTargetTier(2)}
                      />
                      Tier 2 · Middle Specialist
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="recallTier"
                        checked={targetTier === 3}
                        onChange={() => setTargetTier(3)}
                      />
                      Tier 3 · Junior Subagent
                    </label>
                  </div>

                  {targetTier === 3 && middleOptions.length > 0 && (
                    <select
                      className="recall-select"
                      value={parentMiddleId}
                      onChange={(e) => setParentMiddleId(e.target.value)}
                    >
                      <option value="">Attach directly under {seniorSlot}</option>
                      {middleOptions.map((m) => (
                        <option key={m.id} value={m.id}>
                          Under Middle: {m.name} ({m.repoName})
                        </option>
                      ))}
                    </select>
                  )}

                  <textarea
                    className="recall-prompt-input"
                    rows={3}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Optional follow-up directive (leave empty to attach to floor in standby with 0 quota)..."
                  />

                  <div className="recall-deploy-row">
                    <label className="recall-checkbox">
                      <input
                        type="checkbox"
                        checked={dryRun}
                        onChange={(e) => setDryRun(e.target.checked)}
                      />
                      Dry-run
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={deploying}
                      onClick={() => void handleDeploy()}
                    >
                      <Play size={13} />
                      {deploying ? 'Deploying...' : 'Recall & Deploy to Floor'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};
