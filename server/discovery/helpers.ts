import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import {
  dedupeWorkspacePaths,
  normalizeWorkspacePath,
  workspacePathKey,
} from '../../shared/pathUtils.js';

export { dedupeWorkspacePaths, normalizeWorkspacePath, workspacePathKey };

export const execFileAsync = promisify(execFile);

let cachedPythonBin: string | null | undefined;

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function normalizeFileUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return normalizeWorkspacePath(fileURLToPath(trimmed));
    } catch {
      const decoded = decodeURIComponent(trimmed.replace(/^file:\/\/\/?/i, ''));
      if (process.platform === 'win32') {
        const winPath = decoded.replace(/^\/([a-zA-Z]:)/, '$1').replace(/\//g, '\\');
        return normalizeWorkspacePath(winPath);
      }
      return normalizeWorkspacePath('/' + decoded.replace(/^\/+/, ''));
    }
  }
  return normalizeWorkspacePath(trimmed);
}

export function repoNameFromPath(cwd: string): string {
  if (!cwd) return 'workspace';
  const cleaned = normalizeWorkspacePath(cwd);
  const base = path.basename(cleaned);
  return base || cleaned;
}

export function readFileHead(filePath: string, maxBytes = 32 * 1024): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, maxBytes);
    if (length <= 0) return '';
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      fs.readSync(fd, buf, 0, length, 0);
      let text = buf.toString('utf8');
      if (stat.size > length) {
        const lastNewline = text.lastIndexOf('\n');
        if (lastNewline > 0) {
          text = text.slice(0, lastNewline);
        }
      }
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function readFileTail(filePath: string, maxBytes = 196 * 1024): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      fs.readSync(fd, buf, 0, length, start);
      let text = buf.toString('utf8');
      if (start > 0) {
        const firstNewline = text.indexOf('\n');
        if (firstNewline >= 0) {
          text = text.slice(firstNewline + 1);
        }
      }
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function truncate(text: string, max = 220): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1) + '…';
}

/**
 * Truncate Markdown while preserving single/double line breaks so headings,
 * bullet lists, tables, and code fences render intact in the chat UI.
 */
export function truncateMarkdown(text: string, max = 6000): string {
  const clean = text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 2).trimEnd() + '\n…';
}

export function safeIso(value: string | number | Date | null | undefined): string {
  if (!value) return new Date(0).toISOString();
  try {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return new Date(0).toISOString();
    return d.toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

function getWinExts(): string[] {
  const raw = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const out: string[] = [];
  for (const ext of raw) {
    const lower = ext.toLowerCase();
    if (!out.includes(ext)) out.push(ext);
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

function probeSingleExecutable(fullPath: string): string | null {
  if (!fullPath) return null;
  const attempts =
    process.platform === 'win32' && !path.extname(fullPath)
      ? [fullPath, ...getWinExts().map((ext) => `${fullPath}${ext}`)]
      : [fullPath];

  for (const attempt of attempts) {
    try {
      const stat = fs.statSync(attempt);
      if (!stat.isFile()) continue;
      fs.accessSync(attempt, fs.constants.X_OK);
      return attempt;
    } catch {
      // continue
    }
  }
  return null;
}

export function resolveExecutable(candidates: string[]): string | null {
  for (const c of candidates) {
    if (!c) continue;
    const hit = probeSingleExecutable(expandHome(c));
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve a CLI command by checking explicit candidate paths first, then scanning PATH.
 * Returns null if the command is genuinely not installed on this machine.
 */
export function resolveExecutableOnPath(
  commandName: string,
  extraCandidates: string[] = []
): string | null {
  const direct = resolveExecutable(extraCandidates);
  if (direct) return direct;

  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const hasExt = Boolean(path.extname(commandName));
  const exts =
    process.platform === 'win32' && !hasExt ? getWinExts() : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${commandName}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function isWindowsStoreStub(filePath: string): boolean {
  if (process.platform !== 'win32') return false;
  return /\\Microsoft\\WindowsApps\\/i.test(filePath);
}

/**
 * Resolve a working Python 3 executable across POSIX and Windows,
 * explicitly skipping WindowsApps Store alias stubs that fail on exec.
 */
export function resolvePythonBin(forceRefresh = false): string | null {
  if (!forceRefresh && cachedPythonBin !== undefined) {
    return cachedPythonBin;
  }

  const envPython = process.env.PYTHON_BIN?.trim();
  if (envPython) {
    const resolved = probeSingleExecutable(expandHome(envPython));
    if (resolved && !isWindowsStoreStub(resolved)) {
      cachedPythonBin = resolved;
      return resolved;
    }
  }

  const searchOrder =
    process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'];
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? getWinExts() : [''];

  for (const cmd of searchOrder) {
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${cmd}${ext}`);
        if (isWindowsStoreStub(candidate)) continue;
        const hit = probeSingleExecutable(candidate);
        if (hit && !isWindowsStoreStub(hit)) {
          cachedPythonBin = hit;
          return hit;
        }
      }
    }
  }

  cachedPythonBin = null;
  return null;
}

export function buildSpawnSpec(
  bin: string,
  args: string[]
): {
  command: string;
  args: string[];
  shell: boolean;
  windowsHide: boolean;
} {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    return {
      command: bin,
      args,
      shell: true,
      windowsHide: true,
    };
  }
  return {
    command: bin,
    args,
    shell: false,
    windowsHide: true,
  };
}

export async function execFileCrossPlatform(
  bin: string,
  args: string[],
  options: ExecFileOptions = {}
): Promise<{ stdout: string; stderr: string }> {
  const spec = buildSpawnSpec(bin, args);
  const result = await execFileAsync(spec.command, spec.args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
    shell: spec.shell,
  });
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
    stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
  };
}
