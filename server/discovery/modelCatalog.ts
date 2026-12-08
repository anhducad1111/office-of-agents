import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentProvider,
  ProviderCliStatus,
  ProviderHealthReport,
  ProviderModelCatalog,
  ProviderModelOption,
  ReasoningEffort,
} from '../../shared/types.js';
import { execFileCrossPlatform, resolveExecutableOnPath } from './helpers.js';

const CACHE_TTL_MS = 60_000;
let cachedCatalog: { data: ProviderModelCatalog; at: number } | null = null;

const FALLBACK_MODELS: Record<AgentProvider, ProviderModelOption[]> = {
  claude: [
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', supportsEffort: true, section: 'main' },
    { id: 'claude-opus-5-5', label: 'Opus 5.5', supportsEffort: true, section: 'main' },
    { id: 'claude-fable-5-2', label: 'Fable 5.2', supportsEffort: true, section: 'main' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5', supportsEffort: true, section: 'main' },
    { id: 'sonnet', label: 'sonnet (CLI alias)', supportsEffort: true, section: 'more' },
    { id: 'opus', label: 'opus (CLI alias)', supportsEffort: true, section: 'more' },
  ],
  codex: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', supportsEffort: true, section: 'main' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', supportsEffort: true, section: 'main' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', supportsEffort: true, section: 'main' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', supportsEffort: true, section: 'main' },
  ],
  gemini: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', supportsEffort: true, section: 'main' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', supportsEffort: true, section: 'main' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', supportsEffort: true, section: 'main' },
  ],
};

const PROVIDER_META: Record<
  AgentProvider,
  {
    label: string;
    command: string;
    candidates: () => string[];
    installHint: string;
  }
> = {
  claude: {
    label: 'Claude Code',
    command: 'claude',
    candidates: () => {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      return [
        process.env.CLAUDE_BIN || '',
        '~/.local/bin/claude.exe',
        '~/.local/bin/claude',
        path.join(appData, 'npm', 'claude.cmd'),
        '/usr/local/bin/claude',
        '/opt/homebrew/bin/claude',
      ];
    },
    installHint: 'Install Claude Code CLI: npm i -g @anthropic-ai/claude-code',
  },
  codex: {
    label: 'Codex CLI',
    command: 'codex',
    candidates: () => {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      return [
        process.env.CODEX_BIN || '',
        path.join(appData, 'npm', 'codex.cmd'),
        '~/.local/bin/codex.exe',
        '~/.local/bin/codex',
        '/usr/local/bin/codex',
        '/opt/homebrew/bin/codex',
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      ];
    },
    installHint: 'Install OpenAI Codex CLI: npm i -g @openai/codex',
  },
  gemini: {
    label: 'Gemini / Agy',
    command: 'agy',
    candidates: () => {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      return [
        process.env.AGY_BIN || '',
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
        '~/.gemini/bin/agy',
        '~/.gemini/antigravity/bin/agy',
        '/usr/local/bin/agy',
        '/opt/homebrew/bin/agy',
      ];
    },
    installHint: 'Install Antigravity CLI (agy) via Antigravity IDE',
  },
};

function cleanVersionLine(raw: string): string {
  const firstLine = raw
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return firstLine ? firstLine.slice(0, 64) : 'installed';
}

function hasLocalAuth(provider: AgentProvider, agyModelsCount = 0): boolean {
  const home = os.homedir();
  if (provider === 'claude') {
    const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    return Boolean(
      process.env.ANTHROPIC_API_KEY ||
        fs.existsSync(path.join(claudeHome, '.claude.json')) ||
        fs.existsSync(path.join(claudeHome, 'settings.json')) ||
        fs.existsSync(path.join(home, '.claude.json'))
    );
  }
  if (provider === 'codex') {
    const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
    return Boolean(
      process.env.OPENAI_API_KEY ||
        fs.existsSync(path.join(codexHome, 'auth.json')) ||
        fs.existsSync(path.join(codexHome, 'config.toml'))
    );
  }
  const agyDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(home, '.gemini', 'antigravity');
  return Boolean(
    agyModelsCount > 0 ||
      process.env.GEMINI_API_KEY ||
      fs.existsSync(agyDir) ||
      fs.existsSync(path.join(home, '.gemini', 'antigravity-cli'))
  );
}

