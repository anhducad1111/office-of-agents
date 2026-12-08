import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAgyTurnArgs,
  buildClaudeTurnArgs,
  buildCodexTurnArgs,
  claudeProjectSlug,
  claudeSessionExistsForCwd,
  parseAgyJsonEnvelope,
  parseClaudeStreamLine,
} from '../../dist-server/server/orchestrator/cliCommandBuilder.js';

test('buildClaudeTurnArgs builds valid first-turn flags and strips UI placeholder model', () => {
  const uuid = '7785ab42-d833-466a-b52d-82a46685326b';
  const args = buildClaudeTurnArgs({
    prompt: 'Check build health',
    cwd: 'C:\\repos\\sensa-app',
    name: 'Claude Main',
    cliSessionId: uuid,
    isFollowUp: false,
    model: 'Claude Code CLI',
    effort: 'medium',
    allowEdits: true,
    autoMode: true,
  });

  assert.equal(args.includes('--session-id'), true);
  assert.equal(args[args.indexOf('--session-id') + 1], uuid);
  assert.equal(args.includes('--resume'), false);
  assert.equal(args.includes('--model'), false);
  assert.equal(args[args.indexOf('--add-dir') + 1], 'C:\\repos\\sensa-app');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(args[args.indexOf('--effort') + 1], 'medium');
  assert.equal(args[args.indexOf('--output-format') + 1], 'text');
});

test('buildClaudeTurnArgs uses --resume on follow-up and omits --effort on Haiku 4.5', () => {
  const uuid = '7785ab42-d833-466a-b52d-82a46685326b';
  const args = buildClaudeTurnArgs({
    prompt: 'Continue analysis',
    cwd: 'C:\\repos\\sensa-app',
    cliSessionId: uuid,
    isFollowUp: true,
    model: 'claude-haiku-4-5',
    effort: 'high',
    allowEdits: true,
    autoMode: false,
  });

  assert.equal(args[0], '--resume');
  assert.equal(args[1], uuid);
  assert.equal(args.includes('--session-id'), false);
  assert.equal(args.includes('--effort'), false);
  assert.equal(args[args.indexOf('--add-dir') + 1], 'C:\\repos\\sensa-app');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
});

test('claudeProjectSlug and claudeSessionExistsForCwd verify on-disk session matching & drive casing', () => {
  assert.equal(claudeProjectSlug('C:\\repos\\sensa-app\\'), 'C--repos-sensa-app');
  assert.equal(claudeProjectSlug('/Users/duke/work'), '-Users-duke-work');

  const tmpClaudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-slug-'));
  try {
    const projectDir = path.join(tmpClaudeHome, 'projects', 'c--repos-sensa-app');
    fs.mkdirSync(projectDir, { recursive: true });
    const existingId = '11111111-2222-3333-4444-555555555555';
    const missingId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    fs.writeFileSync(path.join(projectDir, `${existingId}.jsonl`), '{}\n', 'utf8');

    assert.equal(
      claudeSessionExistsForCwd(existingId, 'C:\\repos\\sensa-app', tmpClaudeHome),
      true
    );
    assert.equal(
      claudeSessionExistsForCwd(existingId, 'c:\\repos\\sensa-app', tmpClaudeHome),
      true
    );
    assert.equal(
      claudeSessionExistsForCwd(missingId, 'C:\\repos\\sensa-app', tmpClaudeHome),
      false
    );
    assert.equal(
      claudeSessionExistsForCwd(existingId, 'C:\\repos\\personal', tmpClaudeHome),
      false
    );
  } finally {
    fs.rmSync(tmpClaudeHome, { recursive: true, force: true });
  }
});

