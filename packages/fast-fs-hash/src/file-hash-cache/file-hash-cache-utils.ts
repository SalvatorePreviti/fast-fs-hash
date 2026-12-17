/**
 * Shared utility functions for FileHashCache.
 *
 * @module
 * @internal
 */

import { sep } from "node:path";

import { findCommonRootPath, pathResolve } from "../core/utils";

const SEP_CODE = sep.charCodeAt(0);

/** `p` resolved, ending in the platform separator (`C:\proj\` on Windows), so a root plus a relative path is a path. */
export function resolveDir(p: string): string {
  const r = pathResolve(p);
  return r.charCodeAt(r.length - 1) === SEP_CODE ? r : r + sep;
}

/** Resolve root path from explicit rootPath or auto-detect from files. */
export function resolveRoot(
  instanceRootPath: string | null,
  files: Iterable<string> | null,
  rootPath?: string | true | null,
): string {
  const rp = rootPath ?? instanceRootPath;
  if (typeof rp === "string") {
    return resolveDir(rp);
  }
  if (!files) {
    throw new Error("FileHashCache: rootPath must be set when files is null");
  }
  return resolveDir(findCommonRootPath(Array.isArray(files) ? files : Array.from(files)) || "/");
}
