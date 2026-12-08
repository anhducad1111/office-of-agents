import type { AgentSession, DiscoveryHealth } from '../../shared/types.js';
import { discoverClaudeSessions } from './claudeAdapter.js';
import { discoverCodexSessions } from './codexAdapter.js';
import { discoverGeminiSessions } from './geminiAdapter.js';

export async function discoverAllExternalSessions(): Promise<{
  sessions: AgentSession[];
  health: DiscoveryHealth;
}> {
  const [claudeRes, codexRes, geminiRes] = await Promise.all([
    discoverClaudeSessions(),
    discoverCodexSessions(),
    discoverGeminiSessions(),
  ]);

  // Deduplicate and sort: working/waiting first, then live processes, then most recently updated
  const statusWeight: Record<string, number> = {
    working: 0,
    waiting: 1,
    idle: 2,
    error: 3,
    offline: 4,
  };

  const sessions = [...claudeRes.sessions, ...codexRes.sessions, ...geminiRes.sessions].sort((a, b) => {
    const sw = (statusWeight[a.status] ?? 9) - (statusWeight[b.status] ?? 9);
    if (sw !== 0) return sw;
    if (a.isLiveProcess !== b.isLiveProcess) return a.isLiveProcess ? -1 : 1;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });

  const health: DiscoveryHealth = {
    claude: { ok: claudeRes.ok, count: claudeRes.sessions.length, detail: claudeRes.detail },
    codex: { ok: codexRes.ok, count: codexRes.sessions.length, detail: codexRes.detail },
    gemini: { ok: geminiRes.ok, count: geminiRes.sessions.length, detail: geminiRes.detail },
    lastScanAt: new Date().toISOString(),
  };

  return { sessions, health };
}