test('buildAgyTurnArgs builds verified flags without --dangerously-skip-permissions', () => {
  const firstTurn = buildAgyTurnArgs({
    prompt: 'Summarize today',
    cwd: 'C:\\repos\\sensa-app',
    isFollowUp: false,
    allowEdits: true,
    autoMode: true,
    outputFormat: 'json',
    printTimeoutSec: 90,
  });

  assert.equal(firstTurn.includes('--dangerously-skip-permissions'), false);
  assert.equal(firstTurn.includes('--conversation'), false);
  assert.equal(firstTurn[firstTurn.indexOf('--mode') + 1], 'auto');
  assert.equal(firstTurn[firstTurn.indexOf('--add-dir') + 1], 'C:\\repos\\sensa-app');
  assert.equal(firstTurn[firstTurn.indexOf('--output-format') + 1], 'json');
  assert.equal(firstTurn[firstTurn.indexOf('--print-timeout') + 1], '90s');

  const followUp = buildAgyTurnArgs({
    prompt: 'Next step',
    cwd: 'C:\\repos\\sensa-app',
    cliSessionId: 'conv-abc-123',
    isFollowUp: true,
    allowEdits: true,
    autoMode: true,
    outputFormat: 'json',
  });
  assert.equal(followUp[followUp.indexOf('--conversation') + 1], 'conv-abc-123');
});

test('parseAgyJsonEnvelope extracts conversation_id, response, and status cleanly', () => {
  const clean = parseAgyJsonEnvelope(
    JSON.stringify({
      conversation_id: 'conv-999',
      status: 'completed',
      response: 'All tests passed.',
    })
  );
  assert.equal(clean.parsed, true);
  assert.equal(clean.conversationId, 'conv-999');
  assert.equal(clean.response, 'All tests passed.');
  assert.equal(clean.status, 'completed');

  const withPreamble = parseAgyJsonEnvelope(
    'Some CLI notice line\n{"conversation_id":"conv-888","response":"Done","status":"completed"}'
  );
  assert.equal(withPreamble.parsed, true);
  assert.equal(withPreamble.conversationId, 'conv-888');
  assert.equal(withPreamble.response, 'Done');

  const plain = parseAgyJsonEnvelope('Plain non-json output');
  assert.equal(plain.parsed, false);
  assert.equal(plain.response, 'Plain non-json output');

  const empty = parseAgyJsonEnvelope('   ');
  assert.equal(empty.parsed, false);
  assert.equal(empty.response, undefined);
});

test('buildCodexTurnArgs enforces mutual exclusion between --approve-for-me and sandbox flags', () => {
  const autoFirst = buildCodexTurnArgs({
    prompt: 'Fix tests',
    cwd: 'C:\\repos\\personal',
    isFollowUp: false,
    allowEdits: true,
    autoMode: true,
  });
  assert.equal(autoFirst.includes('--approve-for-me'), true);
  assert.equal(autoFirst.includes('--sandbox'), false);
  assert.equal(autoFirst.some((a) => a.includes('sandbox_mode')), false);

  const autoResume = buildCodexTurnArgs({
    prompt: 'Continue',
    cwd: 'C:\\repos\\personal',
    cliSessionId: 'thread-123',
    isFollowUp: true,
    allowEdits: true,
    autoMode: true,
  });
  assert.equal(autoResume.includes('--approve-for-me'), true);
  assert.equal(autoResume.includes('--sandbox'), false);
  assert.equal(autoResume.some((a) => a.includes('sandbox_mode')), false);
  assert.ok(autoResume.indexOf('--approve-for-me') < autoResume.indexOf('resume'));

  const nonAutoResume = buildCodexTurnArgs({
    prompt: 'Inspect only',
    cwd: 'C:\\repos\\personal',
    cliSessionId: 'thread-123',
    isFollowUp: true,
    allowEdits: false,
    autoMode: false,
  });
  assert.equal(nonAutoResume.includes('--approve-for-me'), false);
  assert.equal(nonAutoResume.includes('sandbox_mode="read-only"'), true);
});

test('buildClaudeTurnArgs emits --verbose --include-partial-messages for stream-json and deduplicates extraDirs', () => {
  const args = buildClaudeTurnArgs({
    prompt: 'Inspect screenshot',
    cwd: 'C:\\repos\\sensa-app',
    extraDirs: ['C:\\repos\\sensa-app', 'C:\\data\\uploads'],
    cliSessionId: '7785ab42-d833-466a-b52d-82a46685326b',
    isFollowUp: false,
    allowEdits: true,
    autoMode: true,
    outputFormat: 'stream-json',
  });

  const addDirVals = args
    .map((val, idx) => (val === '--add-dir' ? args[idx + 1] : null))
    .filter(Boolean);
  assert.deepEqual(addDirVals, ['C:\\repos\\sensa-app', 'C:\\data\\uploads']);
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(args.includes('--verbose'), true);
  assert.equal(args.includes('--include-partial-messages'), true);
});

