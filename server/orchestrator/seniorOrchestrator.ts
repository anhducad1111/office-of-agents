import type { AgentProvider, AgentSession, HistoricalConversationSummary } from '../../shared/types.js';
import { truncate } from '../discovery/helpers.js';

export type SeniorOrchestrationAction =
  | {
      action: 'spawn_middle';
      provider?: AgentProvider;
      name?: string;
      role?: string;
      cwd?: string;
      model?: string;
      allowEdits?: boolean;
      autoMode?: boolean;
      prompt: string;
    }
  | {
      action: 'resume_middle';
      provider: AgentProvider;
      rawId: string;
      cwd?: string;
      model?: string;
      allowEdits?: boolean;
      autoMode?: boolean;
      prompt?: string;
    };

/**
 * Wrap the user message for a Tier 1 Senior Coordinator with live workspace, worker, and local
 * history context so the Senior can reply directly or delegate via fenced orchestrate blocks.
 */
export function buildSeniorCoordinatorPrompt(params: {
  senior: AgentSession;
  userMessage: string;
  workspaces: string[];
  activeAgents: AgentSession[];
  recentHistory: HistoricalConversationSummary[];
}): string {
  const { senior, userMessage, workspaces, activeAgents, recentHistory } = params;
  const activeWorkers = activeAgents
    .filter((a) => a.id !== senior.id && !a.isMeetingOnly)
    .slice(0, 12)
    .map(
      (a) =>
        `- ${a.name} (${a.provider}, tier=${a.hierarchy?.tier ?? 2}, status=${a.status}, cwd=${a.cwd}, rawId=${a.rawId})`
    )
    .join('\n');

  const historyLines = recentHistory
    .slice(0, 8)
    .map(
      (h) =>
        `- provider="${h.provider}" rawId="${h.rawId}" title="${truncate(h.title, 70)}" cwd="${h.cwd}"`
    )
    .join('\n');

  const repoList = workspaces.slice(0, 10).join(', ') || senior.cwd;

  return [
    `[SENIOR COORDINATOR CONTEXT: ${senior.name}]`,
    `Active repository (cwd): ${senior.cwd}`,
    `Known local repositories: ${repoList}`,
    activeWorkers ? `Active office agents:\n${activeWorkers}` : 'Active office agents: none',
    historyLines
      ? `Recent local ${senior.provider} conversations (recallable by rawId):\n${historyLines}`
      : `Recent local ${senior.provider} conversations: none`,
    '',
    'To automatically launch a new Middle specialist or recall/resume a historical conversation in the 3D office,',
    'emit one or more fenced ```orchestrate JSON blocks in your reply:',
    '```orchestrate',
    '{"action":"spawn_middle","provider":"' +
      senior.provider +
      '","name":"Worker Name","role":"Specialist Role","cwd":"' +
      senior.cwd +
      '","allowEdits":true,"prompt":"Concrete engineering task"}',
    '```',
    'or to recall an existing historical session:',
    '```orchestrate',
    '{"action":"resume_middle","provider":"' +
      senior.provider +
      '","rawId":"<rawId>","cwd":"' +
      senior.cwd +
      '","allowEdits":true,"prompt":"Follow-up instruction"}',
    '```',
    'Only emit ```orchestrate blocks when Duke asks to start, delegate, or recall work. Answer directly otherwise.',
    'Follow docs/CLI_COMMAND_REFERENCE.md and docs/SAFE_INVOCATION_RULES.md — always delegate workers via ```orchestrate blocks rather than invoking raw claude/agy/codex CLIs from bash.',
    '',
    `Director Duke's message:\n${userMessage}`,
  ].join('\n');
}

/**
 * Extract fenced ```orchestrate ... ``` JSON actions from a Senior Coordinator's reply text
 * without throwing on malformed JSON blocks.
 */
export function parseSeniorOrchestrationActions(replyText: string): {
  actions: SeniorOrchestrationAction[];
  cleanedText: string;
} {
  const actions: SeniorOrchestrationAction[] = [];
  const blockRe = /```orchestrate\s*\r?\n([\s\S]*?)```/gi;

  const cleanedText = replyText
    .replace(blockRe, (_full, jsonBody: string) => {
      try {
        const parsed = JSON.parse(jsonBody.trim()) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return '';
        if (parsed.action === 'spawn_middle' && typeof parsed.prompt === 'string' && parsed.prompt.trim()) {
          const providerRaw = parsed.provider;
          const provider: AgentProvider | undefined =
            providerRaw === 'claude' || providerRaw === 'codex' || providerRaw === 'gemini'
              ? providerRaw
              : undefined;
          actions.push({
            action: 'spawn_middle',
            provider,
            name: typeof parsed.name === 'string' ? parsed.name.trim() : undefined,
            role: typeof parsed.role === 'string' ? parsed.role.trim() : undefined,
            cwd: typeof parsed.cwd === 'string' ? parsed.cwd.trim() : undefined,
            model: typeof parsed.model === 'string' ? parsed.model.trim() : undefined,
            allowEdits: typeof parsed.allowEdits === 'boolean' ? parsed.allowEdits : undefined,
            autoMode: typeof parsed.autoMode === 'boolean' ? parsed.autoMode : undefined,
            prompt: parsed.prompt.trim(),
          });
        } else if (
          parsed.action === 'resume_middle' &&
          typeof parsed.rawId === 'string' &&
          parsed.rawId.trim() &&
          (parsed.provider === 'claude' || parsed.provider === 'codex' || parsed.provider === 'gemini')
        ) {
          actions.push({
            action: 'resume_middle',
            provider: parsed.provider,
            rawId: parsed.rawId.trim(),
            cwd: typeof parsed.cwd === 'string' ? parsed.cwd.trim() : undefined,
            model: typeof parsed.model === 'string' ? parsed.model.trim() : undefined,
            allowEdits: typeof parsed.allowEdits === 'boolean' ? parsed.allowEdits : undefined,
            autoMode: typeof parsed.autoMode === 'boolean' ? parsed.autoMode : undefined,
            prompt: typeof parsed.prompt === 'string' ? parsed.prompt.trim() : undefined,
          });
        }
      } catch {
        // Ignore malformed orchestrate JSON blocks gracefully
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { actions, cleanedText };
}
