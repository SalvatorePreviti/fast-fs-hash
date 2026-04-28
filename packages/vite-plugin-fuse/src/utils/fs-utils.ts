/**
 * Shared filesystem helpers used by both `fused-package/` and `vite-fuse/`.
 * @internal
 */

import path from "node:path";

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-fuse");

/** Base path for resolving relative outDir values. */
const RELATIVE_CACHE_BASE = path.join("node_modules", ".cache");

/**
 * Resolves a directory path from a custom value or falls back to the default.
 * - Absolute paths are returned as-is.
 * - Relative paths resolve from `node_modules/.cache/` under the root.
 * - `undefined` falls back to `node_modules/.cache/vite-fuse`.
 * @internal
 */
export function resolveDirectory(root: string, custom: string | undefined): string {
  if (custom == null) {
    return path.join(root, DEFAULT_CACHE_SUBDIR);
  }
  if (path.isAbsolute(custom)) {
    return custom;
  }
  return path.join(root, RELATIVE_CACHE_BASE, custom);
}
