/**
 * Environment detection and process inspection utilities.
 * @internal
 */

import process from "node:process";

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
