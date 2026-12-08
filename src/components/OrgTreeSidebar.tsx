import React, { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Crown,
  GitBranch,
  History,
  Pencil,
  Pin,
  Users,
  X,
} from 'lucide-react';
import type { AgentSession, PinnedSeniorBinding, SeniorSlot } from '../../shared/types';
import { PROVIDER_COLORS, STATUS_COLORS } from '../scene/roomLayout';

interface OrgTreeSidebarProps {
  agents: AgentSession[];
  pinnedSeniors: Partial<Record<SeniorSlot, PinnedSeniorBinding>>;
  directorName?: string;
  selectedAgentId: string | null;
  squadFilter: string;
  linksMode: 'selected' | 'all' | 'off';
  search: string;
  onSelectAgent: (agentId: string) => void;
  onFocusDirector: () => void;
  onRenameDirector?: (name: string) => Promise<void> | void;
  onFocusSquad: (seniorId: string) => void;
  onPinSenior: (slot: SeniorSlot) => void;
  onOpenRecall: (slot: SeniorSlot) => void;
  onChangeSquadFilter: (filter: string) => void;
  onChangeLinksMode: (mode: 'selected' | 'all' | 'off') => void;
}

const SENIOR_SLOTS: Array<{ slot: SeniorSlot; label: string; provider: 'claude' | 'gemini'; color: string }> = [
  { slot: 'claude-main', label: 'Claude Main', provider: 'claude', color: '#d97757' },
  { slot: 'agy-main', label: 'AGY Main', provider: 'gemini', color: '#6b95e8' },
];

