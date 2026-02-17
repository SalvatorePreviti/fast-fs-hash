import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import process from "node:process";

// ── File move helpers ───────────────────────────────────────────────────────

/** Moves matching output files from tmpDir to cacheDir. */
export function moveOutputFiles(tmpDir: string, cacheDir: string, basename: string): void {
  mkdirSync(cacheDir, { recursive: true });
  try {
    for (const entry of readdirSync(tmpDir)) {
      if (entry === basename || entry.startsWith(`${basename}.`)) {
        moveFileSync(path.join(tmpDir, entry), path.join(cacheDir, entry));
      }
    }
  } catch {}
}

/** Moves a file via rename, falling back to copy+unlink for cross-device or locked files. */
function moveFileSync(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    try {
      unlinkSync(src);
    } catch {}
  }
}

// ── Temp dir cleanup ────────────────────────────────────────────────────────

/** Returns true if process with the given PID is alive. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes stale `.tmp-{pid}-{uid}` directories.
 *
 * A temp dir is stale when the PID embedded in its name is no longer alive.
 * This handles crashes and abnormal exits that skip the `finally` cleanup.
 */
export function cleanStaleTempDirs(cacheDir: string): void {
  try {
    for (const entry of readdirSync(cacheDir)) {
      if (!entry.startsWith(".tmp-")) {
        continue;
      }
      const afterPrefix = entry.slice(5);
      const dashIdx = afterPrefix.indexOf("-");
      const pidStr = dashIdx < 0 ? afterPrefix : afterPrefix.slice(0, dashIdx);
      const pid = Number.parseInt(pidStr, 10);
      if (Number.isNaN(pid) || isProcessAlive(pid)) {
        continue;
      }
      try {
        rmSync(path.join(cacheDir, entry), { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}
