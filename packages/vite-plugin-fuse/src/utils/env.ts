/**
 * Shared process/env detection helper.
 * @internal
 */

import process from "node:process";

/**
 * Returns `true` if the given environment variable has a truthy value.
 * Considers `undefined`, `""`, `"0"`, and `"false"` (case-insensitive) as falsy.
 * @internal
 */
export function envTruthy(name: string): boolean {
  const val = process.env[name];
  return val !== undefined && val !== "" && val !== "0" && val.toLowerCase() !== "false";
}
