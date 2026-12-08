import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discoverAllExternalSessions } from '../../dist-server/server/discovery/index.js';
import { MeetingAlreadyActiveError, RoomStore } from '../../dist-server/server/scrum/roomStore.js';

test('discoverAllExternalSessions returns unified health and sessions across providers', async () => {
  const { sessions, health } = await discoverAllExternalSessions();
  assert.ok(Array.isArray(sessions));
  assert.ok(health.lastScanAt);
  assert.equal(typeof health.claude.count, 'number');
  assert.equal(typeof health.codex.count, 'number');
  assert.equal(typeof health.gemini.count, 'number');
  for (const s of sessions) {
    assert.ok(['claude', 'codex', 'gemini'].includes(s.provider));
    assert.ok(s.id.startsWith(`${s.provider}:`));
    // Ensure internal Claude SDK / claude-mem observer sessions are excluded
    if (s.provider === 'claude') {
      assert.notEqual(s.source, 'sdk');
      assert.equal(s.cwd.includes('/.claude-mem/'), false);
      assert.equal(s.cwd.includes('/observer-sessions/'), false);
    }
    // Ensure completed peer-relay codex exec threads are filtered out
    if (s.provider === 'codex' && s.status !== 'working') {
      assert.equal(s.name.startsWith('[From Claude Code session'), false);
    }
  }
});

