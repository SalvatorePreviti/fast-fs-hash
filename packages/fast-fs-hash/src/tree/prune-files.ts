/**
 * Old files of a folder deleted or moved away.
 *
 * @module
 * @internal
 */

import { binding, type NativePruneArgs } from "../core/init-native";
import type { PruneFilesOptions, PruneResult, RemoveFilesOptions } from "../core/public-types";
import { countDirs, countGlobs, countExts } from "./count-files";

// Bound once: no property lookup on `binding` at each call.
const { pruneFiles: nativePruneFiles, pruneFilesSync: nativePruneFilesSync } = binding;

/** {@link countDirs} for a call that deletes: an empty path, which resolves to the working directory, throws. */
export function pruneDirs(dir: string): string;
export function pruneDirs(dir: string | readonly string[]): string | string[];
export function pruneDirs(dir: string | readonly string[]): string | string[] {
  if (typeof dir === "string" ? dir === "" : dir.includes("")) {
    throw new TypeError("fast-fs-hash: an empty directory path would mean the working directory");
  }
  return countDirs(dir);
}

/** Normalize a `string | string[]` option into the array the native binding expects (only allocates when set). */
function pruneStrs(v: string | readonly string[] | undefined): readonly string[] | undefined {
  return v === undefined || typeof v !== "string" ? v : [v];
}

// `maxAgeMs` is turned into an absolute mtime cutoff here so the native side
// stays clock-free; non-positive/omitted means "no age limit".
function pruneAgeCutoff(maxAgeMs: number | undefined): number | undefined {
  return maxAgeMs !== undefined && maxAgeMs > 0 ? Date.now() - maxAgeMs : undefined;
}

/** Coerce a byte budget (`number | bigint`) to the number the native binding reads. */
function pruneBytes(v: number | bigint | undefined): number | undefined {
  return v === undefined ? undefined : Number(v);
}

/**
 * Lease key for a sweep — the directories and the policy id are the unit of work.
 * Empty disables leasing; the native side also declines to lease a `dryRun`.
 */
function pruneLeaseKey(dirs: string | string[], options: PruneFilesOptions | undefined): string {
  const ms = options?.leaseMs;
  if (ms === undefined || ms <= 0) {
    return "";
  }
  return `fast-fs-hash:prune\0${options?.id ?? ""}\0${typeof dirs === "string" ? dirs : dirs.join("\0")}`;
}

/** Marker basename for the interval gate — dot-prefixed, and suffixed per policy id. */
function pruneStampName(options: PruneFilesOptions | undefined): string {
  const id = options?.id;
  return id ? `.fast-fs-hash-prune.${id.replace(/[^\w.-]+/g, "_")}` : "";
}

/** Lease TTL in nanoseconds, which is what the registry stores. */
function pruneLeaseTtlNs(options: PruneFilesOptions | undefined): number {
  const ms = options?.leaseMs;
  return ms !== undefined && ms > 0 ? ms * 1e6 : 0;
}

/**
 * A floor (`minAgeMs`: protect what is newer; `minIntervalMs`: skip if a sweep is newer) as an absolute unix-ms
 * cutoff, so the native side stays clock-free. One reaching past 1970 is 1, never 0, which natively means off.
 */
function pruneFloorCutoff(ms: number | undefined): number {
  return ms !== undefined && ms > 0 ? Math.max(1, Date.now() - ms) : 0;
}

/** `moveTo` resolved. A move on one volume frees nothing, so `minFreeBytes` would never be met: throws. */
function pruneMoveTo(options: PruneFilesOptions | undefined): string | undefined {
  if (options?.moveTo === undefined) {
    return undefined;
  }
  if (typeof options.moveTo !== "string") {
    throw new TypeError("fast-fs-hash: moveTo must be a string");
  }
  if (options.minFreeBytes !== undefined && options.minFreeBytes > 0) {
    throw new TypeError("fast-fs-hash: moveTo frees no space on the volume, so minFreeBytes cannot go with it");
  }
  return pruneDirs(options.moveTo);
}

/** Calls the prune binding `fn` with {@link pruneFiles}' options, positional. */
function prune<R>(
  fn: (this: void, ...args: NativePruneArgs) => R,
  dirs: string | string[],
  options: PruneFilesOptions | undefined,
): R {
  return fn(
    dirs,
    countGlobs(options?.match),
    countExts(options?.extensions),
    countGlobs(options?.exclude),
    pruneStrs(options?.group),
    options?.maxCount,
    pruneAgeCutoff(options?.maxAgeMs),
    pruneFloorCutoff(options?.minAgeMs),
    pruneStrs(options?.keep),
    pruneLeaseKey(dirs, options),
    pruneLeaseTtlNs(options),
    pruneFloorCutoff(options?.minIntervalMs),
    pruneStampName(options),
    pruneBytes(options?.maxTotalBytes),
    pruneBytes(options?.minFreeBytes),
    options?.maxDeletes,
    options?.minEntries,
    !!options?.dryRun,
    options?.skipHidden !== false,
    false,
    options?.unit === "dir",
    options?.keepNewest !== false,
    !!options?.listDeleted,
    pruneMoveTo(options),
    !!options?.listFailures,
  );
}