export const OrgTreeSidebar: React.FC<OrgTreeSidebarProps> = ({
  agents,
  pinnedSeniors,
  directorName = 'Director',
  selectedAgentId,
  squadFilter,
  linksMode,
  search,
  onSelectAgent,
  onFocusDirector,
  onRenameDirector,
  onFocusSquad,
  onPinSenior,
  onOpenRecall,
  onChangeSquadFilter,
  onChangeLinksMode,
}) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [editingDirector, setEditingDirector] = useState(false);
  const [directorDraft, setDirectorDraft] = useState(directorName);
  const q = search.trim().toLowerCase();

  const submitDirectorRename = async () => {
    const clean = directorDraft.trim();
    setEditingDirector(false);
    if (clean && clean !== directorName && onRenameDirector) {
      await onRenameDirector(clean);
    }
  };

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const { seniorNodes, unassignedMiddle, juniorsByParent } = useMemo(() => {
    const juniorsMap = new Map<string, AgentSession[]>();
    const middleList: AgentSession[] = [];
    const seniorAgentsBySlot = new Map<SeniorSlot, AgentSession>();

    for (const a of agents) {
      if (a.isPinnedSenior || a.hierarchy?.tier === 1) {
        const slot = a.hierarchy?.seniorSlot || (a.provider === 'claude' ? 'claude-main' : 'agy-main');
        seniorAgentsBySlot.set(slot, a);
      } else if (a.isSubagent || a.hierarchy?.tier === 3) {
        const pid = a.parentAgentId || a.hierarchy?.parentAgentId || '__unassigned__';
        const arr = juniorsMap.get(pid) || [];
        arr.push(a);
        juniorsMap.set(pid, arr);
      } else {
        middleList.push(a);
      }
    }

    const matchesSearch = (a: AgentSession) => {
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.repoName.toLowerCase().includes(q) ||
        a.currentTask.toLowerCase().includes(q) ||
        (a.subagentType || '').toLowerCase().includes(q)
      );
    };

    const assignedMiddleIds = new Set<string>();
    const seniors = SENIOR_SLOTS.map((meta) => {
      const binding = pinnedSeniors[meta.slot];
      const agent =
        (binding && agents.find((a) => a.id === binding.agentId)) ||
        seniorAgentsBySlot.get(meta.slot);
      const seniorKey = agent?.id || `senior-${meta.slot}`;

      const children = middleList.filter((m) => {
        const belongs =
          m.parentAgentId === seniorKey ||
          m.hierarchy?.assignedSeniorId === seniorKey ||
          m.hierarchy?.rootSeniorId === seniorKey ||
          m.provider === meta.provider;
        if (!belongs) return false;
        const jChildren = juniorsMap.get(m.id) || [];
        return matchesSearch(m) || jChildren.some(matchesSearch);
      });
      for (const ch of children) assignedMiddleIds.add(ch.id);

      const directJuniors = (juniorsMap.get(seniorKey) || []).filter(matchesSearch);
      return {
        ...meta,
        binding,
        agent,
        seniorKey,
        middleChildren: children,
        directJuniors,
      };
    });

    const unassigned = middleList.filter((m) => {
      if (assignedMiddleIds.has(m.id)) return false;
      const jChildren = juniorsMap.get(m.id) || [];
      return matchesSearch(m) || jChildren.some(matchesSearch);
    });

    return { seniorNodes: seniors, unassignedMiddle: unassigned, juniorsByParent: juniorsMap };
  }, [agents, pinnedSeniors, q]);

  const activeWorkingCount = agents.filter((a) => a.status === 'working').length;
  const waitingCount = agents.filter((a) => a.status === 'waiting').length;

  const renderJuniorRow = (junior: AgentSession) => {
    const isSel = junior.id === selectedAgentId;
    const statusColor = STATUS_COLORS[junior.status] || '#71717a';
    return (
      <div
        key={junior.id}
        className={`org-tree-node org-tier-3 ${isSel ? 'is-selected' : ''}`}
        onClick={() => onSelectAgent(junior.id)}
      >
        <GitBranch size={11} className="org-tree-branch-icon" />
        <span className="org-status-dot" style={{ background: statusColor }} />
        <span className="org-node-name">{junior.name}</span>
        {junior.subagentType && <span className="org-node-tag">{junior.subagentType}</span>}
      </div>
    );
  };

  const renderMiddleBranch = (middle: AgentSession) => {
    const isSel = middle.id === selectedAgentId;
    const statusColor = STATUS_COLORS[middle.status] || '#71717a';
    const children = juniorsByParent.get(middle.id) || [];
    const isCollapsed = Boolean(collapsed[middle.id]);
    const palette = PROVIDER_COLORS[middle.provider];

    return (
      <div key={middle.id} className="org-tree-branch">
        <div
          className={`org-tree-node org-tier-2 ${isSel ? 'is-selected' : ''}`}
          style={{ borderLeftColor: palette.primary }}
          onClick={() => onSelectAgent(middle.id)}
        >
          {children.length > 0 ? (
            <button
              type="button"
              className="org-collapse-btn"
              aria-label={isCollapsed ? 'Expand subagents' : 'Collapse subagents'}
              onClick={(e) => {
                e.stopPropagation();
                toggleCollapse(middle.id);
              }}
            >
              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : (
            <span className="org-collapse-spacer" />
          )}
          <span className="org-status-dot" style={{ background: statusColor }} />
          <div className="org-node-main">
            <div className="org-node-top">
              <span className="org-node-name">{middle.name}</span>
              {children.length > 0 && (
                <span className="org-sub-badge">{children.length} sub</span>
              )}
            </div>
            <span className="org-node-sub">{middle.repoName}</span>
          </div>
        </div>
        {!isCollapsed && children.length > 0 && (
          <div className="org-tree-children">{children.map(renderJuniorRow)}</div>
        )}
      </div>
    );
  };

  return (
    <div className="org-tree-wrap">
      <div className="org-filter-bar">
        <div className="org-squad-chips">
          {[
            { id: 'all', label: 'All' },
            { id: 'claude-main', label: 'Claude' },
            { id: 'agy-main', label: 'AGY' },
          ].map((chip) => (
            <button
              key={chip.id}
              type="button"
              className={`org-chip ${squadFilter === chip.id ? 'is-active' : ''}`}
              onClick={() => onChangeSquadFilter(chip.id)}
            >
              {chip.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="org-links-toggle"
          title="Cycle 3D hierarchy tether lines (Selected / All / Off)"
          onClick={() =>
            onChangeLinksMode(
              linksMode === 'selected' ? 'all' : linksMode === 'all' ? 'off' : 'selected'
            )
          }
        >
          Links: {linksMode}
        </button>
      </div>

      <div className="org-tree-scroll scroller">
        {/* Tier 0: Director */}
        <div
          className="org-tree-node org-tier-0"
          onClick={() => {
            if (!editingDirector) onFocusDirector();
          }}
        >
          <Crown size={14} className="org-director-icon" />
          <div className="org-node-main">
            <div className="org-node-top">
              {editingDirector ? (
                <div
                  className="director-edit-row"
                  onClick={(e) => e.stopPropagation()}
                >
                  <input
                    type="text"
                    className="director-edit-input"
                    value={directorDraft}
                    maxLength={40}
                    autoFocus
                    aria-label="Director display name"
                    onChange={(e) => setDirectorDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void submitDirectorRename();
                      } else if (e.key === 'Escape') {
                        setEditingDirector(false);
                        setDirectorDraft(directorName);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="org-mini-btn"
                    aria-label="Save director name"
                    onClick={() => void submitDirectorRename()}
                  >
                    <Check size={11} />
                  </button>
                  <button
                    type="button"
                    className="org-mini-btn"
                    aria-label="Cancel rename"
                    onClick={() => {
                      setEditingDirector(false);
                      setDirectorDraft(directorName);
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              ) : (
                <>
                  <span className="org-node-name">{directorName} · Director</span>
                  {onRenameDirector && (
                    <button
                      type="button"
                      className="org-mini-btn director-rename-trigger"
                      aria-label="Rename director"
                      title="Rename director display name"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDirectorDraft(directorName);
                        setEditingDirector(true);
                      }}
                    >
                      <Pencil size={10} />
                    </button>
                  )}
                  <span className="org-sub-badge">{activeWorkingCount} active</span>
                </>
              )}
            </div>
            <span className="org-node-sub">
              {waitingCount > 0 ? `${waitingCount} waiting for review` : 'Floor Oversight'}
            </span>
          </div>
        </div>

        {/* Tier 1: Two Pinned Senior Coordinators */}
        {seniorNodes.map((sn) => {
          const isCollapsed = Boolean(collapsed[sn.slot]);
          const isSelected = Boolean(sn.agent && sn.agent.id === selectedAgentId);
          const statusColor = sn.agent ? STATUS_COLORS[sn.agent.status] || '#71717a' : '#52525b';
          return (
            <div key={sn.slot} className="org-senior-group">
              <div
                className={`org-tree-node org-tier-1 ${isSelected ? 'is-selected' : ''}`}
                style={{ borderLeftColor: sn.color }}
                onClick={() => {
                  if (sn.agent) onSelectAgent(sn.agent.id);
                  else onPinSenior(sn.slot);
                }}
              >
                <button
                  type="button"
                  className="org-collapse-btn"
                  aria-label={isCollapsed ? 'Expand squad' : 'Collapse squad'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleCollapse(sn.slot);
                  }}
                >
                  {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                </button>
                <span className="org-status-dot" style={{ background: statusColor }} />
                <div className="org-node-main">
                  <div className="org-node-top">
                    <span className="org-node-name">{sn.label}</span>
                    <span className="org-tier-pill">SR</span>
                  </div>
                  <span className="org-node-sub">
                    {sn.agent ? `${sn.middleChildren.length} middle` : 'Click Pin to activate'}
                  </span>
                </div>
                <div className="org-senior-actions">
                  {!sn.agent && (
                    <button
                      type="button"
                      className="org-mini-btn"
                      title={`Pin ${sn.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onPinSenior(sn.slot);
                      }}
                    >
                      <Pin size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="org-mini-btn"
                    title={`Recall historical sessions for ${sn.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenRecall(sn.slot);
                    }}
                  >
                    <History size={11} />
                  </button>
                  <button
                    type="button"
                    className="org-mini-btn"
                    title={`Focus ${sn.label} squad in 3D`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onFocusSquad(sn.seniorKey);
                    }}
                  >
                    <Crosshair size={11} />
                  </button>
                </div>
              </div>

              {!isCollapsed && (
                <div className="org-tree-children">
                  {sn.middleChildren.map(renderMiddleBranch)}
                  {sn.directJuniors.map(renderJuniorRow)}
                </div>
              )}
            </div>
          );
        })}

        {/* Unassigned / Codex Floor */}
        {unassignedMiddle.length > 0 && (
          <div className="org-senior-group">
            <div className="org-tree-section-label">
              <Users size={11} />
              <span>Unassigned / Other ({unassignedMiddle.length})</span>
            </div>
            <div className="org-tree-children">{unassignedMiddle.map(renderMiddleBranch)}</div>
          </div>
        )}
      </div>
    </div>
  );
};
