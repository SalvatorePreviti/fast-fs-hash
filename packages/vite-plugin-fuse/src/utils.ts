import process from "node:process";

/** Shared no-op function. Avoids allocating a new closure on every call site. */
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

/** Extracts a human-readable message from an unknown error value. */
export function _errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Returns `true` if the given environment variable has a truthy value (`""`, `"0"`, and `"false"` are falsy). */
export function _envTruthy(name: string): boolean {
  const val = process.env[name];
  return val !== undefined && val !== "" && val !== "0" && val.toLowerCase() !== "false";
}

/** Returns `true` if the current environment is a CI system. */
export function _isCI(): boolean {
  // GitHub Actions, GitLab CI, Travis, CircleCI, … all set CI=true.
  // TeamCity uses TEAMCITY_VERSION instead.
  return process.env.CI === "true" || process.env.TEAMCITY_VERSION !== undefined;
}

/** Returns `true` if the process with the given PID is alive. */
export function _isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Matches a valid ECMAScript `IdentifierName`. */
const _identifierRe = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200C|\u200D)*$/u;

/** Returns true if the string is a valid JavaScript identifier (safe for use in export/import specifiers). */
export function _isIdentifier(name: string): boolean {
  return _identifierRe.test(name);
}