/** Calls the prune binding `fn` with {@link removeFiles}' options: every candidate evicted, no lease, no interval. */
function remove<R>(
  fn: (this: void, ...args: NativePruneArgs) => R,
  dir: string | readonly string[],
  options: RemoveFilesOptions | undefined,
): R {
  return fn(
    pruneDirs(dir),
    countGlobs(options?.match),
    countExts(options?.extensions),
    countGlobs(options?.exclude),
    pruneStrs(options?.group),
    undefined,
    undefined,
    0,
    undefined,
    "",
    0,
    0,
    "",
    undefined,
    undefined,
    options?.maxDeletes,
    undefined,
    !!options?.dryRun,
    options?.skipHidden !== false,
    true,
    options?.unit === "dir",
    true,
    !!options?.listDeleted,
    undefined,
    !!options?.listFailures,
  );
}

/**
 * Bound the size of a cache/temp/build-output directory by deleting its stalest
 * files — the eviction step you'd otherwise hand-roll with `readdir` + a `stat`
 * per file + a sort + `unlink`s. Point it at a cache folder after each write to
 * cap it by entry count, age, or bytes (or free the volume under disk pressure)
 * so it never grows without bound.
 *
 * Runs on the native thread pool — enumerate the direct regular files, order them
 * newest-first by mtime, and delete whatever a retention policy rejects: keep at
 * most `maxCount`, drop anything past `maxAgeMs`, stay under `maxTotalBytes`,
 * and/or free the volume to `minFreeBytes` (most-restrictive wins). `group` keeps
 * an artifact's sidecar files (e.g. a bundle + its `.map` + manifest) together as
 * one unit so a cache entry is evicted whole.
 *
 * The common "nothing to prune yet" call is made cheap: below `minEntries`
 * (default `maxCount + 1` in the count-only case) it bails before any `stat`/
 * delete — an O(1) directory-size read on macOS. Only regular files are ever
 * deleted; directories, symlinks and (by default) dot-prefixed names are never
 * touched, and subdirectories are never entered. Tolerant: unreadable dirs and
 * in-use files are left in place. When `maxDeletes` caps a call, the stalest
 * units go first, so repeated calls drain the backlog oldest-to-newest. `moveTo`
 * moves what the policy rejects into a folder instead of deleting it.
 *
 * @param dir Directory to prune — or an array of directories, pruned together as
 *   one unit set (a shared budget). Resolved to absolute paths. An empty path throws a `TypeError` (it
 *   would resolve to the working directory).
 * @param options Candidate filters and the retention policy.
 */
export function pruneFiles(dir: string | readonly string[], options?: PruneFilesOptions): Promise<PruneResult> {
  return prune(nativePruneFiles, pruneDirs(dir), options);
}

/**
 * Synchronous variant of {@link pruneFiles}. Blocks the JS thread for the scan
 * and the deletions. Recommended for startup/CLI cleanup of modest directories.
 * @param dir Directory (or array of directories) to prune. Resolved to absolute paths. An empty path throws a
 *   `TypeError` (it would resolve to the working directory).
 * @param options Candidate filters and the retention policy.
 */
export function pruneFilesSync(dir: string | readonly string[], options?: PruneFilesOptions): PruneResult {
  return prune(nativePruneFilesSync, pruneDirs(dir), options);
}

/**
 * Delete **every** direct file matching the filters — the "invalidate this
 * cache" counterpart to {@link pruneFiles}, which keeps a policy's survivors.
 * Saves the `readdir` + `RegExp` + N × `unlink` loop you'd otherwise write, and
 * runs it in one native pass on the thread pool.
 *
 * Pass at least one of `match` / `extensions`: with no filter every non-hidden
 * direct entry in `dir` is deleted, which is rarely what you want. Only regular
 * files are removed — symlinks and (by default) dot-prefixed names are never
 * touched, and subdirectories are neither entered nor deleted unless `unit: "dir"`
 * makes them the candidates. Tolerant: unreadable directories and in-use files are
 * left in place and counted in `errors`.
 *
 * Build patterns from untrusted text with {@link escapeGlob}.
 *
 * @param dir Directory to clear — or an array of directories, cleared as one unit set. An empty path throws
 *   a `TypeError` (it would resolve to the working directory).
 * @param options Candidate filters. No retention policy: every match is deleted.
 */
export function removeFiles(dir: string | readonly string[], options?: RemoveFilesOptions): Promise<PruneResult> {
  return remove(nativePruneFiles, dir, options);
}

/**
 * Synchronous variant of {@link removeFiles}. Blocks the JS thread for the scan
 * and the deletions.
 * @param dir Directory (or array of directories) to clear. Resolved to absolute paths. An empty path throws a
 *   `TypeError` (it would resolve to the working directory).
 * @param options Candidate filters. No retention policy: every match is deleted.
 */
export function removeFilesSync(dir: string | readonly string[], options?: RemoveFilesOptions): PruneResult {
  return remove(nativePruneFilesSync, dir, options);
}
