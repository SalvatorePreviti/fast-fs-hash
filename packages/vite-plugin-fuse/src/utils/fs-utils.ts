/**
 * Filesystem and path utility helpers.
 * @module
 */

import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-fuse");

/** Base path for resolving relative outDir values. */
const RELATIVE_CACHE_BASE = path.join("node_modules", ".cache");

/**
 * Resolves a directory path from a custom value or falls back to the default.
 * @internal
 */
export function resolveDirectory(root: string, custom: string | undefined): string {
  if (custom == null) {
    return path.join(root, DEFAULT_CACHE_SUBDIR);
  }
  if (path.isAbsolute(custom)) {
    return custom;
  }
  // Relative paths resolve from node_modules/.cache/
  return path.join(root, RELATIVE_CACHE_BASE, custom);
}

/** Returns `true` if the process with the given PID is alive. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes stale temporary files from the given directory.
 *
 * A temp file (e.g. `pkg.fuse.tmp-12345`) is stale when the PID
 * embedded in its name is no longer alive.
 * This handles crashes and abnormal exits that skip the atomic-write cleanup.
 */
export async function removeOrphanedTempFiles(dir: string): Promise<void> {
  try {
    for (const entry of await readdir(dir)) {
      const tmpIdx = entry.lastIndexOf(".tmp-");
      if (tmpIdx < 0) {
        continue;
      }
      const pidStr = entry.slice(tmpIdx + 5);
      const pid = Number.parseInt(pidStr, 10);
      if (Number.isNaN(pid) || isProcessAlive(pid)) {
        continue;
      }
      try {
        await rm(path.join(dir, entry), { force: true });
      } catch {}
    }
  } catch {}
}

/**
 * Collects existing entry point files into a watched-file set.
 * @internal
 */
export function collectWatchedFiles(entries: string[]): Set<string> {
  const files = new Set<string>();
  for (let i = 0, len = entries.length; i < len; ++i) {
    if (existsSync(entries[i])) {
      files.add(entries[i]);
    }
  }
  return files;
}
