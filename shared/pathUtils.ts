const WIN_DRIVE_RE = /^[a-zA-Z]:(?:[\\/]|$)/;

/**
 * Normalize workspace paths to one canonical representation across Windows and POSIX:
 * - Windows drive paths (`c:/repos/app/`, `c:\repos\app`) -> `C:\repos\app`
 * - UNC paths (`\\server\share\dir\`) -> `\\server\share\dir`
 * - POSIX paths (`/Users/duke/app/`) -> `/Users/duke/app`
 */
export function normalizeWorkspacePath(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return '~';

  if (WIN_DRIVE_RE.test(trimmed)) {
    const drive = trimmed[0].toUpperCase();
    const rest = trimmed.slice(2).replace(/\//g, '\\').replace(/\\+/g, '\\');
    const cleanRest = rest.replace(/\\+$/, '');
    if (!cleanRest) return `${drive}:\\`;
    return cleanRest.startsWith('\\') ? `${drive}:${cleanRest}` : `${drive}:\\${cleanRest}`;
  }

  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    const body = trimmed.slice(2).replace(/\//g, '\\').replace(/\\+/g, '\\').replace(/\\+$/, '');
    return body ? `\\\\${body}` : '\\\\';
  }

  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
    const rest = trimmed.slice(2).replace(/[\\/]+/g, sep).replace(/[\\/]+$/, '');
    return rest ? `~${sep}${rest}` : '~';
  }

  const normalized = trimmed.replace(/\/+/g, '/');
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '');
}

/**
 * Case-insensitive deduplication key on Windows drive/UNC paths; exact key on POSIX.
 */
export function workspacePathKey(raw: string): string {
  const norm = normalizeWorkspacePath(raw);
  if (!norm) return '';
  if (WIN_DRIVE_RE.test(norm) || norm.startsWith('\\\\')) {
    return norm.toLowerCase();
  }
  return norm;
}

/**
 * Normalize and deduplicate a list of workspace paths preserving the first canonical form.
 */
export function dedupeWorkspacePaths(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const norm = normalizeWorkspacePath(p);
    if (!norm) continue;
    const key = workspacePathKey(norm);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

export function basenameOfWorkspacePath(raw: string): string {
  const norm = normalizeWorkspacePath(raw);
  if (!norm) return '';
  const parts = norm.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || norm;
}