test('RoomStore meeting lifecycle and sprint task CRUD work end-to-end', async () => {
  const store = new RoomStore();
  await store.refreshDiscovery();
  const agents = store.getAgents();

  // Verify active-desk / attention-corner / <4h rest-lounge / >4h exclusion invariants
  for (const a of agents) {
    if (a.zone === 'desk') {
      assert.ok(a.status === 'working' || a.isPinnedSenior);
    } else if (a.zone === 'attention') {
      assert.equal(a.status, 'waiting');
    } else if (a.zone === 'rest') {
      assert.ok(a.inactiveHours <= 4 || a.isHistorical);
    }
  }

  // Create, assign a role, click "Do It" (auto-moves to Review), Revise, Approve -> Done, and delete
  const task = store.createTask({
    title: 'Verify multi-agent Scrum integration',
    description: 'Ensure Claude, Codex, and Gemini sessions appear in the 3D room',
    assigneeRole: 'Dev',
    provider: 'claude',
    priority: 'high',
  });
  assert.equal(task.status, 'backlog');
  assert.equal(task.assigneeRole, 'Dev');

  const runOut = await store.runTask(task.id, { dryRun: true, allowEdits: true });
  assert.equal(runOut.ok, true);
  assert.ok(runOut.agentId, 'Running a role-assigned backlog task must spawn/bind an agent');
  assert.equal(runOut.task.status, 'review', 'Completed task must automatically move to Review');
  assert.ok(runOut.task.resultSummary && runOut.task.resultSummary.length > 0);

  const reviseOut = await store.reviseTask(task.id, 'Please also verify error handling', {
    dryRun: true,
    allowEdits: true,
  });
  assert.equal(reviseOut.ok, true);
  assert.equal(reviseOut.task.revisionCount, 1);
  assert.equal(reviseOut.task.status, 'review', 'Revised task must return to Review after completion');
  assert.ok(reviseOut.task.revisionNotes?.includes('Please also verify error handling'));

  const approved = store.approveTask(task.id);
  assert.equal(approved?.status, 'done', 'Approved review task must move cleanly to Done');
  // Clean up the spawned task specialist so agent counts stay tidy for subsequent assertions
  if (runOut.agentId) {
    store.removeManagedAgent(runOut.agentId);
  }

  // Convene role-based meeting with fresh isolated specialist sessions (desk agents untouched)
  const testCwd = process.cwd();
  const expectedRepo = path.basename(testCwd);
  const deskBefore = store.getAgents().filter((a) => a.zone === 'desk').map((a) => a.id);
  const meeting = store.startMeeting({
    mode: 'planning',
    topic: 'Design RBAC schema and API migration',
    cwd: testCwd,
    roles: [
      { role: 'Tech Lead', provider: 'gemini' },
      { role: 'Backend', provider: 'claude' },
      { role: 'DB Architect', provider: 'codex' },
    ],
    autoStartRound: false,
  });
  assert.equal(meeting.active, true);
  assert.equal(meeting.cwd, testCwd);
  assert.equal(meeting.repoName, expectedRepo);
  assert.equal(meeting.participantIds.length, 3);

  // Starting a second meeting while current is still active must throw MeetingAlreadyActiveError
  assert.throws(
    () =>
      store.startMeeting({
        mode: 'scrum',
        topic: 'Second conflicting meeting',
        roles: [{ role: 'Backend', provider: 'claude' }],
        autoStartRound: false,
      }),
    MeetingAlreadyActiveError
  );

  // Confirm existing desk agents were NOT pulled into the meeting
  const afterStart = store.getAgents();
  for (const deskId of deskBefore) {
    const found = afterStart.find((a) => a.id === deskId);
    assert.equal(found?.zone, 'desk', 'Existing desk agents must stay undisturbed');
  }
  const meetingSpecialists = afterStart.filter((a) => a.zone === 'meeting');
  assert.equal(meetingSpecialists.length, 3);
  assert.ok(meetingSpecialists.every((a) => a.isMeetingOnly));

  // Dry-run broadcast & dry-run turn-by-turn roundtable inside meeting
  const broadcast = await store.broadcastToMeeting({
    message: 'Dry run test directive',
    dryRun: true,
  });
  assert.equal(broadcast.dispatches.length, 3);

  const roundtable = await store.startMeetingRoundtable({
    message: 'Dry run roundtable alignment',
    dryRun: true,
  });
  assert.equal(roundtable.ok, true);
  assert.equal(roundtable.round, 1);

  // @mention direct routing: only the mentioned specialist should respond
  const targetSpecialist = meetingSpecialists[1];
  const beforeMentionCount = store.getSnapshot().meeting?.messages.length ?? 0;
  const directMention = await store.startMeetingRoundtable({
    message: `@${targetSpecialist.name} verify index strategy`,
    dryRun: true,
  });
  assert.equal(directMention.ok, true);
  const afterMentionMsgs = (store.getSnapshot().meeting?.messages ?? []).slice(beforeMentionCount);
  const mentionAgentReplies = afterMentionMsgs.filter((m) => m.senderId !== 'user' && m.senderId !== 'system');
  assert.equal(mentionAgentReplies.length, 1, 'Direct @mention should only route to mentioned specialist');
  assert.equal(mentionAgentReplies[0].senderId, targetSpecialist.id);

  // Per-agent mute toggle: muted specialist should be skipped during roundtable
  const mutedMeeting = store.toggleMuteParticipant(targetSpecialist.id);
  assert.ok(mutedMeeting?.mutedIds?.includes(targetSpecialist.id));

  const beforeMutedRound = store.getSnapshot().meeting?.messages.length ?? 0;
  await store.startMeetingRoundtable({
    message: 'Unmuted specialists weigh in',
    dryRun: true,
  });
  const afterMutedMsgs = (store.getSnapshot().meeting?.messages ?? []).slice(beforeMutedRound);
  const unmutedReplies = afterMutedMsgs.filter((m) => m.senderId !== 'user' && m.senderId !== 'system');
  assert.equal(unmutedReplies.length, 2, 'Muted specialist must be skipped');
  assert.equal(
    unmutedReplies.some((m) => m.senderId === targetSpecialist.id),
    false
  );

  const unmutedMeeting = store.toggleMuteParticipant(targetSpecialist.id);
  assert.equal(unmutedMeeting?.mutedIds?.includes(targetSpecialist.id), false);

  // Test sequential scheduled execution pipeline (auto role order + custom stepPrompts + skip/retry)
  const firstStepId = meetingSpecialists[0].id;
  const execOut = await store.startMeetingExecution({
    allowEdits: true,
    dryRun: true,
    note: 'Implement schema, write tests, then review',
    stepPrompts: { [firstStepId]: 'Focus strictly on index migration SQL' },
  });
  assert.equal(execOut.ok, true);
  assert.equal(execOut.steps, 3);
  const execState = store.getSnapshot().meeting?.execution;
  assert.ok(execState, 'Execution state should be stored on meeting');
  assert.equal(execState.running, false);
  assert.equal(execState.steps.length, 3);
  assert.ok(execState.steps.every((s) => s.status === 'done'));
  assert.equal(
    execState.steps.find((s) => s.agentId === firstStepId)?.customPrompt,
    'Focus strictly on index migration SQL'
  );

  // Test step-level skip & dry-run retry recovery
  const skipOut = store.skipExecutionStep(firstStepId);
  assert.equal(skipOut.ok, true);
  assert.equal(
    store.getSnapshot().meeting?.execution?.steps.find((s) => s.agentId === firstStepId)?.status,
    'skipped'
  );
  const retryOut = await store.retryExecutionStep(firstStepId, { dryRun: true });
  assert.equal(retryOut.ok, true);
  assert.equal(
    store.getSnapshot().meeting?.execution?.steps.find((s) => s.agentId === firstStepId)?.status,
    'done'
  );
  const execMsgs = (store.getSnapshot().meeting?.messages ?? []).filter(
    (m) => m.kind === 'execution'
  );
  assert.equal(
    execMsgs.length,
    4,
    '3 scheduled steps + 1 retried step must post traceable updates into Meeting Chat'
  );
  assert.equal(execMsgs[0].executionStep?.index, 1);
  assert.equal(execMsgs[2].executionStep?.index, 3);

  const planned = store.generateMeetingPlannedActions();
  assert.equal(planned.length, 3, 'Planned actions should include all 3 unmuted participants');
  assert.equal(planned[0].order, 1);
  assert.ok(planned[0].summary.length > 0);

  const draft = store.generateMeetingConclusionDraft();
  assert.ok(draft.includes('Design RBAC schema and API migration'));

  const ended = store.endMeeting({
    conclusion: 'Agreed on RBAC tables + JWT middleware migration.',
  });
  assert.equal(ended?.active, false);
  assert.equal(ended?.conclusion, 'Agreed on RBAC tables + JWT middleware migration.');
  assert.ok(ended?.noteFilePath && fs.existsSync(ended.noteFilePath), 'Markdown meeting note must be written');
  const noteMd = fs.readFileSync(ended.noteFilePath, 'utf8');
  assert.ok(noteMd.includes('Agreed on RBAC tables + JWT middleware migration.'));
  fs.unlinkSync(ended.noteFilePath);

  assert.equal(store.getSnapshot().meeting, null);
  assert.ok(store.getSnapshot().meetingHistory.some((h) => h.id === ended.id));
  // Meeting specialists should move to the Rest Lounge (not vanish out the door!) on adjourn
  const meetingAlumni = store.getAgents().filter((a) => a.isMeetingOnly);
  assert.ok(meetingAlumni.length >= 3, 'Meeting specialists should stay in the Rest Lounge after adjourn');
  assert.ok(
    meetingAlumni.every((a) => a.zone === 'rest' && a.inMeeting === false),
    'Meeting specialists should be resting in the Rest Lounge after adjourn'
  );

  // Saying bye to a resting agent removes them from the office cleanly
  const departingTarget = meetingAlumni[0];
  assert.equal(store.removeManagedAgent(departingTarget.id), true);
  assert.equal(
    store.getAgents().some((a) => a.id === departingTarget.id),
    false,
    'Dismissed resting agent should leave the office'
  );

  // Dismissing all resting agents & restoring dismissed external sessions cleanly
  const restBeforeClear = store.getAgents().filter((a) => a.zone === 'rest').length;
  const clearedCount = store.dismissAllRestingAgents();
  assert.equal(clearedCount, restBeforeClear);
  assert.equal(store.getAgents().filter((a) => a.zone === 'rest').length, 0);
  const restored = store.restoreDismissedAgents();
  assert.equal(typeof restored, 'number');
  assert.equal(store.getSnapshot().dismissedCount, 0);

  // Resume concluded meeting: must re-gather participants & preserve prior chat history
  const prevMsgCount = ended.messages.length;
  const resumed = store.resumeMeeting(ended.id);
  assert.equal(resumed.id, ended.id);
  assert.equal(resumed.active, true);
  assert.equal(resumed.participantIds.length, 3, 'Should re-gather all 3 specialists');
  assert.equal(resumed.messages.length, prevMsgCount + 1, 'Should preserve prior transcript + resume notice');
  assert.equal(
    store.getSnapshot().meetingHistory.some((h) => h.id === ended.id),
    false,
    'Resumed meeting should move from ended history to active meeting'
  );
  // End resumed meeting and verify history is updated in place without duplicates
  const reEnded = store.endMeeting({ conclusion: 'Follow-up agreed on migration order.' });
  assert.equal(reEnded?.id, ended.id);
  if (reEnded?.noteFilePath && fs.existsSync(reEnded.noteFilePath)) {
    fs.unlinkSync(reEnded.noteFilePath);
  }
  assert.equal(
    store.getSnapshot().meetingHistory.filter((h) => h.id === ended.id).length,
    1,
    'Re-ending resumed meeting must not create duplicate history entries'
  );

  // Test preset unique human names + persistent custom rename & reset
  if (agents.length > 0) {
    const names = agents.map((a) => a.name);
    assert.equal(new Set(names).size, names.length, 'Preset agent names must be unique');
    const target = agents[0];
    const presetName = target.name;
    const renamed = store.renameAgent(target.id, 'CustomLead');
    assert.equal(renamed?.name, 'CustomLead');
    const reset = store.renameAgent(target.id, '');
    assert.equal(reset?.name, presetName);
  }

  // Cleanup created task & test meeting record so unit tests don't clutter room-state.json
  assert.equal(store.deleteMeetingRecord(ended.id), true);
  assert.equal(store.deleteTask(task.id), true);
});
