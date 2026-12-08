import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LiveWatcherHandle {
  active: boolean;
  watchedPaths: string[];
  close: () => void;
}

/**
 * Watch local Antigravity & Claude Code session/transcript directories via built-in `fs.watch`
 * so active turns, subagent spawns, and status transitions trigger sub-second UI updates
 * without relying solely on the fallback polling interval.
 */
export function startLiveDiscoveryWatcher(
  onChange: () => void,
  opts?: {
    debounceMs?: number;
    agyDataDir?: string;
    claudeHome?: string;
  }
): LiveWatcherHandle {
  const debounceMs = Math.max(80, opts?.debounceMs ?? 250);
  const agyDataDir =
    opts?.agyDataDir ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  const claudeHome =
    opts?.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

  const watchers: fs.FSWatcher[] = [];
  const watchedPaths: string[] = [];
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const scheduleChange = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onChange();
    }, debounceMs);
    timer.unref();
  };

  const supportsRecursive = process.platform === 'win32' || process.platform === 'darwin';

  const watchDir = (dirPath: string, recursive: boolean, filter?: (filename: string) => boolean) => {
    if (!fs.existsSync(dirPath)) return;
    try {
      const watcher = fs.watch(
        dirPath,
        { recursive: recursive && supportsRecursive, persistent: false },
        (_eventType, filename) => {
          if (closed) return;
          if (filter && filename) {
            const str = typeof filename === 'string' ? filename : String(filename);
            if (!filter(str)) return;
          }
          scheduleChange();
        }
      );
      watcher.on('error', () => {
        // Ignore transient permission/removal errors on watched files
      });
      watchers.push(watcher);
      watchedPaths.push(dirPath);
    } catch {
      // Ignore ENOENT / EPERM / unsupported recursive watch errors
    }
  };

  watchDir(agyDataDir, false, (name) =>
    /conversation_summaries\.db(?:-wal|-shm)?$/i.test(name)
  );
  watchDir(path.join(agyDataDir, 'brain'), true, (name) =>
    /transcript\.jsonl$/i.test(name)
  );
  watchDir(path.join(claudeHome, 'sessions'), false, (name) => /\.json$/i.test(name));
  watchDir(path.join(claudeHome, 'projects'), true, (name) =>
    /\.(?:jsonl|meta\.json)$/i.test(name)
  );

  return {
    active: watchers.length > 0,
    watchedPaths,
    close: () => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // ignore
        }
      }
      watchers.length = 0;
    },
  };
}