test('parseClaudeStreamLine decodes init, text_delta, tool_use, tool_result, and result NDJSON events', () => {
  const initEvents = parseClaudeStreamLine(
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 'sess-123',
      model: 'claude-sonnet-4-6',
    })
  );
  assert.deepEqual(initEvents, [
    { kind: 'init', sessionId: 'sess-123', model: 'claude-sonnet-4-6' },
  ]);

  const deltaEvents = parseClaudeStreamLine(
    JSON.stringify({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Checking Jira ' },
      },
    })
  );
  assert.deepEqual(deltaEvents, [{ kind: 'text_delta', text: 'Checking Jira ' }]);

  const assistantEvents = parseClaudeStreamLine(
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'twg jira list' } },
          { type: 'text', text: 'Found 3 open issues.' },
        ],
      },
    })
  );
  assert.equal(assistantEvents.length, 2);
  assert.equal(assistantEvents[0].kind, 'tool_use');
  assert.equal(assistantEvents[1].kind, 'assistant_text');

  const toolResultEvents = parseClaudeStreamLine(
    JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false }],
      },
    })
  );
  assert.deepEqual(toolResultEvents, [{ kind: 'tool_result', toolUseId: 'tu-1', isError: false }]);

  const toolResultWithArrayOut = parseClaudeStreamLine(
    JSON.stringify({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-2',
            is_error: false,
            content: [{ type: 'text', text: 'FWP-172 assigned' }],
          },
        ],
      },
    })
  );
  assert.deepEqual(toolResultWithArrayOut, [
    { kind: 'tool_result', toolUseId: 'tu-2', isError: false, output: 'FWP-172 assigned' },
  ]);

  const resultEvents = parseClaudeStreamLine(
    JSON.stringify({
      type: 'result',
      session_id: 'sess-123',
      result: 'Done checking Jira.',
      is_error: false,
    })
  );
  assert.deepEqual(resultEvents, [
    { kind: 'result', text: 'Done checking Jira.', sessionId: 'sess-123', isError: false },
  ]);
});

test('buildCodexTurnArgs attaches -i image flags on fresh exec and upload helpers reject traversal', async () => {
  const codexArgs = buildCodexTurnArgs({
    prompt: 'Describe screenshot',
    cwd: 'C:\\repos\\personal',
    imagePaths: ['C:\\data\\uploads\\img-1.png'],
    isFollowUp: false,
    allowEdits: false,
    autoMode: false,
  });
  assert.equal(codexArgs[codexArgs.indexOf('-i') + 1], 'C:\\data\\uploads\\img-1.png');

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-helper-test-'));
  const prevDataDir = process.env.OFFICE_OF_AGENTS_DATA_DIR;
  process.env.OFFICE_OF_AGENTS_DATA_DIR = tmpData;
  try {
    const { saveUploadedImage, resolveSafeUploadPath, extractAttachedImagePaths } = await import(
      `../../dist-server/server/uploads.js?ts=${Date.now()}`
    );
    // 1x1 transparent PNG
    const onePxPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const saved = saveUploadedImage({ name: 'shot.png', dataUrl: onePxPng });
    assert.ok(saved.url.startsWith('/api/uploads/'));
    assert.equal(fs.existsSync(saved.filePath), true);

    const safe = resolveSafeUploadPath(saved.filename);
    assert.ok(safe);
    assert.equal(safe.mimeType, 'image/png');
    assert.equal(resolveSafeUploadPath('../secret.png'), null);
    assert.equal(resolveSafeUploadPath('..\\secret.png'), null);

    const extracted = extractAttachedImagePaths(
      `Look at this:\n![shot.png](${saved.url})\n[Attached image file: ${saved.filePath}]\n[Attached image file: C:\\Windows\\win.ini]`
    );
    assert.deepEqual(extracted, [path.resolve(saved.filePath)]);
  } finally {
    if (prevDataDir === undefined) delete process.env.OFFICE_OF_AGENTS_DATA_DIR;
    else process.env.OFFICE_OF_AGENTS_DATA_DIR = prevDataDir;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
