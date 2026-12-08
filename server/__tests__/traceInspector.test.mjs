import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyToolAction,
  formatSystemMessageEntry,
  formatToolArgSummary,
  loadAgentTraceDetails,
  unquoteArg,
} from '../../dist-server/server/discovery/traceInspector.js';

test('formatToolArgSummary formats file paths, commands, queries, and URLs', () => {
  assert.equal(
    formatToolArgSummary('read_file', {
      Path: 'c:\\repos\\office-of-agents\\shared\\types.ts',
      StartLine: 10,
      EndLine: 45,
    }),
    'types.ts:10-45'
  );
  assert.equal(
    formatToolArgSummary('Bash', { command: 'npm run typecheck && npm test' }),
    'npm run typecheck && npm test'
  );
  assert.equal(
    formatToolArgSummary('WebSearch', { query: 'LoRaWAN payload decoder Tektelic' }),
    'LoRaWAN payload decoder Tektelic'
  );
  assert.equal(
    formatToolArgSummary('WebFetch', { url: 'https://github.com/TheThingsNetwork/lorawan-devices' }),
    'https://github.com/TheThingsNetwork/lorawan-devices'
  );
  assert.equal(
    formatToolArgSummary('run_command', { CommandLine: 'git status --short' }),
    'git status --short'
  );
});