/**
 * Pure health evaluator for a single provider CLI given its resolved binary path
 * and `--version` execution result (also directly unit-testable).
 */
export function evaluateProviderCliHealth(params: {
  provider: AgentProvider;
  binaryPath: string | null;
  versionOk: boolean;
  versionOutput?: string;
  versionError?: string;
  authenticated: boolean;
}): ProviderCliStatus {
  const meta = PROVIDER_META[params.provider];
  if (!params.binaryPath) {
    return {
      provider: params.provider,
      label: meta.label,
      installed: false,
      runnable: false,
      ready: false,
      binaryPath: null,
      version: null,
      status: 'not_installed',
      detail: `${meta.command} CLI not found on this machine`,
      installHint: meta.installHint,
    };
  }
  if (!params.versionOk) {
    return {
      provider: params.provider,
      label: meta.label,
      installed: true,
      runnable: false,
      ready: false,
      binaryPath: params.binaryPath,
      version: null,
      status: 'broken',
      detail: params.versionError
        ? `CLI failed healthcheck: ${params.versionError.slice(0, 120)}`
        : `${meta.command} binary exists but failed --version`,
      installHint: meta.installHint,
    };
  }
  const version = cleanVersionLine(params.versionOutput || '');
  if (!params.authenticated) {
    return {
      provider: params.provider,
      label: meta.label,
      installed: true,
      runnable: true,
      ready: false,
      binaryPath: params.binaryPath,
      version,
      status: 'needs_auth',
      detail: `Installed (${version}) — sign in via "${meta.command}" to enable runs`,
      installHint: meta.installHint,
    };
  }
  return {
    provider: params.provider,
    label: meta.label,
    installed: true,
    runnable: true,
    ready: true,
    binaryPath: params.binaryPath,
    version,
    status: 'ready',
    detail: `Installed & runnable (${version})`,
    installHint: meta.installHint,
  };
}

async function probeProviderCli(provider: AgentProvider): Promise<ProviderCliStatus> {
  const meta = PROVIDER_META[provider];
  const binaryPath = resolveExecutableOnPath(meta.command, meta.candidates());
  if (!binaryPath) {
    return evaluateProviderCliHealth({
      provider,
      binaryPath: null,
      versionOk: false,
      authenticated: false,
    });
  }
  try {
    const out = await execFileCrossPlatform(binaryPath, ['--version'], {
      timeout: 4500,
    });
    const text = out.stdout || out.stderr || '';
    return evaluateProviderCliHealth({
      provider,
      binaryPath,
      versionOk: true,
      versionOutput: text,
      authenticated: hasLocalAuth(provider),
    });
  } catch (err) {
    return evaluateProviderCliHealth({
      provider,
      binaryPath,
      versionOk: false,
      versionError: err instanceof Error ? err.message : String(err),
      authenticated: false,
    });
  }
}

