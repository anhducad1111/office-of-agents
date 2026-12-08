import React, { useEffect } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Flame,
  RefreshCw,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import type {
  AgentProvider,
  ProviderCliStatus,
  ProviderModelCatalog,
  ProviderModelOption,
  ReasoningEffort,
} from '../../shared/types';
import {
  DEFAULT_ROLE_PROFILES,
  FALLBACK_PROVIDER_MODELS,
  type RoleProfile,
} from '../config/roleProfiles';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import { ModalDialog } from './ModalDialog';

interface RoleProfilesModalProps {
  open: boolean;
  profiles: RoleProfile[];
  catalog: ProviderModelCatalog | null;
  loadingCatalog: boolean;
  onRefreshCatalog: (forceRefresh?: boolean) => Promise<ProviderModelCatalog | null>;
  onChange: (next: RoleProfile[]) => void;
  onClose: () => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

const EFFORT_LEVELS: ReasoningEffort[] = ['low', 'medium', 'high'];
const ALL_PROVIDERS: AgentProvider[] = ['claude', 'codex', 'gemini'];

const PROVIDER_SHORT_LABEL: Record<AgentProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini / Agy',
};

function isCliUsable(status?: ProviderCliStatus): boolean {
  if (!status) return true; // before catalog loads, don't prematurely lock UI
  return status.installed && status.runnable;
}