test('loadAgentTraceDetails parses Antigravity transcript.jsonl tool calls and tokens', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-trace-test-'));
  const rawId = 'conv-1111-2222';
  const logsDir = path.join(tmpDir, 'brain', rawId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const entries = [
    {
      type: 'USER_INPUT',
      created_at: '2026-12-07T10:00:00.000Z',
      content: '<USER_REQUEST>\nInspect package.json and run unit tests\n</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-07T10:00:35.000Z',
      model: 'gemini-2.5-pro',
      input_tokens: 1200,
      output_tokens: 300,
      cache_read_tokens: 500,
      content: 'Checking package.json first.',
      tool_calls: [
        {
          id: 'tc-1',
          name: 'read_file',
          args: { Path: 'c:\\repos\\demo\\package.json', StartLine: 1, EndLine: 50 },
        },
        {
          id: 'tc-2',
          name: 'run_command',
          args: { CommandLine: 'npm test' },
        },
      ],
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-07T10:01:06.000Z',
      model: 'gemini-2.5-pro',
      input_tokens: 800,
      output_tokens: 200,
      cache_read_tokens: 0,
      content: 'All tests passed.',
    },
  ];
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n'),
    'utf8'
  );

  try {
    const trace = loadAgentTraceDetails({
      provider: 'gemini',
      rawId,
      agentId: `gemini:${rawId}`,
      agyDataDir: tmpDir,
    });

    assert.ok(trace);
    assert.equal(trace.initialPrompt, 'Inspect package.json and run unit tests');
    assert.equal(trace.model, 'gemini-2.5-pro');
    assert.equal(trace.durationMs, 66000);
    assert.equal(trace.totalTokens, 3000);
    assert.equal(trace.toolCalls.length, 2);
    assert.equal(trace.toolCalls[0].toolName, 'read_file');
    assert.equal(trace.toolCalls[0].summary, 'package.json:1-50');
    assert.equal(trace.toolCalls[1].toolName, 'run_command');
    assert.equal(trace.toolCalls[1].summary, 'npm test');
    assert.equal(trace.currentAction, 'Ran npm test');
    assert.ok(trace.transcript.length >= 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadAgentTraceDetails parses Claude Code subagent jsonl + meta.json with tool statuses', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-trace-test-'));
  const subDir = path.join(tmpDir, 'projects', 'demo-slug', 'parent-session-1', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });

  const subId = 'sub123';
  const rawId = `parent-session-1:${subId}`;

  fs.writeFileSync(
    path.join(subDir, `agent-${subId}.meta.json`),
    JSON.stringify({
      agentType: 'general-purpose',
      description: 'Find skills for LoRaWAN decoder work',
      pickedEffortModel: 'claude-sonnet-4-5',
      finished: true,
    }),
    'utf8'
  );

  const lines = [
    {
      type: 'user',
      timestamp: '2026-12-07T11:00:00.000Z',
      message: {
        role: 'user',
        content: 'Search for LoRaWAN decoder repositories.',
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-07T11:00:25.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 4000,
          output_tokens: 250,
        },
        content: [
          {
            type: 'tool_use',
            id: 'tu-1',
            name: 'WebSearch',
            input: { query: 'TheThingsNetwork lorawan-devices' },
          },
          {
            type: 'tool_use',
            id: 'tu-2',
            name: 'Bash',
            input: { command: 'curl https://example.invalid' },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-07T11:01:06.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: 'Found repo' },
          { type: 'tool_result', tool_use_id: 'tu-2', is_error: true, content: 'DNS error' },
        ],
      },
    },
  ];

  fs.writeFileSync(
    path.join(subDir, `agent-${subId}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join('\n'),
    'utf8'
  );

  try {
    const trace = loadAgentTraceDetails({
      provider: 'claude',
      rawId,
      agentId: `claude-sub:${subId}`,
      claudeHome: tmpDir,
    });

    assert.ok(trace);
    assert.equal(trace.subagentType, 'general-purpose');
    assert.equal(trace.title, 'Find skills for LoRaWAN decoder work');
    assert.equal(trace.model, 'claude-sonnet-4-5');
    assert.equal(trace.initialPrompt, 'Search for LoRaWAN decoder repositories.');
    assert.equal(trace.totalTokens, 5450);
    assert.equal(trace.durationMs, 66000);
    assert.equal(trace.toolCalls.length, 2);
    assert.equal(trace.toolCalls[0].toolName, 'WebSearch');
    assert.equal(trace.toolCalls[0].summary, 'TheThingsNetwork lorawan-devices');
    assert.equal(trace.toolCalls[0].status, 'done');
    assert.equal(trace.toolCalls[1].toolName, 'Bash');
    assert.equal(trace.toolCalls[1].status, 'error');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unquoteArg & classifyToolAction structure Antigravity tool steps, diff counts, and suppress GENERIC chat spam', () => {
  assert.equal(unquoteArg('"c:\\\\repos\\\\personal\\\\foo.ts"'), 'c:\\repos\\personal\\foo.ts');

  const analyzed = classifyToolAction('read_file', {
    Path: '"c:\\\\repos\\\\geminiAdapter.ts"',
    StartLine: '110',
    EndLine: '255',
  });
  assert.equal(analyzed.verb, 'Analyzed');
  assert.equal(analyzed.fileExt, 'TS');
  assert.equal(analyzed.target, 'geminiAdapter.ts #L110-255');

  const edited = classifyToolAction('edit_file', {
    Path: '"c:\\\\repos\\\\AgentAvatar.tsx"',
  });
  assert.equal(edited.verb, 'Edited');
  assert.equal(edited.fileExt, 'TSX');
  assert.equal(edited.target, 'AgentAvatar.tsx');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ide-trace-'));
  const rawId = 'conv-ide-9999';
  const logsDir = path.join(tmpDir, 'brain', rawId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const entries = [
    {
      type: 'USER_INPUT',
      created_at: '2026-12-07T12:00:00.000Z',
      content: '<USER_REQUEST>\nFix UI trace\n</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-07T12:00:10.000Z',
      tool_calls: [
        {
          name: 'update_focus',
          args: { focus: 'Editing AgentAvatar trace cards' },
        },
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: 'Add backend traceInspector', status: 'done' },
              { title: 'Build frontend trace timeline', status: 'in_progress' },
            ],
          },
        },
        {
          name: 'edit_file',
          args: { Path: '"c:\\\\repos\\\\AgentAvatar.tsx"' },
        },
      ],
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-07T12:00:12.000Z',
      content: 'Created At: 2026-12-07T12:00:11Z\nCompleted At: 2026-12-07T12:00:12Z\nApplied edits (+39/-4 lines).',
    },
  ];

  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n'),
    'utf8'
  );

  try {
    const trace = loadAgentTraceDetails({
      provider: 'gemini',
      rawId,
      agyDataDir: tmpDir,
    });
    assert.ok(trace);
    assert.equal(trace.currentFocus, 'Editing AgentAvatar trace cards');
    assert.equal(trace.planSteps?.length, 2);
    assert.equal(trace.planSteps?.[0].status, 'done');
    assert.equal(trace.planSteps?.[1].status, 'in_progress');

    // update_focus and update_steps must NOT clutter toolCalls
    assert.equal(trace.toolCalls.length, 1);
    assert.equal(trace.toolCalls[0].verb, 'Edited');
    assert.equal(trace.toolCalls[0].target, 'AgentAvatar.tsx');
    assert.equal(trace.toolCalls[0].addedLines, 39);
    assert.equal(trace.toolCalls[0].removedLines, 4);
    assert.ok(trace.toolCalls[0].output?.includes('(+39/-4 lines)'));

    // Raw GENERIC text must NEVER become an assistant chat bubble
    const assistantBubbles = trace.transcript.filter((t) => t.kind === 'assistant');
    assert.equal(assistantBubbles.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatSystemMessageEntry compacts task notices, skips harness boilerplate, and trace preserves Markdown newlines', () => {
  const skipped = formatSystemMessageEntry(
    'The following is a <SYSTEM_MESSAGE>\n[plan review due] 30 invocations have run.'
  );
  assert.equal(skipped.skip, true);

  const skippedPlan = formatSystemMessageEntry(
    'Plan mode is on: this turn runs on the planning model.'
  );
  assert.equal(skippedPlan.skip, true);

  const compactedTask = formatSystemMessageEntry(
    'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T07:11:05Z sender=abc/task-681 priority=MESSAGE_PRIORITY_HIGH content=Task id "abc/task-681" finished with result:\nCommand exited with code 1.\n</SYSTEM_MESSAGE>'
  );
  assert.equal(compactedTask.skip, false);
  assert.equal(compactedTask.label, 'Task');
  assert.equal(compactedTask.summary, 'task-681 finished (exit 1)');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-md-sys-'));
  const rawId = 'conv-md-7777';
  const logsDir = path.join(tmpDir, 'brain', rawId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const entries = [
    {
      type: 'USER_INPUT',
      created_at: '2026-12-07T14:00:00.000Z',
      content: '<USER_REQUEST>\nSummarize results\n</USER_REQUEST>',
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-07T14:00:02.000Z',
      content: '<SYSTEM_MESSAGE>\n[plan review due] Call enter_plan_mode now.\n</SYSTEM_MESSAGE>',
    },
    {
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-07T14:00:05.000Z',
      content: '<SYSTEM_MESSAGE>\nTask id "conv/task-689" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-07T14:00:10.000Z',
      content: '### 1. Summary\n- [helpers.ts](file:///c:/repos/helpers.ts)\n- Verified pass',
    },
  ];

  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n'),
    'utf8'
  );

  try {
    const trace = loadAgentTraceDetails({
      provider: 'gemini',
      rawId,
      agyDataDir: tmpDir,
    });
    assert.ok(trace);
    const sysEntries = trace.transcript.filter((t) => t.kind === 'system');
    assert.equal(sysEntries.length, 1);
    assert.equal(sysEntries[0].label, 'Task');
    assert.equal(sysEntries[0].text, 'task-689 finished (exit 0)');

    const assistant = trace.transcript.find((t) => t.kind === 'assistant');
    assert.ok(assistant);
    assert.ok(assistant.text.includes('\n- [helpers.ts](file:///c:/repos/helpers.ts)'));
    assert.equal(trace.transcript.some((t) => t.text.includes('<SYSTEM_MESSAGE>')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadAgentTraceDetails reads real on-disk .jsonl tool calls for managed Claude Seniors and strips coordinator wrapper', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-managed-trace-'));
  const sessionUuid = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb';
  const projDir = path.join(tmpHome, 'projects', 'C--repos-sensa-app');
  fs.mkdirSync(projDir, { recursive: true });

  const lines = [
    {
      type: 'user',
      timestamp: '2026-12-07T08:06:00.000Z',
      message: {
        role: 'user',
        content:
          "[SENIOR COORDINATOR CONTEXT: Claude Main]\nActive repository (cwd): C:\\repos\\sensa-app\n\nDirector Duke's message:\nCheck Jira task progress",
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-07T08:06:15.000Z',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'tool_use', id: 'tu-jira-1', name: 'Bash', input: { command: 'twg jira list' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-07T08:06:20.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-jira-1', is_error: false, content: '3 open' }],
      },
    },
  ];
  fs.writeFileSync(
    path.join(projDir, `${sessionUuid}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join('\n'),
    'utf8'
  );

  try {
    const trace = loadAgentTraceDetails({
      provider: 'claude',
      rawId: sessionUuid,
      agentId: `managed:claude:${sessionUuid}`,
      claudeHome: tmpHome,
      fallbackSession: {
        id: `managed:claude:${sessionUuid}`,
        rawId: sessionUuid,
        provider: 'claude',
        name: 'Claude Main',
        role: 'Senior Coordinator',
        status: 'working',
        source: 'managed',
        sourceLabel: 'Pinned Senior Lead',
        cwd: 'C:\\repos\\sensa-app',
        repoName: 'sensa-app',
        startedAt: '2026-12-07T08:06:00.000Z',
        updatedAt: '2026-12-07T08:06:20.000Z',
        currentTask: 'Check Jira task progress',
        currentAction: 'Ran twg jira list',
        canReceiveMessages: true,
        isLiveProcess: true,
        isManaged: true,
        inMeeting: false,
        zone: 'desk',
        recentActivity: [],
      },
    });
    assert.ok(trace);
    assert.equal(trace.title, 'Claude Main');
    assert.equal(trace.toolCalls.length, 1);
    assert.equal(trace.toolCalls[0].toolName, 'Bash');
    assert.equal(trace.toolCalls[0].summary, 'twg jira list');
    assert.equal(trace.initialPrompt, 'Check Jira task progress');
    assert.equal(trace.transcript[0].text, 'Check Jira task progress');
    assert.equal(trace.currentAction, 'Ran twg jira list');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('classifyToolAction handles PowerShell commands & loadAgentTraceDetails links array tool_result IN/OUT', () => {
  const fullCmd =
    "$env:TWG_AGENT_DEFAULTS='1'; twg jira workitem update FWP-172 --assignee me --json";
  const psAction = classifyToolAction('PowerShell', {
    command: fullCmd,
    description: 'Assign FWP-172 to Duke',
  });
  assert.equal(psAction.verb, 'pwsh');
  assert.equal(psAction.fileExt, undefined);
  assert.equal(psAction.target, 'Assign FWP-172 to Duke');
  assert.equal(psAction.fullInput, fullCmd);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ps-io-'));
  const sessionUuid = 'cccccccc-1111-2222-3333-dddddddddddd';
  const projDir = path.join(tmpHome, 'projects', 'C--repos-sensa-app');
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [
    {
      type: 'user',
      timestamp: '2026-12-07T08:16:00.000Z',
      message: { role: 'user', content: 'assign FWP-172' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-07T08:16:05.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu-ps-1',
            name: 'PowerShell',
            input: { command: fullCmd },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-07T08:16:08.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-ps-1',
            is_error: false,
            content: [{ type: 'text', text: '{"key":"FWP-172","assignee":"Duke Nguyen"}' }],
          },
        ],
      },
    },
  ];
  fs.writeFileSync(
    path.join(projDir, `${sessionUuid}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join('\n'),
    'utf8'
  );

  try {
    const trace = loadAgentTraceDetails({
      provider: 'claude',
      rawId: sessionUuid,
      claudeHome: tmpHome,
    });
    assert.ok(trace);
    assert.equal(trace.toolCalls[0].detail, fullCmd);
    assert.equal(trace.toolCalls[0].output, '{"key":"FWP-172","assignee":"Duke Nguyen"}');
    const trTool = trace.transcript.find((t) => t.kind === 'tool');
    assert.ok(trTool);
    assert.equal(trTool.label, 'pwsh');
    assert.equal(trTool.toolInput, fullCmd);
    assert.equal(trTool.toolOutput, '{"key":"FWP-172","assignee":"Duke Nguyen"}');
    assert.equal(trTool.fileExt, undefined);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
