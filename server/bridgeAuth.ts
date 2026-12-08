import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface BridgeCliOptions {
  port: number;
  bridgeMode: boolean;
  token: string | null;
  uiUrl: string | null;
  extraOrigins: string[];
  openBrowser: boolean;
}

export function parseBridgeCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): BridgeCliOptions {
  let port = Number(env.PORT || 4310);
  let bridgeMode = env.BRIDGE_MODE === '1' || env.BRIDGE_MODE === 'true';
  let explicitToken: string | null = env.BRIDGE_TOKEN?.trim() || null;
  let noAuth = false;
  let uiUrl: string | null = env.OFFICE_OF_AGENTS_UI_URL?.trim() || null;
  let openBrowser = false;
  const extraOrigins: string[] = (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--bridge') {
      bridgeMode = true;
    } else if (arg === '--no-auth') {
      noAuth = true;
    } else if (arg === '--open') {
      openBrowser = true;
    } else if (arg === '--no-open') {
      openBrowser = false;
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) port = parsed;
    } else if (arg === '--token' && argv[i + 1]) {
      explicitToken = argv[++i].trim() || null;
    } else if (arg === '--ui' && argv[i + 1]) {
      uiUrl = argv[++i].trim() || null;
    } else if (arg === '--allow-origin' && argv[i + 1]) {
      extraOrigins.push(
        ...argv[++i]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
  }

  if (uiUrl) {
    try {
      const origin = new URL(uiUrl).origin;
      if (!extraOrigins.includes(origin)) extraOrigins.push(origin);
    } catch {
      // ignore malformed --ui url
    }
  }

  const token = noAuth
    ? null
    : explicitToken || (bridgeMode ? crypto.randomBytes(16).toString('hex') : null);

  return {
    port,
    bridgeMode,
    token,
    uiUrl,
    extraOrigins,
    openBrowser,
  };
}

/**
 * Checks whether a browser Origin is permitted to connect to this local Office of Agents bridge.
 * Allows localhost/127.0.0.1, *.vercel.app deployments, and any explicitly configured origins.
 */
export function isAllowedBridgeOrigin(
  origin: string | undefined,
  extraOrigins: string[] = []
): boolean {
  if (!origin) return true; // non-browser or same-origin
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  if (extraOrigins.includes(parsed.origin)) return true;

  const host = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (host === 'localhost' || host === '127.0.0.1' || host === '[::1]')
  ) {
    return true;
  }

  if (
    parsed.protocol === 'https:' &&
    (host === 'vercel.app' || host.endsWith('.vercel.app'))
  ) {
    return true;
  }

  return false;
}

/**
 * Constant-time token comparison for Bearer header or ?token= query parameter.
 */
export function isAuthorizedBridgeRequest(
  expectedToken: string | null,
  req: Pick<IncomingMessage, 'headers' | 'url'>
): boolean {
  if (!expectedToken) return true;

  let provided = '';
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    provided = authHeader.slice(7).trim();
  }

  if (!provided && req.url) {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      provided = u.searchParams.get('token')?.trim() || '';
    } catch {
      // ignore
    }
  }

  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expectedToken);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Build a paired browser URL using the URL hash (#...) so the secret pairing token
 * is NEVER transmitted to the static hosting provider (Vercel).
 */
export function buildPairedUiUrl(uiUrl: string, bridgeUrl: string, token: string | null): string {
  const cleanUi = uiUrl.replace(/#.*$/, '');
  const hashParams = new URLSearchParams();
  hashParams.set('bridge', bridgeUrl);
  if (token) hashParams.set('token', token);
  return `${cleanUi}#${hashParams.toString()}`;
}
