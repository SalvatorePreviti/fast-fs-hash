import { copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import process from "node:process";

/** Shared no-op function. Used as a `.then`/`.catch` handler to avoid allocating new closures. @internal */
export function _noop(): void {}

const KB = 1024;
const MB = 1024 * 1024;

/** Formats a byte count as a human-readable string (B, kB, or MB). */
export function formatBytes(bytes: number): string {
  if (bytes < KB) {
    return `${bytes} B`;
  }
  if (bytes < MB) {
    return `${(bytes / KB).toFixed(1)} kB`;
  }
  return `${(bytes / MB).toFixed(1)} MB`;
}

/**
 * Extracts a human-readable message from an unknown error value.
 * Returns the `.message` property for `Error` instances, or `String(err)` otherwise.
 * @internal
 */
export function _errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Returns `true` if the given environment variable has a truthy value.
 * Considers `undefined`, `""`, `"0"`, and `"false"` (case-insensitive) as falsy.
 * @internal
 */
export function _envTruthy(name: string): boolean {
  const val = process.env[name];
  return val !== undefined && val !== "" && val !== "0" && val.toLowerCase() !== "false";
}

/**
 * Returns `true` if the current environment is a CI system.
 * Checks the `CI` environment variable (set by GitHub Actions, GitLab CI,
 * Travis, CircleCI, etc.) and `TEAMCITY_VERSION` (TeamCity).
 */
export function _isCI(): boolean {
  return _envTruthy("CI") || process.env.TEAMCITY_VERSION !== undefined;
}

/**
 * Returns `true` if the process with the given PID is alive.
 * Uses `process.kill(pid, 0)` which sends no signal but checks process existence.
 * @internal
 */
export function _isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Matches a valid ECMAScript `IdentifierName` (supports Unicode via `\p{ID_Start}` / `\p{ID_Continue}`). @internal */
const _identifierRe = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200C|\u200D)*$/u;

/**
 * Returns `true` if the string is a valid ECMAScript `IdentifierName`.
 * Used to filter export names that can safely appear in generated proxy modules.
 * @internal
 */
export function _isIdentifier(name: string): boolean {
  return _identifierRe.test(name);
}

// ── File move helpers ───────────────────────────────────────────────────────

/** Moves matching output files (bundle + sourcemap) from tmpDir to cacheDir. @internal */
export function _moveOutputFiles(tmpDir: string, cacheDir: string, basename: string): void {
  mkdirSync(cacheDir, { recursive: true });
  const prefix = `${basename}.`;
  for (const entry of readdirSync(tmpDir)) {
    if (entry === basename || entry.startsWith(prefix)) {
      _moveFileSync(path.join(tmpDir, entry), path.join(cacheDir, entry));
    }
  }
}

/** Moves a file via rename, falling back to copy+unlink for cross-device or locked files. @internal */
function _moveFileSync(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    try {
      unlinkSync(src);
    } catch {}
  }
}
