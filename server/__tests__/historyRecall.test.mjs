import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeFileUri,
  repoNameFromPath,
  resolvePythonBin,
} from '../../dist-server/server/discovery/helpers.js';
import {
  sanitizeFtsQuery,
  summarizeClaudeJsonlBounded,
} from '../../dist-server/server/discovery/historyRecall.js';
import {
  basenameOfWorkspacePath,
  dedupeWorkspacePaths,
  normalizeWorkspacePath,
} from '../../dist-server/shared/pathUtils.js';
import { startLiveDiscoveryWatcher } from '../../dist-server/server/discovery/liveWatcher.js';

test('normalizeFileUri converts Windows percent-encoded and standard file URIs cleanly', () => {
  const encodedWin = normalizeFileUri('file:///c%3A/repos/sensa-app');
  const plainWin = normalizeFileUri('file:///C:/Users/ES/project');
  if (process.platform === 'win32') {
    assert.equal(encodedWin, 'C:\\repos\\sensa-app');
    assert.equal(plainWin, 'C:\\Users\\ES\\project');
  } else {
    assert.ok(encodedWin.includes('repos/sensa-app'));
    assert.ok(plainWin.includes('Users/ES/project'));
  }
});

test('repoNameFromPath handles Windows backslashes and trailing separators', () => {
  assert.equal(repoNameFromPath('C:\\repos\\personal\\'), 'personal');
  assert.equal(repoNameFromPath('C:\\repos\\office-of-agents'), 'office-of-agents');
  assert.equal(repoNameFromPath('/Users/duke/work/'), 'work');
  assert.equal(repoNameFromPath(''), 'workspace');
});

test('resolvePythonBin never returns a Microsoft WindowsApps alias stub', () => {
  const py = resolvePythonBin(true);
  if (py) {
    assert.equal(/\\Microsoft\\WindowsApps\\/i.test(py), false);
  }
});

test('sanitizeFtsQuery produces safe FTS5 token prefixes without syntax-breaking operators', () => {
  const out = sanitizeFtsQuery('foo:bar "baz" --test (hello)');
  assert.equal(out, '"foo"* AND "bar"* AND "baz"* AND "test"* AND "hello"*');
  assert.equal(sanitizeFtsQuery('   ***   '), '');
});

test('summarizeClaudeJsonlBounded parses >1MB synthetic transcript using bounded head/tail reads', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-of-agents-jsonl-'));
  try {
    const sessionId = 'test-session-large-001';
    const jsonlPath = path.join(tmpDir, `${sessionId}.jsonl`);
    const lines = [];
    lines.push(
      JSON.stringify({
        type: 'ai-title',
        aiTitle: 'Large Refactor Verification',
        sessionId,
      })
    );
    lines.push(
      JSON.stringify({
        type: 'user',
        cwd: 'C:\\repos\\personal\\office-of-agents',
        timestamp: '2026-12-07T04:00:00.000Z',
        message: { role: 'user', content: 'Initial planning directive' },
      })
    );

    const filler = JSON.stringify({
      type: 'progress',
      payload: 'x'.repeat(1024),
    });
    for (let i = 0; i < 1200; i++) {
      lines.push(filler);
    }

    lines.push(
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-07T04:30:00.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'Completed bounded verification' }],
        },
      })
    );
    lines.push(
      JSON.stringify({
        type: 'last-prompt',
        lastPrompt: 'Verify bounded tail extraction',
        timestamp: '2026-12-07T04:31:00.000Z',
      })
    );

    fs.writeFileSync(jsonlPath, lines.join('\n'), 'utf8');
    const stat = fs.statSync(jsonlPath);
    assert.ok(stat.size > 1_000_000, 'Synthetic JSONL should exceed 1 MB');

    const summary = summarizeClaudeJsonlBounded(jsonlPath, sessionId);
    assert.ok(summary);
    assert.equal(summary.title, 'Large Refactor Verification');
    assert.equal(summary.cwd, 'C:\\repos\\personal\\office-of-agents');
    assert.equal(summary.repoName, 'office-of-agents');
    assert.equal(summary.model, 'claude-sonnet-5-5');
    assert.equal(summary.preview, 'Verify bounded tail extraction');
    assert.equal(summary.quotaMode, 'local-read-only');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeWorkspacePath and dedupeWorkspacePaths unify Windows drive-letter casing and slashes', () => {
  assert.equal(normalizeWorkspacePath('c:\\repos\\sensa-app\\'), 'C:\\repos\\sensa-app');
  assert.equal(normalizeWorkspacePath('c:/repos/sensa-app/'), 'C:\\repos\\sensa-app');
  assert.equal(
    dedupeWorkspacePaths([
      'C:\\repos\\sensa-app',
      'c:\\repos\\sensa-app',
      'c:/repos/sensa-app/',
      'C:\\repos\\personal\\',
    ]).join('|'),
    'C:\\repos\\sensa-app|C:\\repos\\personal'
  );
  assert.equal(basenameOfWorkspacePath('C:\\repos\\personal\\'), 'personal');
});

test('startLiveDiscoveryWatcher triggers debounced callback on transcript.jsonl change', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-of-agents-watch-'));
  const brainDir = path.join(tmpDir, 'agy', 'brain', 'conv-1', '.system_generated', 'logs');
  const claudeDir = path.join(tmpDir, 'claude');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });

  let calls = 0;
  const watcher = startLiveDiscoveryWatcher(
    () => {
      calls += 1;
    },
    {
      debounceMs: 80,
      agyDataDir: path.join(tmpDir, 'agy'),
      claudeHome: claudeDir,
    }
  );

  try {
    assert.equal(watcher.active, true);
    fs.writeFileSync(path.join(brainDir, 'transcript.jsonl'), '{"type":"USER_INPUT"}\n', 'utf8');
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(calls >= 1, `Expected live watcher callback >= 1, got ${calls}`);
  } finally {
    watcher.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