export const RoleProfilesModal: React.FC<RoleProfilesModalProps> = ({
  open,
  profiles,
  catalog,
  loadingCatalog,
  onRefreshCatalog,
  onChange,
  onClose,
  onNotify,
}) => {
  useEffect(() => {
    if (open && !catalog && !loadingCatalog) {
      void onRefreshCatalog(false);
    }
  }, [open, catalog, loadingCatalog, onRefreshCatalog]);

  const getModelsForProvider = (provider: AgentProvider): ProviderModelOption[] => {
    if (catalog) {
      const cli = catalog.cliStatus?.[provider];
      if (cli && (!cli.installed || !cli.runnable)) return [];
      return catalog[provider] || [];
    }
    return FALLBACK_PROVIDER_MODELS[provider];
  };

  const updateProfile = (
    id: string,
    patch: Partial<Pick<RoleProfile, 'provider' | 'model' | 'effort'>>
  ) => {
    onChange(
      profiles.map((p) => {
        if (p.id !== id) return p;
        const next = { ...p, ...patch };
        if (patch.provider && patch.provider !== p.provider && patch.model === undefined) {
          const providerModels = getModelsForProvider(patch.provider);
          next.model = providerModels[0]?.id || '';
        }
        return next;
      })
    );
  };

  const handleReset = () => {
    const firstUsable = ALL_PROVIDERS.find((prov) => isCliUsable(catalog?.cliStatus?.[prov]));
    const nextProfiles = DEFAULT_ROLE_PROFILES.map((base) => {
      if (!catalog || isCliUsable(catalog.cliStatus?.[base.provider])) {
        return base;
      }
      if (!firstUsable) return base;
      const fallbackModels = getModelsForProvider(firstUsable);
      return {
        ...base,
        provider: firstUsable,
        model: fallbackModels[0]?.id || '',
      };
    });
    onChange(nextProfiles);
    onNotify('info', 'Reset role model & effort preferences to installed defaults.');
  };

  const handleRunHealthcheck = async () => {
    const fresh = await onRefreshCatalog(true);
    if (!fresh) {
      onNotify('error', 'Could not reach local bridge to run CLI healthcheck.');
      return;
    }
    const statuses = ALL_PROVIDERS.map((p) => fresh.cliStatus[p]);
    const ready = statuses.filter((s) => s.ready);
    const missing = statuses.filter((s) => !s.installed || !s.runnable);
    const needsAuth = statuses.filter((s) => s.status === 'needs_auth');

    if (ready.length === ALL_PROVIDERS.length) {
      onNotify(
        'success',
        `CLI Healthcheck passed: all ${ready.length}/${ALL_PROVIDERS.length} agents (Claude, Codex, Agy) are installed & ready.`
      );
    } else if (ready.length > 0) {
      const notes = [
        missing.length > 0 ? `${missing.map((s) => s.label).join(', ')} not installed` : '',
        needsAuth.length > 0 ? `${needsAuth.map((s) => s.label).join(', ')} need login` : '',
      ]
        .filter(Boolean)
        .join('; ');
      onNotify('warn', `CLI Healthcheck: ${ready.length}/${ALL_PROVIDERS.length} ready (${notes}).`);
    } else {
      onNotify(
        'error',
        'CLI Healthcheck: no ready AI CLI agents detected on this PC. Install Claude, Codex, or Agy.'
      );
    }
  };

  const readyCount = catalog
    ? ALL_PROVIDERS.filter((p) => catalog.cliStatus?.[p]?.ready).length
    : null;

  return (
    <ModalDialog
      open={open}
      wide
      title="Development Roles & CLI Healthcheck"
      subtitle="Built-in role introductions & skills — only installed local CLI clients and verified models can be assigned"
      onClose={onClose}
    >
      <div className="role-profiles-body">
        {/* Local CLI Agent Healthcheck Strip */}
        <div className="cli-health-panel" aria-label="Local CLI Agents Healthcheck">
          <div className="cli-health-header">
            <div className="cli-health-title">
              <Activity size={13} />
              <strong>Local CLI Healthcheck</strong>
              {readyCount !== null && (
                <span
                  className={`cli-health-summary ${
                    readyCount === ALL_PROVIDERS.length
                      ? 'is-ok'
                      : readyCount > 0
                        ? 'is-warn'
                        : 'is-err'
                  }`}
                >
                  {readyCount}/{ALL_PROVIDERS.length} ready to run
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn-ghost-sm"
              disabled={loadingCatalog}
              onClick={() => void handleRunHealthcheck()}
              title="Verify all local CLI binaries (--version), auth readiness, and refresh models"
            >
              <RefreshCw size={12} className={loadingCatalog ? 'spin' : ''} />
              {loadingCatalog ? 'Checking…' : 'Run Healthcheck'}
            </button>
          </div>

          <div className="cli-health-grid">
            {ALL_PROVIDERS.map((prov) => {
              const pal = PROVIDER_COLORS[prov];
              const st = catalog?.cliStatus?.[prov];
              const stateClass = !st
                ? 'is-checking'
                : st.status === 'ready'
                  ? 'is-ready'
                  : st.status === 'needs_auth'
                    ? 'is-warn'
                    : 'is-missing';
              const modelCount = catalog ? catalog[prov].length : 0;
              const tooltip = st
                ? `${st.detail}${st.binaryPath ? `\nPath: ${st.binaryPath}` : `\n${st.installHint}`}`
                : 'Checking local CLI installation…';

              return (
                <div
                  key={prov}
                  className={`cli-health-card ${stateClass}`}
                  title={tooltip}
                  data-provider={prov}
                  data-status={st?.status || 'checking'}
                >
                  <div className="cli-health-card-top">
                    <span className="cli-health-name">
                      <span className="dot" style={{ background: pal.primary }} />
                      <strong>{st?.label || PROVIDER_SHORT_LABEL[prov]}</strong>
                    </span>
                    <span className={`cli-health-badge ${stateClass}`}>
                      {!st ? (
                        'Checking…'
                      ) : st.status === 'ready' ? (
                        <>
                          <CheckCircle2 size={11} /> Ready
                        </>
                      ) : st.status === 'needs_auth' ? (
                        <>
                          <AlertTriangle size={11} /> Needs Login
                        </>
                      ) : st.status === 'broken' ? (
                        <>
                          <XCircle size={11} /> Error
                        </>
                      ) : (
                        <>
                          <XCircle size={11} /> Not Installed
                        </>
                      )}
                    </span>
                  </div>
                  <div className="cli-health-card-meta mono">
                    {!st
                      ? 'Probing local CLI…'
                      : st.installed && st.runnable
                        ? `${st.version || 'installed'} · ${modelCount} models`
                        : st.installHint}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* 5 Built-In Dev Roles with Fixed Intros/Skills + Installed-Only Provider & Verified Model Selectors */}
        <div className="role-profile-list scroller">
          {profiles.map((p) => {
            const pal = PROVIDER_COLORS[p.provider];
            const cli = catalog?.cliStatus?.[p.provider];
            const providerUsable = isCliUsable(cli);
            const options = getModelsForProvider(p.provider);
            const selectedMeta = options.find((m) => m.id === p.model);
            const hasUnknownModel = Boolean(providerUsable && p.model && !selectedMeta);
            const effortSupported = providerUsable && (selectedMeta ? selectedMeta.supportsEffort : true);

            return (
              <div
                key={p.id}
                className={`role-profile-card ${!providerUsable ? 'is-unavailable' : ''}`}
              >
                <div className="role-profile-top">
                  <div className="role-title-badge">
                    <span className="dot" style={{ background: pal.primary }} />
                    <strong>{p.role}</strong>
                    <span className="role-sub-label">{p.shortLabel}</span>
                    {!providerUsable && (
                      <span className="role-missing-pill">
                        <XCircle size={10} /> CLI not installed
                      </span>
                    )}
                  </div>

                  <div className="role-config-controls">
                    <select
                      className="role-engine-select"
                      aria-label={`${p.role} AI engine`}
                      value={p.provider}
                      onChange={(e) =>
                        updateProfile(p.id, { provider: e.target.value as AgentProvider })
                      }
                    >
                      {ALL_PROVIDERS.map((prov) => {
                        const provCli = catalog?.cliStatus?.[prov];
                        const usable = isCliUsable(provCli);
                        const suffix = !usable
                          ? provCli?.status === 'broken'
                            ? ' (Error)'
                            : ' (Not installed)'
                          : '';
                        return (
                          <option key={prov} value={prov} disabled={!usable}>
                            {PROVIDER_SHORT_LABEL[prov]}
                            {suffix}
                          </option>
                        );
                      })}
                    </select>

                    <select
                      className="role-model-select mono"
                      aria-label={`${p.role} model`}
                      value={providerUsable ? p.model : ''}
                      disabled={!providerUsable}
                      title={
                        providerUsable
                          ? 'Select verified model from installed provider CLI'
                          : `${PROVIDER_SHORT_LABEL[p.provider]} CLI is not installed on this PC — switch AI engine`
                      }
                      onChange={(e) => updateProfile(p.id, { model: e.target.value })}
                    >
                      {!providerUsable ? (
                        <option value="">Unavailable — CLI not installed</option>
                      ) : (
                        <>
                          <option value="">CLI Default</option>
                          {hasUnknownModel && (
                            <option value={p.model}>{p.model} (custom)</option>
                          )}
                          {options.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label === m.id ? m.id : `${m.label} (${m.id})`}
                            </option>
                          ))}
                        </>
                      )}
                    </select>

                    <div
                      className={`effort-seg ${!effortSupported ? 'is-disabled' : ''}`}
                      role="group"
                      aria-label={`${p.role} reasoning effort`}
                      title={
                        !providerUsable
                          ? `${PROVIDER_SHORT_LABEL[p.provider]} CLI not installed`
                          : effortSupported
                            ? 'Reasoning effort passed to the provider CLI'
                            : 'This model uses fixed effort'
                      }
                    >
                      <Flame size={12} className="effort-icon" />
                      {EFFORT_LEVELS.map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          disabled={!effortSupported}
                          className={`effort-btn ${
                            effortSupported && p.effort === lvl ? 'is-active' : ''
                          }`}
                          onClick={() => updateProfile(p.id, { effort: lvl })}
                        >
                          {lvl[0].toUpperCase() + lvl.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <p className="role-intro-text">{p.intro}</p>

                <div className="role-skills-row">
                  {p.skills.map((skill) => (
                    <span key={skill} className="role-skill-pill">
                      {skill}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        <div className="modal-footer role-modal-footer">
          <div className="role-catalog-meta">
            {catalog && (
              <span className="role-catalog-counts">
                Verified models: Claude {catalog.claude.length} · Codex {catalog.codex.length} · Agy{' '}
                {catalog.gemini.length}
              </span>
            )}
          </div>

          <div className="role-footer-actions">
            <button type="button" className="btn btn-secondary" onClick={handleReset}>
              <RotateCcw size={13} /> Reset Defaults
            </button>
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};
