import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ActiveAccountIdentity, AgentProvider } from '../../shared/types.js';
import { CLAUDE_HOME, getClaudeBin } from './claudeAdapter.js';
import { CODEX_HOME, getCodexCliBin } from './codexAdapter.js';
import { AGY_DATA_DIR, getAgyBin } from './geminiAdapter.js';
import { resolveExecutableOnPath } from './helpers.js';

/**
 * Inspect active provider authentication metadata WITHOUT leaking secrets,
 * OAuth tokens, API keys, or CSRF tokens, and WITHOUT spending any LLM quota.
 */
export function probeActiveAccounts(): Record<AgentProvider, ActiveAccountIdentity> {
  const home = os.homedir();

  // 1. Claude Code
  const claudeAccount = ((): ActiveAccountIdentity => {
    const claudeBin = resolveExecutableOnPath('claude', [getClaudeBin()]);
    const hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY);
    let email: string | undefined;
    let accountId: string | undefined;
    let orgName: string | undefined;
    let rateLimitTier: string | undefined;

    for (const candidate of [
      path.join(home, '.claude.json'),
      path.join(CLAUDE_HOME, '.claude.json'),
    ]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
          oauthAccount?: {
            accountUuid?: string;
            emailAddress?: string;
            organizationName?: string;
            userRateLimitTier?: string;
          };
        };
        const oa = parsed?.oauthAccount;
        if (oa) {
          accountId = oa.accountUuid || undefined;
          email = oa.emailAddress || undefined;
          orgName = oa.organizationName || undefined;
          rateLimitTier = oa.userRateLimitTier || undefined;
          break;
        }
      } catch {
        // ignore parse errors
      }
    }

    const hasCredsFile = fs.existsSync(path.join(CLAUDE_HOME, '.credentials.json'));
    const authSource: ActiveAccountIdentity['authSource'] = hasApiKey
      ? 'api_key'
      : email || hasCredsFile
        ? 'oauth'
        : claudeBin
          ? 'cli_session'
          : 'none';
    const dispatchReady = Boolean(claudeBin && (hasApiKey || email || hasCredsFile));

    return {
      provider: 'claude',
      accountId,
      email,
      orgName,
      rateLimitTier,
      authSource,
      dispatchReady,
      detail: dispatchReady
        ? email
          ? `Signed in as ${email}${orgName ? ` (${orgName})` : ''}`
          : hasApiKey
            ? 'Authenticated via ANTHROPIC_API_KEY'
            : 'Claude CLI ready'
        : claudeBin
          ? 'Claude CLI installed but not authenticated'
          : 'Claude CLI not found',
    };
  })();

  // 2. Codex CLI
  const codexAccount = ((): ActiveAccountIdentity => {
    const codexBin = resolveExecutableOnPath('codex', [getCodexCliBin()]);
    const hasApiKey = Boolean(process.env.OPENAI_API_KEY);
    const hasAuthJson = fs.existsSync(path.join(CODEX_HOME, 'auth.json'));
    const hasConfig = fs.existsSync(path.join(CODEX_HOME, 'config.toml'));
    const dispatchReady = Boolean(codexBin && (hasApiKey || hasAuthJson || hasConfig));

    return {
      provider: 'codex',
      authSource: hasApiKey ? 'api_key' : hasAuthJson ? 'oauth' : codexBin ? 'cli_session' : 'none',
      dispatchReady,
      detail: dispatchReady
        ? hasApiKey
          ? 'Authenticated via OPENAI_API_KEY'
          : 'Codex local auth ready'
        : codexBin
          ? 'Codex CLI installed — sign in required'
          : 'Codex CLI not installed',
    };
  })();

  // 3. Antigravity / Gemini
  const geminiAccount = ((): ActiveAccountIdentity => {
    const agyBin = getAgyBin();
    const hasApiKey = Boolean(process.env.GEMINI_API_KEY);
    const daemonDir = path.join(AGY_DATA_DIR, 'daemon');
    let lsRunning = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);

    if (!lsRunning && fs.existsSync(daemonDir)) {
      try {
        for (const f of fs.readdirSync(daemonDir)) {
          if (!f.startsWith('hub_') || !f.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(daemonDir, f), 'utf8')) as { pid?: number };
            if (typeof raw.pid === 'number' && raw.pid > 0) {
              process.kill(raw.pid, 0);
              lsRunning = true;
              break;
            }
          } catch {
            // dead pid or bad json
          }
        }
      } catch {
        // ignore
      }
    }

    const hasAgyState = fs.existsSync(path.join(AGY_DATA_DIR, 'antigravity_state.pbtxt')) || fs.existsSync(AGY_DATA_DIR);
    const dispatchReady = Boolean(agyBin && (hasApiKey || lsRunning || hasAgyState));

    return {
      provider: 'gemini',
      authSource: hasApiKey ? 'api_key' : lsRunning ? 'ls_daemon' : agyBin ? 'cli_session' : 'none',
      dispatchReady,
      detail: dispatchReady
        ? lsRunning
          ? 'Antigravity IDE daemon + agy CLI ready (active IDE account)'
          : 'Antigravity CLI (`agy`) ready'
        : agyBin
          ? 'Antigravity CLI installed — sign in required'
          : 'Antigravity CLI (`agy`) not found',
    };
  })();

  return {
    claude: claudeAccount,
    codex: codexAccount,
    gemini: geminiAccount,
  };
}
