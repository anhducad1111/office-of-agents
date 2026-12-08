import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAllProvidersHealth,
  discoverProviderModels,
  evaluateProviderCliHealth,
  parseAgyModelsOutput,
  resolveAgyModelArgs,
} from '../../dist-server/server/discovery/modelCatalog.js';
import { resolveExecutableOnPath } from '../../dist-server/server/discovery/helpers.js';

test('parseAgyModelsOutput strips ANSI spinner noise and collapses effort-suffixed variants', () => {
  const sample = [
    '\r\x1b[2K⠋ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-neon-low              Gemini 4 Neon (Low)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
  ].join('\n');

  const parsed = parseAgyModelsOutput(sample);
  assert.deepEqual(parsed, [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', supportsEffort: true, section: 'main' },
    {
      id: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      supportsEffort: false,
      section: 'main',
    },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', supportsEffort: true, section: 'more' },
  ]);
});

test('resolveAgyModelArgs prevents conflicting effort flags and unsupported orchestrator effort', () => {
  assert.deepEqual(resolveAgyModelArgs('gemini-4-neon', 'high'), [
    '--model',
    'gemini-4-neon',
    '--effort',
    'high',
  ]);
  assert.deepEqual(resolveAgyModelArgs('gemini-4-neon-medium', 'low'), [
    '--model',
    'gemini-4-neon',
    '--effort',
    'low',
  ]);
  assert.deepEqual(resolveAgyModelArgs('gemini-4-neon-medium', undefined), [
    '--model',
    'gemini-4-neon-medium',
  ]);
  assert.deepEqual(resolveAgyModelArgs('gemini-pro-orchestrator-neon', 'high'), [
    '--model',
    'gemini-pro-orchestrator-neon',
  ]);
});

test('evaluateProviderCliHealth accurately classifies ready, needs_auth, broken, and not_installed', () => {
  const missing = evaluateProviderCliHealth({
    provider: 'codex',
    binaryPath: null,
    versionOk: false,
    authenticated: false,
  });
  assert.equal(missing.installed, false);
  assert.equal(missing.runnable, false);
  assert.equal(missing.ready, false);
  assert.equal(missing.status, 'not_installed');

  const broken = evaluateProviderCliHealth({
    provider: 'claude',
    binaryPath: '/usr/local/bin/claude',
    versionOk: false,
    versionError: 'spawn EACCES',
    authenticated: false,
  });
  assert.equal(broken.installed, true);
  assert.equal(broken.runnable, false);
  assert.equal(broken.status, 'broken');

  const needsAuth = evaluateProviderCliHealth({
    provider: 'codex',
    binaryPath: '/usr/local/bin/codex',
    versionOk: true,
    versionOutput: 'codex-cli 0.172.0\n',
    authenticated: false,
  });
  assert.equal(needsAuth.installed, true);
  assert.equal(needsAuth.runnable, true);
  assert.equal(needsAuth.ready, false);
  assert.equal(needsAuth.status, 'needs_auth');
  assert.equal(needsAuth.version, 'codex-cli 0.172.0');

  const ready = evaluateProviderCliHealth({
    provider: 'gemini',
    binaryPath: '/Users/test/.gemini/bin/agy',
    versionOk: true,
    versionOutput: '1.5.20\n',
    authenticated: true,
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.version, '1.5.20');
});

test('resolveExecutableOnPath returns null for genuinely missing binaries', () => {
  const missing = resolveExecutableOnPath('definitely-not-installed-agent-cli-xyz', [
    '/nonexistent/path/definitely-not-installed-agent-cli-xyz',
  ]);
  assert.equal(missing, null);
});

test('discoverProviderModels and checkAllProvidersHealth return live CLI health & models', async () => {
  const catalog = await discoverProviderModels(true);
  assert.ok(Array.isArray(catalog.claude));
  assert.ok(Array.isArray(catalog.codex));
  assert.ok(Array.isArray(catalog.gemini));
  assert.equal(catalog.cliStatus.claude.ready, true, 'Claude CLI should be ready');
  assert.equal(catalog.cliStatus.gemini.ready, true, 'Gemini / Agy CLI should be ready');
  assert.ok(catalog.claude.length > 0, 'Claude models should be non-empty');
  assert.ok(catalog.gemini.length > 0, 'Gemini / Agy models should be non-empty');
  if (catalog.cliStatus.codex.installed && catalog.cliStatus.codex.ready) {
    assert.ok(catalog.codex.length > 0, 'Codex models should be non-empty when installed');
  }

  const health = await checkAllProvidersHealth(false);
  assert.equal(health.ok, true);
  assert.ok(health.readyCount >= 2);
  assert.equal(health.totalCount, 3);
});
