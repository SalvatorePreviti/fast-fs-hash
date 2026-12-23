/**
 * A folder's entries counted and its sizes summed.
 *
 * @module
 * @internal
 */

import { binding } from "../core/init-native";
import type {
  CountFilesOptions,
  DirStats,
  DirStatsCounts,
  DirStatsOptions,
  DirStatsSizedOptions,
} from "../core/public-types";
import { pathResolve } from "../core/utils";

// Bound once: no property lookup on `binding` at each call.
const {
  countFiles: nativeCountFiles,
  countFilesSync: nativeCountFilesSync,
  dirStats: nativeDirStats,
  dirStatsSync: nativeDirStatsSync,
} = binding;

// The native side reads a non-array as "no filter" and a non-number max as
// "unlimited", so the no-filter path passes `undefined` and allocates nothing.

/** Normalize `match` into the glob array the native binding expects (only allocates when filtering). */
export function countGlobs(match: CountFilesOptions["match"]): readonly string[] | undefined {
  return match === undefined || typeof match !== "string" ? match : [match];
}

/** Normalize `extensions` into leading-dot form (`"ts"` → `".ts"`). Matched case-sensitively, like globs. */
export function countExts(extensions: CountFilesOptions["extensions"]): readonly string[] | undefined {
  if (extensions === undefined) {
    return undefined;
  }
  if (typeof extensions === "string") {
    return [extensions[0] === "." ? extensions : `.${extensions}`];
  }
  return Array.from(extensions, (e) => (e[0] === "." ? e : `.${e}`));
}

/** Resolve `dir` to an absolute path (single string) or absolute paths (array). */
export function countDirs(dir: string | readonly string[]): string | string[] {
  return typeof dir === "string" ? pathResolve(dir) : dir.map((d) => pathResolve(d));
}

/**
 * Count directory entries on the native thread pool — faster than `fs.readdir`,
 * which always materializes the full entry array (and allocates a `Dirent` per
 * entry with `withFileTypes`) even when you only need a count.
 *
 * By default **every** entry is counted (files, directories, symlinks, hidden
 * entries — like `readdir`); pass `onlyFiles` and/or `skipHidden` to narrow.
 * Reads the entry type straight from the directory scan (no per-entry `stat` on
 * the common path), applies the extension/glob filters inline, and stops early
 * once `max` is reached. On macOS the default (count everything, one level,
 * unfiltered) uses an O(1) metadata read (`getattrlist`) instead of enumerating.
 * Tolerant: a missing or unreadable directory counts as `0` rather than throwing.
 *
 * @param dir Directory to scan — or an array of directories, whose counts are
 *   summed as given in a single scan (with a shared `max` budget): a directory listed twice counts twice, and
 *   with `recursive` so does one inside another listed one. Resolved to absolute paths.
 * @param options Filtering and traversal options.
 */
export function countFiles(dir: string | readonly string[], options?: CountFilesOptions): Promise<number> {
  return nativeCountFiles(
    countDirs(dir),
    countGlobs(options?.match),
    countExts(options?.extensions),
    options?.max,
    !!options?.recursive,
    !!options?.onlyFiles,
    !!options?.skipHidden,
    countGlobs(options?.exclude),
  );
}

/**
 * Synchronous variant of {@link countFiles}. Blocks the JS thread for the
 * duration of the scan. Recommended for small directories or startup-time use.
 * @param dir Directory (or array of directories) to scan. Resolved to absolute paths.
 * @param options Filtering and traversal options.
 */
export function countFilesSync(dir: string | readonly string[], options?: CountFilesOptions): number {
  return nativeCountFilesSync(
    countDirs(dir),
    countGlobs(options?.match),
    countExts(options?.extensions),
    options?.max,
    !!options?.recursive,
    !!options?.onlyFiles,
    !!options?.skipHidden,
    countGlobs(options?.exclude),
  );
}

/**
 * Count directory entries — broken down into `files` / `dirs` / `others` — and
 * sum the files' sizes (as a `bigint`), in one native pass on the thread pool.
 * Beats a JS `readdir` + per-file `stat` loop (each `stat` a separate syscall /
 * async round-trip). A tree of many directories is read by a few pool threads at once, unless `max` is set.
 * Leave out the sizes with `bytes: false` when only the counts matter, and ask for the space on disk, as `du` counts
 * it, with `diskBytes: true`; `newestMtime: true` gives the newest modification time.
 *
 * Same filtering/traversal options as {@link countFiles} — by default every
 * entry is tallied; `onlyFiles`/`skipHidden` narrow the set. `bytes` always sums
 * regular-file sizes only. Tolerant: a missing or unreadable directory yields all-zeros.
 *
 * @param dir Directory to scan — or an array of directories, whose stats are summed as given, as
 *   {@link countFiles} sums them.
 * @param options Filtering and traversal options.
 */
export function dirStats(dir: string | readonly string[], options: DirStatsSizedOptions): Promise<DirStats>;
export function dirStats(dir: string | readonly string[], options: DirStatsOptions): Promise<DirStatsCounts>;
export function dirStats(dir: string | readonly string[], options?: DirStatsSizedOptions): Promise<DirStats>;
export function dirStats(dir: string | readonly string[], options?: DirStatsOptions): Promise<DirStatsCounts> {
  return nativeDirStats(
    countDirs(dir),
    countGlobs(options?.match),
    countExts(options?.extensions),
    options?.max,
    !!options?.recursive,
    !!options?.onlyFiles,
    !!options?.skipHidden,
    countGlobs(options?.exclude),
    options?.bytes !== false,
    !!options?.diskBytes,
    !!options?.newestMtime,
  );
}

/**
 * Synchronous variant of {@link dirStats}. Blocks the JS thread for the scan.
 * @param dir Directory (or array of directories) to scan.
 * @param options Filtering and traversal options.
 */
export function dirStatsSync(dir: string | readonly string[], options: DirStatsSizedOptions): DirStats;
export function dirStatsSync(dir: string | readonly string[], options: DirStatsOptions): DirStatsCounts;
export function dirStatsSync(dir: string | readonly string[], options?: DirStatsSizedOptions): DirStats;
export function dirStatsSync(dir: string | readonly string[], options?: DirStatsOptions): DirStatsCounts {
  return nativeDirStatsSync(
    countDirs(dir),
    countGlobs(options?.match),
    countExts(options?.extensions),
    options?.max,
    !!options?.recursive,
    !!options?.onlyFiles,
    !!options?.skipHidden,
    countGlobs(options?.exclude),
    options?.bytes !== false,
    !!options?.diskBytes,
    !!options?.newestMtime,
  );
}