function discoverClaudeModels(): { models: ProviderModelOption[]; source: string } {
  const catalogDir = path.join(os.homedir(), '.claude', 'cache', 'model-catalog');
  try {
    if (!fs.existsSync(catalogDir)) {
      return { models: FALLBACK_MODELS.claude, source: 'Claude default aliases' };
    }
    const files = fs
      .readdirSync(catalogDir)
      .filter((f) => f.endsWith('-cc.json'))
      .map((f) => ({
        full: path.join(catalogDir, f),
        mtime: fs.statSync(path.join(catalogDir, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length === 0) {
      return { models: FALLBACK_MODELS.claude, source: 'Claude default aliases' };
    }

    const parsed = JSON.parse(fs.readFileSync(files[0].full, 'utf8')) as {
      catalog?: {
        config?: {
          models?: Array<{
            id?: string;
            name?: string;
            section?: string;
            runtime?: { effort_levels?: string[] };
          }>;
        };
      };
    };

    const rawModels = parsed?.catalog?.config?.models || [];
    const seen = new Set<string>();
    const main: ProviderModelOption[] = [];
    const more: ProviderModelOption[] = [];

    for (const m of rawModels) {
      const id = typeof m.id === 'string' ? m.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const option: ProviderModelOption = {
        id,
        label: (m.name || id).trim(),
        supportsEffort: Array.isArray(m.runtime?.effort_levels) && m.runtime.effort_levels.length > 0,
        section: m.section === 'main' ? 'main' : 'more',
      };
      if (option.section === 'main') main.push(option);
      else more.push(option);
    }

    const combined = [...main, ...more];
    if (combined.length === 0) {
      return { models: FALLBACK_MODELS.claude, source: 'Claude default aliases' };
    }
    return { models: combined, source: 'Claude Code live catalog' };
  } catch {
    return { models: FALLBACK_MODELS.claude, source: 'Claude default aliases' };
  }
}

function discoverCodexModels(): { models: ProviderModelOption[]; source: string } {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const cachePath = path.join(codexHome, 'models_cache.json');
  try {
    if (!fs.existsSync(cachePath)) {
      return { models: FALLBACK_MODELS.codex, source: 'Codex default catalog' };
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as
      | Array<Record<string, unknown>>
      | { models?: Array<Record<string, unknown>> };
    const rawModels = Array.isArray(parsed) ? parsed : parsed?.models || [];
    const seen = new Set<string>();
    const list: ProviderModelOption[] = [];

    for (const m of rawModels) {
      const slug = typeof m.slug === 'string' ? m.slug.trim() : '';
      const visibility = typeof m.visibility === 'string' ? m.visibility : 'list';
      if (!slug || seen.has(slug) || visibility === 'hide' || visibility === 'hidden') continue;
      seen.add(slug);
      const displayName =
        typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : slug;
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
        : [];
      list.push({
        id: slug,
        label: displayName,
        supportsEffort: levels.length > 0,
        section: list.length < 6 ? 'main' : 'more',
      });
    }

    if (list.length === 0) {
      return { models: FALLBACK_MODELS.codex, source: 'Codex default catalog' };
    }
    return { models: list, source: 'Codex CLI live catalog' };
  } catch {
    return { models: FALLBACK_MODELS.codex, source: 'Codex default catalog' };
  }
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_PARENS_RE = /\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i;

/**
 * Parse `agy models` stdout into clean, deduplicated base models:
 * - Effort-suffixed variants (e.g. `gemini-4-neon-low/medium/high/xhigh`) collapse to
 *   a single base model (`gemini-4-neon`, `supportsEffort: true`), which works cleanly
 *   with `agy --model gemini-4-neon --effort <low|medium|high>`.
 * - Non-effort models (e.g. `gemini-pro-orchestrator-neon`) remain exact IDs with
 *   `supportsEffort: false` so we never pass a disallowed `--effort` flag.
 */
export function parseAgyModelsOutput(stdout: string): ProviderModelOption[] {
  const cleaned = stdout
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\r/g, '\n');

  const lines = cleaned.split('\n');
  const byId = new Map<string, ProviderModelOption>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.includes('Fetching available models')) continue;
    const match = /^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i.exec(line);
    if (!match) continue;
    const rawId = match[1].trim();
    const rawLabel = match[2].trim();

    if (EFFORT_SUFFIX_RE.test(rawId)) {
      const baseId = rawId.replace(EFFORT_SUFFIX_RE, '');
      const baseLabel = rawLabel.replace(DISPLAY_EFFORT_PARENS_RE, '').trim() || baseId;
      if (!byId.has(baseId)) {
        byId.set(baseId, {
          id: baseId,
          label: baseLabel,
          supportsEffort: true,
          section: baseId.startsWith('gemini-') ? 'main' : 'more',
        });
      }
    } else if (!byId.has(rawId)) {
      byId.set(rawId, {
        id: rawId,
        label: rawLabel,
        supportsEffort: false,
        section: rawId.startsWith('gemini-') ? 'main' : 'more',
      });
    }
  }

  return Array.from(byId.values());
}

/**
 * Normalize an Agy model + effort pair so CLI execution never hits
 * `--model ... conflicts with --effort=...` or `--effort is not supported`.
 */
export function resolveAgyModelArgs(
  requestedModel?: string,
  requestedEffort?: ReasoningEffort
): string[] {
  const rawModel = requestedModel?.trim() || '';
  if (!rawModel) {
    return requestedEffort ? ['--effort', requestedEffort] : [];
  }
  if (/^gemini-pro-orchestrator/i.test(rawModel)) {
    return ['--model', rawModel];
  }
  if (EFFORT_SUFFIX_RE.test(rawModel)) {
    if (requestedEffort) {
      return ['--model', rawModel.replace(EFFORT_SUFFIX_RE, ''), '--effort', requestedEffort];
    }
    return ['--model', rawModel];
  }
  return requestedEffort
    ? ['--model', rawModel, '--effort', requestedEffort]
    : ['--model', rawModel];
}

async function discoverAgyModels(
  binaryPath: string
): Promise<{ models: ProviderModelOption[]; source: string }> {
  try {
    const out = await execFileCrossPlatform(binaryPath, ['models'], { timeout: 10_000 });
    const stdout = out.stdout || '';
    if (!stdout) {
      return { models: FALLBACK_MODELS.gemini, source: 'agy default catalog' };
    }
    const parsed = parseAgyModelsOutput(stdout);
    if (parsed.length === 0) {
      return { models: FALLBACK_MODELS.gemini, source: 'agy default catalog' };
    }
    return { models: parsed, source: 'Antigravity (agy) live CLI' };
  } catch {
    return { models: FALLBACK_MODELS.gemini, source: 'agy default catalog' };
  }
}

export async function discoverProviderModels(forceRefresh = false): Promise<ProviderModelCatalog> {
  if (!forceRefresh && cachedCatalog && Date.now() - cachedCatalog.at < CACHE_TTL_MS) {
    return cachedCatalog.data;
  }

  const [claudeCli, codexCli, geminiCli] = await Promise.all([
    probeProviderCli('claude'),
    probeProviderCli('codex'),
    probeProviderCli('gemini'),
  ]);

  const claude =
    claudeCli.installed && claudeCli.runnable
      ? discoverClaudeModels()
      : { models: [], source: claudeCli.detail };

  const codex =
    codexCli.installed && codexCli.runnable
      ? discoverCodexModels()
      : { models: [], source: codexCli.detail };

  const gemini =
    geminiCli.installed && geminiCli.runnable && geminiCli.binaryPath
      ? await discoverAgyModels(geminiCli.binaryPath)
      : { models: [], source: geminiCli.detail };

  // Upgrade agy auth readiness if `agy models` succeeded cleanly
  const finalGeminiCli: ProviderCliStatus =
    geminiCli.installed && geminiCli.runnable && gemini.models.length > 0 && !geminiCli.ready
      ? {
          ...geminiCli,
          ready: true,
          status: 'ready',
          detail: `Installed & runnable (${geminiCli.version || 'agy'})`,
        }
      : geminiCli;

  const data: ProviderModelCatalog = {
    claude: claude.models,
    codex: codex.models,
    gemini: gemini.models,
    cliStatus: {
      claude: claudeCli,
      codex: codexCli,
      gemini: finalGeminiCli,
    },
    sources: {
      claude: claude.source,
      codex: codex.source,
      gemini: gemini.source,
    },
    refreshedAt: new Date().toISOString(),
  };

  cachedCatalog = { data, at: Date.now() };
  return data;
}

export async function checkAllProvidersHealth(forceRefresh = true): Promise<ProviderHealthReport> {
  const catalog = await discoverProviderModels(forceRefresh);
  const providers = catalog.cliStatus;
  const list = Object.values(providers);
  const readyCount = list.filter((p) => p.ready).length;
  const installedCount = list.filter((p) => p.installed && p.runnable).length;
  return {
    ok: readyCount > 0,
    allReady: readyCount === list.length,
    readyCount,
    installedCount,
    totalCount: list.length,
    providers,
    checkedAt: catalog.refreshedAt,
  };
}
