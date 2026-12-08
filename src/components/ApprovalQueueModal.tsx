import React, { useState } from 'react';
import {
  Check,
  FolderGit2,
  GitBranch,
  KeyRound,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  PendingOrchestrationApproval,
  SafetyPolicySnapshot,
} from '../../shared/types';
import { roomApi } from '../api/roomClient';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import { ModalDialog } from './ModalDialog';

interface ApprovalQueueModalProps {
  open: boolean;
  pendingApprovals: PendingOrchestrationApproval[];
  safetyPolicy?: SafetyPolicySnapshot;
  onClose: () => void;
  onApprovedAgent?: (agent: AgentSession) => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

export const ApprovalQueueModal: React.FC<ApprovalQueueModalProps> = ({
  open,
  pendingApprovals,
  safetyPolicy,
  onClose,
  onApprovedAgent,
  onNotify,
}) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [resettingProvider, setResettingProvider] = useState<AgentProvider | null>(null);

  const handleApprove = async (item: PendingOrchestrationApproval) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const res = await roomApi.approveOrchestration(item.id);
      if (res.ok) {
        onNotify('success', res.detail);
        if (res.agent) onApprovedAgent?.(res.agent);
      } else {
        onNotify('warn', res.detail || 'Blocked by safety policy guard');
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Approval dispatch failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (item: PendingOrchestrationApproval) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await roomApi.rejectOrchestration(item.id);
      onNotify('info', `Rejected proposed ${item.action} from ${item.seniorName}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Reject failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleResetBreaker = async (provider: AgentProvider) => {
    if (resettingProvider) return;
    setResettingProvider(provider);
    try {
      await roomApi.resetSafetyBreaker(provider);
      onNotify('info', `Reset safety breaker for ${provider}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to reset safety breaker');
    } finally {
      setResettingProvider(null);
    }
  };

  const providerList: AgentProvider[] = ['claude', 'gemini', 'codex'];

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      wide
      title="Safe Invocation & Approval Queue"
      subtitle="Account ban protection: human approval required before Senior agents launch child CLIs"
    >
      <div className="approval-modal-body">
        {safetyPolicy && (
          <div className="safety-provider-grid">
            {providerList.map((prov) => {
              const st = safetyPolicy.providers[prov];
              const pal = PROVIDER_COLORS[prov];
              const isApiKey = st.authMode === 'api_key';
              return (
                <div
                  key={prov}
                  className={`safety-provider-card ${st.circuitOpen ? 'is-breaker-open' : ''}`}
                >
                  <div className="safety-card-top">
                    <span className="recall-provider-dot" style={{ background: pal.primary }} />
                    <strong>{pal.label}</strong>
                    <span className={`safety-auth-chip ${isApiKey ? 'is-api' : 'is-oauth'}`}>
                      {isApiKey ? <KeyRound size={10} /> : <UserCheck size={10} />}
                      {isApiKey
                        ? 'API Key Mode'
                        : st.authMode === 'oauth_consumer'
                          ? 'Consumer OAuth Safe'
                          : 'CLI Local'}
                    </span>
                  </div>
                  <div className="safety-card-metrics">
                    <span>
                      Running: {st.activeCount}/{st.maxConcurrent}
                    </span>
                    <span>
                      Cooldown: {(st.cooldownMs / 1000).toFixed(0)}s
                      {st.cooldownRemainingMs > 0
                        ? ` (${Math.ceil(st.cooldownRemainingMs / 1000)}s left)`
                        : ''}
                    </span>
                  </div>
                  {st.circuitOpen && (
                    <div className="safety-breaker-alert">
                      <ShieldAlert size={13} />
                      <span>{st.circuitReason || 'Rate-limit / auth warning detected'}</span>
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        disabled={resettingProvider === prov}
                        onClick={() => void handleResetBreaker(prov)}
                      >
                        <RotateCcw size={11} /> Reset
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="approval-queue-section">
          <div className="approval-section-head">
            <ShieldCheck size={14} />
            <strong>Pending Senior Delegations ({pendingApprovals.length})</strong>
          </div>

          {pendingApprovals.length === 0 ? (
            <div className="approval-empty-box">
              <p>No pending delegations waiting for approval.</p>
              <span>
                When Claude Main or AGY Main proposes launching or resuming a Middle session, it will
                pulse around the notification icon and pause safely here until you click Approve.
              </span>
            </div>
          ) : (
            <div className="approval-list scroller">
              {pendingApprovals.map((item) => {
                const pal = PROVIDER_COLORS[item.provider];
                const isBusy = busyId === item.id;
                return (
                  <div key={item.id} className="approval-card">
                    <div className="approval-card-head">
                      <span className="recall-provider-dot" style={{ background: pal.primary }} />
                      <strong>
                        {item.action === 'spawn_middle'
                          ? `Spawn ${item.name || item.role || 'Middle Worker'}`
                          : `Recall ${item.rawId?.slice(0, 14) || 'Session'}`}
                      </strong>
                      <span className="approval-requester">
                        by {item.seniorName} · {pal.label}
                      </span>
                      <span className="approval-time">
                        {new Date(item.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>

                    <div className="approval-card-meta mono">
                      <span>
                        <FolderGit2 size={11} /> {item.cwd}
                      </span>
                      {item.rawId && (
                        <span>
                          <GitBranch size={11} /> {item.rawId}
                        </span>
                      )}
                    </div>

                    {item.prompt && <p className="approval-card-prompt">{item.prompt}</p>}

                    <div className="approval-card-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={Boolean(busyId)}
                        onClick={() => void handleReject(item)}
                      >
                        <X size={12} /> Reject
                      </button>
                      <button
                        type="button"
                        className="btn btn-accent btn-xs"
                        disabled={Boolean(busyId)}
                        onClick={() => void handleApprove(item)}
                      >
                        <Check size={12} /> {isBusy ? 'Launching…' : 'Approve & Run'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </ModalDialog>
  );
};
