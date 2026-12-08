import type {
  ActiveAccountIdentity,
  AgentProvider,
  AgentSession,
  ProviderSafetyStatus,
  SafetyPolicySnapshot,
} from '../../shared/types.js';

export interface SafetyPolicyOptions {
  oauthMaxConcurrent?: number;
  apiKeyMaxConcurrent?: number;
  oauthCooldownMs?: number;
  apiKeyCooldownMs?: number;
  circuitBreakerMs?: number;
  humanApprovalRequired?: boolean;
}

export interface DispatchCheckResult {
  allowed: boolean;
  code?: 'circuit_open' | 'concurrency_limit' | 'cooldown';
  detail?: string;
  retryAfterMs?: number;
}

const DEFAULT_OAUTH_MAX_CONCURRENT = 2;
const DEFAULT_API_KEY_MAX_CONCURRENT = 5;
const DEFAULT_OAUTH_COOLDOWN_MS = 5_000;
const DEFAULT_API_KEY_COOLDOWN_MS = 1_000;
const DEFAULT_CIRCUIT_BREAKER_MS = 5 * 60_000;

const RATE_LIMIT_OR_AUTH_RE =
  /\b429\b|rate[\s_-]?limit|too many requests|quota[\s_-]?exceeded|usage[\s_-]?limit|unauthorized|suspended|recertify|account disabled|forbidden|invalid[\s_-]?token/i;

/**
 * Enforces safe invocation caps, new-spawn cooldowns, and rate-limit/auth circuit breakers
 * across Claude, Codex, and Antigravity CLIs to protect user accounts.
 */
export class SafetyPolicyGuard {
  private readonly oauthMaxConcurrent: number;
  private readonly apiKeyMaxConcurrent: number;
  private readonly oauthCooldownMs: number;
  private readonly apiKeyCooldownMs: number;
  private readonly circuitBreakerMs: number;
  private readonly humanApprovalRequired: boolean;

  private lastDispatchAt: Partial<Record<AgentProvider, number>> = {};
  private breakerState: Partial<
    Record<AgentProvider, { openUntilMs: number; reason: string }>
  > = {};

  constructor(opts?: SafetyPolicyOptions) {
    this.oauthMaxConcurrent = opts?.oauthMaxConcurrent ?? DEFAULT_OAUTH_MAX_CONCURRENT;
    this.apiKeyMaxConcurrent = opts?.apiKeyMaxConcurrent ?? DEFAULT_API_KEY_MAX_CONCURRENT;
    this.oauthCooldownMs = opts?.oauthCooldownMs ?? DEFAULT_OAUTH_COOLDOWN_MS;
    this.apiKeyCooldownMs = opts?.apiKeyCooldownMs ?? DEFAULT_API_KEY_COOLDOWN_MS;
    this.circuitBreakerMs = opts?.circuitBreakerMs ?? DEFAULT_CIRCUIT_BREAKER_MS;
    this.humanApprovalRequired = opts?.humanApprovalRequired ?? true;
  }

  resolveAuthMode(
    account?: ActiveAccountIdentity
  ): ProviderSafetyStatus['authMode'] {
    if (!account) return 'unknown';
    if (account.authSource === 'api_key') return 'api_key';
    if (account.authSource === 'oauth' || account.authSource === 'cli_session') {
      return 'oauth_consumer';
    }
    return 'unknown';
  }

  getLimitsForAuthMode(authMode: ProviderSafetyStatus['authMode']): {
    maxConcurrent: number;
    cooldownMs: number;
  } {
    if (authMode === 'api_key') {
      return {
        maxConcurrent: this.apiKeyMaxConcurrent,
        cooldownMs: this.apiKeyCooldownMs,
      };
    }
    return {
      maxConcurrent: this.oauthMaxConcurrent,
      cooldownMs: this.oauthCooldownMs,
    };
  }

  private getActiveBreaker(
    provider: AgentProvider,
    nowMs = Date.now()
  ): { openUntilMs: number; reason: string } | null {
    const entry = this.breakerState[provider];
    if (!entry) return null;
    if (nowMs >= entry.openUntilMs) {
      delete this.breakerState[provider];
      return null;
    }
    return entry;
  }

