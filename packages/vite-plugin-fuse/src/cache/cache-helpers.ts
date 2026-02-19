/**
 * Cache validation and metadata loading helpers.
 *
 * Extracted from {@link FuseCache} to keep the class focused on
 * orchestration (load / write / delete) rather than parsing logic.
 * @internal
 */

import { stat } from "node:fs/promises";
import path from "node:path";
import type { FusedPackage } from "../core/FusedPackage";
import type { BuildPackageOptions } from "../types";

/** Epoch offset for compact mtime encoding (Jan 1, 2010 UTC = 1262304000000). @internal */
const MTIME_EPOCH = 1262304000000;

/** Encodes an mtime (ms since Unix epoch) to a compact integer (ms since Jan 1 2010). @internal */
export function encodeMtime(mtimeMs: number): number {
  return Math.round(mtimeMs - MTIME_EPOCH);
}

/** Input file entry: relative path, encoded mtime, and byte size. */
export interface CacheInputFile {
  path: string;
  mtime: number;
  size: number;
}

/** Main entry: no liveBindingExports (uses explicit re-exports from the bundle). */
export interface CacheMainEntry {
  specifier: string;
  exportNames: string[];
  hasDefaultExport: boolean;
}

/** Subpath entry: includes liveBindingExports for namespace destructuring fallback. */
export interface CacheSubpathExportEntry extends CacheMainEntry {
  liveBindingExports: string[];
}

export type CacheSubpathEntry = CacheMainEntry | CacheSubpathExportEntry;

/**
 * Cache metadata stored in the `.fuse` file's metadata section.
 *
 * Version and config identity are validated via the 16-byte config hash
 * in the binary header (see {@link readFuseFile}), so they are not
 * duplicated here.  `bundleSize` and `moduleCount` are stored in the
 * binary header as well.  This structure only carries data that requires
 * full JSON parsing to inspect:
 *
 * - `inputFiles`: Array of `{ path, mtime, size }` for each non-virtual input file.
 * - `subpaths`: `null` when no subpath exports, otherwise array of subpath entries.
 */
export interface FuseCacheMetadata {
  inputFiles: CacheInputFile[];
  subpaths: CacheSubpathEntry[] | null;
}

/**
 * Validates that every input file in the cached metadata still has the
 * same modification time and byte size on disk.
 *
 * File stats are checked in parallel for lower latency on cache hits
 * (the common case).  Version and config identity are validated by the
 * caller via the binary-header config hash before this function is
 * called, so only input-file freshness is checked here.
 */
export async function validateInputFiles(meta: FuseCacheMetadata, options: BuildPackageOptions): Promise<boolean> {
  const inputFiles = meta.inputFiles;
  const len = inputFiles.length;
  if (len === 0) {
    return true;
  }
  // Stat all input files in parallel — all must match for cache validity.
  const root = options.root;
  const checks = new Array<Promise<boolean>>(len);
  for (let i = 0; i < len; ++i) {
    const entry = inputFiles[i];
    checks[i] = stat(path.resolve(root, entry.path)).then(
      (st) => encodeMtime(st.mtimeMs) === entry.mtime && st.size === entry.size,
      () => false
    );
  }
  const results = await Promise.all(checks);
  return !results.includes(false);
}

/**
 * Restores subpath export metadata from a parsed cache metadata object.
 * Populates export names, default-export flags, and build stats on the package's
 * subpath entries so proxy code can be generated without rebuilding.
 *
 * Throws on error — callers are responsible for catching and emitting events.
 */
export function loadSubpathMetadata(pkg: FusedPackage, meta: FuseCacheMetadata): void {
  const cached = meta.subpaths;
  if (!cached || cached.length === 0) {
    return;
  }
  const si = pkg.subpathInfo;
  if (!si) {
    return;
  }
  // First entry is the main entry — restore its metadata.
  const mainCached = cached[0];
  const main = si.subpaths[0];
  if (main) {
    main.exportNames = mainCached.exportNames;
    main.hasDefaultExport = mainCached.hasDefaultExport;
  }
  // Remaining entries are subpaths.
  for (let i = 1, len = cached.length; i < len; ++i) {
    const entry = cached[i] as CacheSubpathExportEntry;
    const sub = si.subpathMap.get(entry.specifier);
    if (sub) {
      sub.exportNames = entry.exportNames;
      sub.hasDefaultExport = entry.hasDefaultExport;
      sub.liveBindingExports = entry.liveBindingExports ?? [];
    }
  }
}
