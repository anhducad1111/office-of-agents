interface LsEndpointInfo {
  address: string;
  csrfToken: string;
  source: 'env';
}

/**
 * Only use official environment variables exposed to the host session
 * (`ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`). Never scrape daemon hub files.
 */
function discoverLsEndpoint(): LsEndpointInfo | null {
  const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (envAddr && envCsrf) {
    return {
      address: envAddr,
      csrfToken: envCsrf,
      source: 'env',
    };
  }
  return null;
}

/**
 * Expose safe connection status only — NEVER expose csrfToken to REST/WS callers.
 */
export function getLsConnectionInfo(): {
  available: boolean;
  lsAddress: string | null;
  source: 'env' | 'none';
} {
  const info = discoverLsEndpoint();
  if (!info) {
    return { available: false, lsAddress: null, source: 'none' };
  }
  return {
    available: true,
    lsAddress: info.address,
    source: info.source,
  };
}

async function callConversationService<T>(
  method: 'ListConversations' | 'GetConversation' | 'CreateConversation' | 'UpdateConversation',
  body: Record<string, unknown>
): Promise<{ ok: boolean; data?: T; detail?: string }> {
  const endpoint = discoverLsEndpoint();
  if (!endpoint) {
    return { ok: false, detail: 'Antigravity Language Server endpoint not active on this host' };
  }
  const url = `http://${endpoint.address}/product.v1.ConversationService/${method}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': endpoint.csrfToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // non-json
    }
    if (!res.ok) {
      const msg =
        typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.detail === 'string'
            ? parsed.detail
            : `ConversationService/${method} returned HTTP ${res.status}`;
      return { ok: false, detail: msg };
    }
    return { ok: true, data: parsed as T };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : `ConversationService/${method} request failed`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function listLsConversations(params?: {
  pageSize?: number;
  projectId?: string;
  parentConversationId?: string;
  includeArchived?: boolean;
}): Promise<{ ok: boolean; lsAddress: string | null; conversations: unknown[]; detail?: string }> {
  const conn = getLsConnectionInfo();
  const payload: Record<string, unknown> = {
    pageSize: Math.min(100, Math.max(1, params?.pageSize ?? 25)),
    includeArchived: Boolean(params?.includeArchived),
  };
  if (params?.projectId) payload.projectId = params.projectId;
  if (params?.parentConversationId !== undefined) {
    payload.parentConversationId = params.parentConversationId;
  }
  const out = await callConversationService<{ conversations?: unknown[] }>('ListConversations', payload);
  if (!out.ok) {
    return { ok: false, lsAddress: conn.lsAddress, conversations: [], detail: out.detail };
  }
  return {
    ok: true,
    lsAddress: conn.lsAddress,
    conversations: Array.isArray(out.data?.conversations) ? out.data.conversations : [],
  };
}

export async function getLsConversation(conversationId: string): Promise<{
  ok: boolean;
  conversation?: Record<string, unknown>;
  detail?: string;
}> {
  const out = await callConversationService<{ conversation?: Record<string, unknown> }>(
    'GetConversation',
    { conversationId }
  );
  if (!out.ok) return { ok: false, detail: out.detail };
  return { ok: true, conversation: out.data?.conversation };
}

export async function createLsConversation(params: {
  title?: string;
  projectId?: string;
  model?: string;
  tags?: string[];
  promptText?: string;
}): Promise<{ ok: boolean; conversation?: Record<string, unknown>; detail?: string }> {
  const payload: Record<string, unknown> = {};
  if (params.title?.trim()) payload.title = params.title.trim();
  if (params.projectId?.trim()) payload.projectId = params.projectId.trim();
  if (params.model?.trim()) payload.model = params.model.trim();
  if (Array.isArray(params.tags) && params.tags.length > 0) payload.tags = params.tags;
  if (params.promptText?.trim()) {
    payload.prompt = [{ text: params.promptText.trim() }];
  }
  const out = await callConversationService<{ conversation?: Record<string, unknown> }>(
    'CreateConversation',
    payload
  );
  if (!out.ok) return { ok: false, detail: out.detail };
  return { ok: true, conversation: out.data?.conversation };
}

export async function updateLsConversation(params: {
  conversationId: string;
  title?: string;
  tags?: string[];
  pinned?: boolean;
  archived?: boolean;
}): Promise<{ ok: boolean; detail?: string }> {
  const payload: Record<string, unknown> = { conversationId: params.conversationId };
  if (params.title !== undefined) payload.title = params.title;
  if (params.tags !== undefined) payload.tags = params.tags;
  if (params.pinned !== undefined) payload.pinned = params.pinned;
  if (params.archived !== undefined) payload.archived = params.archived;
  const out = await callConversationService('UpdateConversation', payload);
  return { ok: out.ok, detail: out.detail };
}