  checkDispatchAllowed(params: {
    provider: AgentProvider;
    authMode: ProviderSafetyStatus['authMode'];
    activeWorkingCount: number;
    isNewSpawn?: boolean;
    nowMs?: number;
  }): DispatchCheckResult {
    const nowMs = params.nowMs ?? Date.now();
    const { provider, authMode, activeWorkingCount, isNewSpawn } = params;

    const breaker = this.getActiveBreaker(provider, nowMs);
    if (breaker) {
      const retryAfterMs = Math.max(0, breaker.openUntilMs - nowMs);
      const waitSec = Math.ceil(retryAfterMs / 1000);
      return {
        allowed: false,
        code: 'circuit_open',
        retryAfterMs,
        detail: `Safety breaker open for ${provider} (${breaker.reason}). Auto-retries paused for ${waitSec}s — reset manually after checking quota.`,
      };
    }

    const { maxConcurrent, cooldownMs } = this.getLimitsForAuthMode(authMode);
    if (activeWorkingCount >= maxConcurrent) {
      return {
        allowed: false,
        code: 'concurrency_limit',
        detail: `Concurrency cap reached for ${provider} (${activeWorkingCount}/${maxConcurrent} active turns). Wait for a running worker to finish.`,
      };
    }

    if (isNewSpawn) {
      const last = this.lastDispatchAt[provider] ?? 0;
      const elapsed = nowMs - last;
      if (last > 0 && elapsed < cooldownMs) {
        const retryAfterMs = cooldownMs - elapsed;
        const waitSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
        return {
          allowed: false,
          code: 'cooldown',
          retryAfterMs,
          detail: `Cooldown active for ${provider}: wait ${waitSec}s before launching another session.`,
        };
      }
    }

    return { allowed: true };
  }

  recordDispatchStart(provider: AgentProvider, nowMs = Date.now()): void {
    this.lastDispatchAt[provider] = nowMs;
  }

  inspectOutputForAbuseOrRateLimit(
    provider: AgentProvider,
    text: string,
    exitCode?: number,
    nowMs = Date.now()
  ): { tripped: boolean; reason?: string } {
    if (!text || (exitCode === 0 && !/429|rate[\s_-]?limit|quota|recertify|suspended/i.test(text))) {
      return { tripped: false };
    }
    const match = RATE_LIMIT_OR_AUTH_RE.exec(text);
    if (!match) {
      return { tripped: false };
    }
    const reason = `Detected "${match[0]}" signal`;
    this.breakerState[provider] = {
      openUntilMs: nowMs + this.circuitBreakerMs,
      reason,
    };
    return { tripped: true, reason };
  }

  resetCircuitBreaker(provider: AgentProvider): void {
    delete this.breakerState[provider];
  }

  getProviderStatus(
    provider: AgentProvider,
    account: ActiveAccountIdentity | undefined,
    agents: AgentSession[],
    nowMs = Date.now()
  ): ProviderSafetyStatus {
    const authMode = this.resolveAuthMode(account);
    const { maxConcurrent, cooldownMs } = this.getLimitsForAuthMode(authMode);
    const activeCount = agents.filter(
      (a) => a.provider === provider && a.isManaged && a.status === 'working'
    ).length;
    const last = this.lastDispatchAt[provider] ?? 0;
    const cooldownRemainingMs =
      last > 0 && nowMs - last < cooldownMs ? cooldownMs - (nowMs - last) : 0;
    const breaker = this.getActiveBreaker(provider, nowMs);

    return {
      provider,
      authMode,
      maxConcurrent,
      activeCount,
      cooldownMs,
      cooldownRemainingMs,
      circuitOpen: Boolean(breaker),
      circuitOpenUntil: breaker ? new Date(breaker.openUntilMs).toISOString() : undefined,
      circuitReason: breaker?.reason,
    };
  }

  getSnapshot(
    activeAccounts: Record<AgentProvider, ActiveAccountIdentity>,
    agents: AgentSession[],
    nowMs = Date.now()
  ): SafetyPolicySnapshot {
    return {
      humanApprovalRequired: this.humanApprovalRequired,
      providers: {
        claude: this.getProviderStatus('claude', activeAccounts.claude, agents, nowMs),
        codex: this.getProviderStatus('codex', activeAccounts.codex, agents, nowMs),
        gemini: this.getProviderStatus('gemini', activeAccounts.gemini, agents, nowMs),
      },
    };
  }
}
