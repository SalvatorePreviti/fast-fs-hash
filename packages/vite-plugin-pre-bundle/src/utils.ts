import process from "node:process";

/** Formats a byte count as a human-readable string (B, kB, or MB). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} kB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Returns `true` if the given environment variable has a truthy value. */
export function _envTruthy(name: string): boolean {
  const val = process.env[name];
  return val !== undefined && val !== "" && val !== "0" && val !== "false";
}

/** Returns `true` if the current environment is a CI system. */
export function _isCI(): boolean {
  return _envTruthy("CI") || _envTruthy("GITHUB_ACTIONS") || process.env.TEAMCITY_VERSION !== undefined;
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
