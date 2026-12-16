/**
 * fast-fs-hash — Blazing fast filesystem hashing library for Node.js.
 *
 * Uses XXH3-128 via a native C++ addon with SIMD acceleration.
 *
 * @example
 * ```ts
 * import { digestBuffer, hashToHex } from "fast-fs-hash";
 *
 * const digest = digestBuffer(myData);
 * console.log(hashToHex(digest));
 * ```
 *
 * @module
 */

import { promises, utimesSync } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";

import { hashesToHexArray, hashToHex } from "./functions";
import { binding, type NativePruneArgs } from "./init-native";
import { releaseLease, tryLease } from "./lease";
import type {
  CloneTreeOptions,
  CloneTreeResult,
  CountFilesOptions,
  DirStats,
  DirStatsCounts,
  DirStatsOptions,
  DirStatsSizedOptions,
  FindNearestFileOptions,
  Lz4ReadAndCompressResult,
  NearestFile,
  NearestProjectFiles,
  ProjectRoot,
  PruneCompileCacheOptions,
  PruneFilesOptions,
  PruneResult,
  RemoveFilesOptions,
  WriteFileAtomicResult,
} from "./public-types";
import {
  escapeGlob,
  findCommonRootPath,
  normalizeFilePaths,
  pathResolve,
  toComparablePath,
  toRelativePath,
} from "./utils";
import { XxHash128Stream } from "./XxHash128Stream";

// Capture the native fns called inside wrappers once, up front — a bound local
// avoids a `binding.` property lookup on every call. (The `export const x =
// binding.x` re-exports below already capture theirs at module load.)
const {
  findProjectRoot: nativeFindProjectRoot,
  findProjectRootSync: nativeFindProjectRootSync,
  findNearestProjectFiles: nativeFindNearestProjectFiles,
  findNearestProjectFilesSync: nativeFindNearestProjectFilesSync,
  findNearestFile: nativeFindNearestFile,
  findNearestFileSync: nativeFindNearestFileSync,
  countFiles: nativeCountFiles,
  countFilesSync: nativeCountFilesSync,
  dirStats: nativeDirStats,
  dirStatsSync: nativeDirStatsSync,
  cloneTree: nativeCloneTree,
  cloneTreeSync: nativeCloneTreeSync,
  pruneFiles: nativePruneFiles,
  pruneFilesSync: nativePruneFilesSync,
} = binding;

export type {
  CacheStatus,
  FileHashCacheConfigOptions,
  FileHashCacheEntries,
  FileHashCacheEntry,
  FileHashCacheOptions,
  FileHashCacheSession,
  FileHashCacheWriteOptions,
  WatchCacheOptions,
} from "./FileHashCache";
export { FileHashCache } from "./FileHashCache";
export type {
  CloneTreeOptions,
  CloneTreeResult,
  CountFilesOptions,
  DirStats,
  DirStatsCounts,
  DirStatsOptions,
  DirStatsSizedOptions,
  FindNearestFileOptions,
  IXxHash128Functions,
  Lz4ReadAndCompressResult,
  NearestFile,
  NearestProjectFiles,
  ProjectRoot,
  PruneCompileCacheOptions,
  PruneFilesOptions,
  PruneResult,
  RemoveFilesOptions,
  WriteFileAtomicResult,
} from "./public-types";
export type { GitRef, GitRefListOptions, GitRefsOptions, GitWorktree } from "./git-refs";
export { gitRefList, gitRefListSync, gitRefs, gitRefsSync, gitWorktrees, gitWorktreesSync } from "./git-refs";
export type { WatchSnapshotOptions } from "./Watcher";
export {
  GitIgnore,
  getWatchEventsSince,
  gitAttribute,
  gitAttributeSync,
  gitConfigEntries,
  gitConfigEntriesSync,
  gitDiffTrees,
  gitDiffTreesSync,
  gitShortId,
  gitShortIdSync,
  gitStatus,
  gitStatusSync,
  gitTracked,
  gitTrackedSync,
  gitUntracked,
  gitUntrackedSync,
  WatchError,
  Watcher,
  watch,
  writeWatchSnapshot,
} from "./Watcher";
export type {
  GitConfigEntry,
  GitConfigOptions,
  GitDiffFormat,
  GitDiffTreesOptions,
  GitShortIdOptions,
  GitFileStatus,
  GitIgnoreOptions,
  GitStatusOptions,
  GitTrackedOptions,
  GitTreeOptions,
  GitUntrackedOptions,
  WatchBackend,
  WatchBackendName,
  WatchBatch,
  WatchChanges,
  WatchChangeListener,
  WatchErrorCode,
  WatchErrorListener,
  WatchEvent,
  WatchEventType,
  WatchFilter,
  WatchOptions,
} from "./watcher-types";
export { XxHash128Stream };

/**
 * Hash an entire binary buffer and return the 128-bit digest.
 * @param input The buffer to hash.
 */
export const digestBuffer: (input: Uint8Array) => Buffer = XxHash128Stream.digestBuffer;

/**
 * Hash a sub-range of a binary buffer and return the 128-bit digest.
 * @param input The buffer to hash.
 * @param offset Start offset in bytes.
 * @param length Number of bytes to hash. Defaults to the rest of the buffer.
 */
export const digestBufferRange: (input: Uint8Array, offset: number, length?: number) => Buffer =
  XxHash128Stream.digestBufferRange;

/**
 * Hash an entire binary buffer and write the digest into `out`.
 * @param input The buffer to hash.
 * @param out Destination buffer (must have at least 16 bytes from outOffset).
 * @param outOffset Byte offset into `out`. Default 0.
 */
export const digestBufferTo: <TOut extends Uint8Array = Buffer>(
  input: Uint8Array,
  out: TOut,
  outOffset?: number,
) => TOut = XxHash128Stream.digestBufferTo;

/**
 * Hash a sub-range of a binary buffer and write the digest into `out`.
 * @param input The buffer to hash.
 * @param offset Start offset in bytes.
 * @param length Number of bytes to hash.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 */
export const digestBufferRangeTo: <TOut extends Uint8Array = Buffer>(
  input: Uint8Array,
  offset: number,
  length: number,
  out: TOut,
  outOffset?: number,
) => TOut = XxHash128Stream.digestBufferRangeTo;

/**
 * Hash a UTF-8 string and return the 128-bit digest.
 * @param input The string to hash.
 */
export const digestString: (input: string) => Buffer = XxHash128Stream.digestString;

/**
 * Hash a UTF-8 string and write the digest into `out`.
 * @param input The string to hash.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 */
export const digestStringTo: <TOut extends Uint8Array = Buffer>(input: string, out: TOut, outOffset?: number) => TOut =
  XxHash128Stream.digestStringTo;

/**
 * Read a file and return its 128-bit content hash.
 * @param path File path.
 * @param throwOnError If false, returns a zeroed digest on error. Default true.
 */
export const digestFile: (path: string, throwOnError?: boolean) => Promise<Buffer> = XxHash128Stream.digestFile;

/**
 * Read a file and write its 128-bit content hash into `out`.
 * @param path File path.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 * @param throwOnError If false, writes a zeroed digest on error. Default true.
 */
export const digestFileTo: <TOut extends Uint8Array = Buffer>(
  path: string,
  out: TOut,
  outOffset?: number,
  throwOnError?: boolean,
) => Promise<TOut> = XxHash128Stream.digestFileTo;

/**
 * Read multiple files sequentially and return the aggregate 128-bit digest.
 * @param paths Array of file paths.
 * @param throwOnError If false, skips unreadable files. Default true.
 */
export const digestFilesSequential: (paths: readonly string[], throwOnError?: boolean) => Promise<Buffer> =
  XxHash128Stream.digestFilesSequential;

/**
 * Read multiple files sequentially and write the aggregate digest into `out`.
 * @param paths Array of file paths.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 * @param throwOnError If false, skips unreadable files. Default true.
 */
export const digestFilesSequentialTo: <TOut extends Uint8Array>(
  paths: readonly string[],
  out: TOut,
  outOffset?: number,
  throwOnError?: boolean,
) => Promise<TOut> = XxHash128Stream.digestFilesSequentialTo;

/**
 * Read multiple files in parallel and return the aggregate 128-bit digest.
 * @param paths Array of file paths.
 * @param concurrency Max parallel reads. `0` = auto from CPU count, capped at 10.
 * @param throwOnError If false, unreadable files contribute a zero digest. Default true.
 */
export const digestFilesParallel: (
  paths: readonly string[],
  concurrency?: number,
  throwOnError?: boolean,
) => Promise<Buffer> = XxHash128Stream.digestFilesParallel;

/**
 * Read multiple files in parallel and write the aggregate digest into `out`.
 * @param paths Array of file paths.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 * @param concurrency Max parallel reads. `0` = auto from CPU count, capped at 10.
 * @param throwOnError If false, unreadable files contribute a zero digest. Default true.
 */
export const digestFilesParallelTo: <TOut extends Uint8Array>(
  paths: readonly string[],
  out: TOut,
  outOffset?: number,
  concurrency?: number,
  throwOnError?: boolean,
) => Promise<TOut> = XxHash128Stream.digestFilesParallelTo;

/**
 * Returns the maximum compressed size for a given input size.
 * @param inputSize Uncompressed input size in bytes.
 */
export const lz4CompressBound: (inputSize: number) => number = binding.lz4CompressBound;

/**
 * Compress a buffer (synchronous, new allocation).
 * @param input Data to compress.
 * @param offset Start offset in bytes. Default 0.
 * @param length Number of bytes to compress. Default rest of buffer.
 */
export const lz4CompressBlock: (input: Uint8Array, offset?: number, length?: number) => Buffer =
  binding.lz4CompressBlock;

/**
 * Compress into a pre-allocated output buffer (synchronous, zero-alloc). Returns bytes written.
 * @param input Data to compress.
 * @param output Pre-allocated destination buffer.
 * @param outputOffset Byte offset into `output`. Default 0.
 * @param inputOffset Start offset in `input`. Default 0.
 * @param inputLength Number of bytes to compress from `input`. Default rest of buffer.
 */
export const lz4CompressBlockTo: (
  input: Uint8Array,
  output: Uint8Array,
  outputOffset?: number,
  inputOffset?: number,
  inputLength?: number,
) => number = binding.lz4CompressBlockTo;

/**
 * Compress on a pool thread (asynchronous, non-blocking).
 * @param input Data to compress. Read on a pool thread — do not detach or resize
 *   its backing ArrayBuffer until the returned promise settles, or the read may
 *   see freed/truncated memory.
 * @param offset Start offset in bytes. Default 0.
 * @param length Number of bytes to compress. Default rest of buffer.
 */
export const lz4CompressBlockAsync: (input: Uint8Array, offset?: number, length?: number) => Promise<Buffer> =
  binding.lz4CompressBlockAsync;

/**
 * Decompress LZ4 block data (synchronous, new allocation). `uncompressedSize` must match exactly.
 * @param input Compressed data.
 * @param uncompressedSize Expected decompressed size in bytes.
 * @param offset Start offset in `input`. Default 0.
 * @param length Number of compressed bytes. Default rest of buffer.
 */
export const lz4DecompressBlock: (
  input: Uint8Array,
  uncompressedSize: number,
  offset?: number,
  length?: number,
) => Buffer = binding.lz4DecompressBlock;

/**
 * Decompress into a pre-allocated output buffer (synchronous, zero-alloc). Returns bytes written.
 * @param input Compressed data.
 * @param uncompressedSize Expected decompressed size in bytes.
 * @param output Pre-allocated destination buffer.
 * @param outputOffset Byte offset into `output`. Default 0.
 * @param inputOffset Start offset in `input`. Default 0.
 * @param inputLength Number of compressed bytes from `input`. Default rest of buffer.
 */
export const lz4DecompressBlockTo: (
  input: Uint8Array,
  uncompressedSize: number,
  output: Uint8Array,
  outputOffset?: number,
  inputOffset?: number,
  inputLength?: number,
) => number = binding.lz4DecompressBlockTo;

/**
 * Decompress on a pool thread (asynchronous, non-blocking). `uncompressedSize` must match exactly.
 * @param input Compressed data. Read on a pool thread — do not detach or resize
 *   its backing ArrayBuffer until the returned promise settles, or the read may
 *   see freed/truncated memory.
 * @param uncompressedSize Expected decompressed size in bytes.
 * @param offset Start offset in `input`. Default 0.
 * @param length Number of compressed bytes. Default rest of buffer.
 */
export const lz4DecompressBlockAsync: (
  input: Uint8Array,
  uncompressedSize: number,
  offset?: number,
  length?: number,
) => Promise<Buffer> = binding.lz4DecompressBlockAsync;

/**
 * Compare two files for byte-equality asynchronously on a pool thread.
 * Returns false if either file cannot be opened/read or if sizes differ.
 * @param pathA First file path.
 * @param pathB Second file path.
 */
export const filesEqual: (pathA: string, pathB: string) => Promise<boolean> = binding.filesEqual;

/** {@link writeFileAtomic}: the bytes are NOT there. Nothing partial was left behind. */
export const WRITE_FILE_FAILED = -1;

/** The file already held exactly these bytes: it was left alone, and so was its mtime. */
export const WRITE_FILE_UNCHANGED = 0;

/** This call put the bytes there. */
export const WRITE_FILE_WRITTEN = 1;

/** This call's write lost, but a concurrent writer left exactly these bytes — the wanted outcome. */
export const WRITE_FILE_RACED = 2;

/**
 * Write `data` to `path` so a concurrent reader sees the old file or the new one, never a partial
 * write: the bytes go to a temp file beside the target, which is renamed over it. Missing parent
 * directories are created. Any failure removes the temp file, so nothing partial is ever left behind.
 *
 * A symlink at `path` is written through: its target is replaced and the link stays (a dangling link is
 * replaced by the file). The file keeps the mode it had (an executable script stays executable). On
 * Windows the target is `path` itself and the mode is the default.
 *
 * Never rejects — see {@link WriteFileAtomicResult}, which the caller is expected to check.
 *
 * One trip to the thread pool for the whole operation, where `writeFile` + `rename` is four; the temp
 * is created exclusively under a fresh name, so concurrent writers — in this process, another, or a
 * container sharing the folder — never share one. Deliberately no `fsync`: this is for caches and
 * generated files, which a crash rebuilds.
 */
export const writeFileAtomic: (
  path: string,
  data: string | ArrayBufferView | ArrayBuffer,
) => Promise<WriteFileAtomicResult> = binding.writeFileAtomic;

/**
 * {@link writeFileAtomic}, skipped when the file already holds exactly these bytes — so an unchanged
 * file keeps its mtime, which is what everything watching it keys on: a test runner deciding to rerun,
 * a reader gating its own reload, a retention sweep reading age as use.
 *
 * Resolves to whether it wrote. The comparison runs on the pool thread, so an unchanged file costs one
 * trip and never materializes the old contents as a JS string — unlike reading it back here to compare.
 */
export const writeFileAtomicIfChanged: (
  path: string,
  data: string | ArrayBufferView | ArrayBuffer,
) => Promise<WriteFileAtomicResult> = binding.writeFileAtomicIfChanged;

/**
 * Walk the parent chain from `startPath` and locate project markers:
 * `.git`, `package.json`, `tsconfig.json`, and `node_modules/`. For each
 * marker the result contains `nearest*` (first hit walking up) and `root*`
 * (last hit, bounded by the enclosing `.git`). Also reports `gitRoot`
 * (innermost, matching `git rev-parse --show-toplevel`) and `gitSuperRoot`
 * (outermost `.git` directory when nested in a submodule or worktree,
 * otherwise `null`).
 *
 * The walk stops at the filesystem root, at the user's home directory (or
 * any ancestor of it), at `stopPath` (same rule — if provided), and at a
 * depth cap of 128 (symlink-loop defense).
 *
 * Tolerant of missing paths and mid-walk stat errors — missing fields are
 * returned as `null` rather than throwing. If `startPath` doesn't exist, the
 * walk begins from its longest existing ancestor.
 *
 * Runs asynchronously on the compute thread pool.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or
 *   any strict ancestor of it), the walk stops without probing.
 */
export async function findProjectRoot(startPath: string, stopPath?: string): Promise<ProjectRoot> {
  return nativeFindProjectRoot(startPath, homedir(), stopPath ?? "");
}

/**
 * Synchronous variant of {@link findProjectRoot}. Blocks the JS thread for
 * the duration of the walk (typically tens of microseconds on a warm
 * filesystem). Recommended for startup-time configuration and build tooling.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or
 *   any strict ancestor of it), the walk stops without probing.
 */
export function findProjectRootSync(startPath: string, stopPath?: string): ProjectRoot {
  return nativeFindProjectRootSync(startPath, homedir(), stopPath ?? "");
}

/**
 * Walk the parent chain from `startPath` and locate the NEAREST occurrence of
 * `package.json`, `tsconfig.json`, and `node_modules/`. The walk exits as soon
 * as all three are found (no `gitRoot` boundary, no `root*` fields). Faster
 * than {@link findProjectRoot} when callers only need the nearest markers.
 *
 * The walk stops at the filesystem root, at the user's home directory (or any
 * ancestor of it), at `stopPath` (same rule — if provided), and at a depth
 * cap of 128. Tolerant of missing paths and stat errors — missing fields are
 * `null` rather than throwing.
 *
 * Runs asynchronously on the compute thread pool.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or any
 *   strict ancestor of it), the walk stops without probing.
 */
export async function findNearestProjectFiles(startPath: string, stopPath?: string): Promise<NearestProjectFiles> {
  return nativeFindNearestProjectFiles(startPath, homedir(), stopPath ?? "");
}

/**
 * Synchronous variant of {@link findNearestProjectFiles}. Blocks the JS thread
 * for the duration of the walk (typically a few microseconds with early-exit
 * on a warm filesystem). Recommended for startup-time configuration.
 * @param startPath Starting path — may be a file or a directory.
 * @param stopPath Optional directory — if the walker reaches this path (or any
 *   strict ancestor of it), the walk stops without probing.
 */
export function findNearestProjectFilesSync(startPath: string, stopPath?: string): NearestProjectFiles {
  return nativeFindNearestProjectFilesSync(startPath, homedir(), stopPath ?? "");
}

/** Normalize `names` into the array the native binding expects (only allocates for the single-name form). */
function nearestNames(names: string | readonly string[]): readonly string[] {
  return typeof names === "string" ? [names] : names;
}

/**
 * Walk up the parent chain from `startPath` and return the first of `names`
 * found — the "look for a config file in this directory, then its parent, then
 * its parent…" pattern, without the `ENOENT`-throwing `readFileSync` loop it is
 * usually written as.
 *
 * Cheaper than {@link findNearestProjectFiles} when you want one marker: that
 * probes `package.json` **and** `tsconfig.json` **and** `node_modules/` at every
 * level, so asking for a single name does roughly a third of the `stat` calls.
 *
 * Pass `read: true` to get the file's bytes from the same walk instead of
 * re-opening a path the walker already had in hand. Files above 64 MiB are not
 * read (`path` set, `content` null) — this is for config files.
 *
 * Names are probed **in order within each directory**, so a nearer directory
 * always wins, and `["tsconfig.build.json", "tsconfig.json"]` prefers the former
 * when both sit side by side. Only regular files match, so a directory named
 * `package.json` can't shadow a real one further up.
 *
 * The walk stops at the filesystem root, at the user's home directory (or any
 * ancestor of it), at `options.stopPath` (same rule), and at a depth cap of 128.
 * Tolerant of missing paths and stat errors — a miss is `{ path: null }`, never
 * a throw. If `startPath` doesn't exist, the walk begins at its longest existing
 * ancestor.
 *
 * Runs asynchronously on the compute thread pool.
 *
 * @example
 * ```ts
 * const { path, content } = await findNearestFile(dir, "package.json", { read: true });
 * const pkg = content ? JSON.parse(content.toString("utf8")) : undefined;
 * ```
 *
 * @param startPath Starting path — may be a file or a directory.
 * @param names File name(s) to look for at each level, in priority order.
 * @param options Stop boundary and whether to read the match.
 */
export async function findNearestFile(
  startPath: string,
  names: string | readonly string[],
  options?: FindNearestFileOptions,
): Promise<NearestFile> {
  return nativeFindNearestFile(startPath, nearestNames(names), homedir(), options?.stopPath ?? "", !!options?.read);
}

/**
 * Synchronous variant of {@link findNearestFile}. Blocks the JS thread for the
 * walk (and the read, if requested) — typically tens of microseconds on a warm
 * filesystem. Recommended for startup-time configuration and build tooling.
 * @param startPath Starting path — may be a file or a directory.
 * @param names File name(s) to look for at each level, in priority order.
 * @param options Stop boundary and whether to read the match.
 */
export function findNearestFileSync(
  startPath: string,
  names: string | readonly string[],
  options?: FindNearestFileOptions,
): NearestFile {
  return nativeFindNearestFileSync(startPath, nearestNames(names), homedir(), options?.stopPath ?? "", !!options?.read);
}

// The native side reads a non-array as "no filter" and a non-number max as
// "unlimited", so the no-filter path passes `undefined` and allocates nothing.

/** Normalize `match` into the glob array the native binding expects (only allocates when filtering). */
function countGlobs(match: CountFilesOptions["match"]): readonly string[] | undefined {
  return match === undefined || typeof match !== "string" ? match : [match];
}

/** Normalize `extensions` into leading-dot form (`"ts"` → `".ts"`). Matched case-sensitively, like globs. */
function countExts(extensions: CountFilesOptions["extensions"]): readonly string[] | undefined {
  if (extensions === undefined) {
    return undefined;
  }
  if (typeof extensions === "string") {
    return [extensions[0] === "." ? extensions : `.${extensions}`];
  }
  return Array.from(extensions, (e) => (e[0] === "." ? e : `.${e}`));
}

/** Resolve `dir` to an absolute path (single string) or absolute paths (array). */
function countDirs(dir: string | readonly string[]): string | string[] {
  return typeof dir === "string" ? pathResolve(dir) : dir.map((d) => pathResolve(d));
}

/** {@link countDirs} for a call that deletes: an empty path, which resolves to the working directory, throws. */
function pruneDirs(dir: string): string;
function pruneDirs(dir: string | readonly string[]): string | string[];
function pruneDirs(dir: string | readonly string[]): string | string[] {
  if (typeof dir === "string" ? dir === "" : dir.includes("")) {
    throw new TypeError("fast-fs-hash: an empty directory path would mean the working directory");
  }
  return countDirs(dir);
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
 * it, with `diskBytes: true`.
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
  );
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

/**
 * Copy a file, a symbolic link or a folder with all it holds to `to`, which must not exist yet.
 *
 * - Kept: the bytes and holes, permissions, access and modification times, symbolic links (as links, with their exact
 *   text), hard links between names of the tree; on macOS also extended attributes, access control lists and the hidden
 *   flag; on Linux the `user.*` attributes and POSIX access control lists.
 * - Not kept: the owner (the copy is the caller's), so nor the set-user-id and set-group-id bits of a file; on macOS
 *   the locked flags, and list entries the source inherited (the copy inherits its own); on Linux file capabilities.
 * - No link is followed, `from` itself included: its target is neither read nor changed.
 * - `to` appears at once, complete. Missing parent folders of `to` are made.
 * - Sockets, pipes and devices are left out and listed in the result.
 * - A mounted file system inside `from` is copied too.
 *
 * On any failure the promise rejects with an error as node's `fs` gives them (`code`, `path` what failed, `dest`),
 * and nothing is left at `to`: `EEXIST` when `to` exists, a dangling link included, which is left as it is; `EINVAL`
 * when `to` is inside `from`, or `from` is a socket, pipe or device; `EBUSY` when a file or folder of `from` was
 * changed during its copy, though not for a file rewritten in place while one call clones its folder (below); `EACCES`
 * on anything in `from` that cannot be read, or a folder of `to` that cannot be written. A path with a NUL, or an empty
 * one, throws a TypeError.
 *
 * The copy is made beside `to` as `.fsh-<16 hex digits>.tmp`, then renamed; a process killed meanwhile leaves it there.
 *
 * On APFS a folder is cloned in one system call, many times faster than `cp`. `exclude`, `copyOnWrite: false`, and a
 * folder holding a socket, a pipe, a mount, a locked entry or an access control list, or going into one whose list is
 * inherited, take the slower copy, entry by entry on several threads.
 *
 * @example
 * ```ts
 * const { skipped } = await cloneTree("project", "backup/project", { exclude: "node_modules" });
 * ```
 *
 * @param from What to copy. Resolved to an absolute path.
 * @param to The copy's path. Resolved to an absolute path.
 * @param options Names left out, and whether the copy may share disk blocks with the source.
 */
export function cloneTree(from: string, to: string, options?: CloneTreeOptions): Promise<CloneTreeResult> {
  return nativeCloneTree(pruneDirs(from), pruneDirs(to), countGlobs(options?.exclude), options?.copyOnWrite);
}

/**
 * Synchronous variant of {@link cloneTree}: blocks the JS thread until the copy is done, and throws its errors.
 * @param from What to copy. Resolved to an absolute path.
 * @param to The copy's path. Resolved to an absolute path.
 * @param options Names left out, and whether the copy may share disk blocks with the source.
 */
export function cloneTreeSync(from: string, to: string, options?: CloneTreeOptions): CloneTreeResult {
  return nativeCloneTreeSync(pruneDirs(from), pruneDirs(to), countGlobs(options?.exclude), options?.copyOnWrite);
}

/** Long enough that a build directory this stale belongs to a node you have stopped running. */
const COMPILE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A day of grace, so a machine that swept while another run was starting cannot evict its cache. */
const COMPILE_CACHE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** Its own gate id: the root may hold caches for several tools, and each should sweep on its own clock. */
const COMPILE_CACHE_ID = "node-compile-cache";

/** Where to sweep and what to pin, or `undefined` when there is nothing to sweep. */
function compileCachePlan(options: PruneCompileCacheOptions | undefined): { dir: string; live?: string } | undefined {
  // Node ≥22.8; and `undefined` whenever this process has no compile cache enabled.
  const live = (nodeModule as { getCompileCacheDir?: () => string | undefined }).getCompileCacheDir?.();
  const dir = options?.dir === undefined ? (live === undefined ? undefined : dirname(live)) : pruneDirs(options.dir);
  if (dir === undefined) {
    return undefined;
  }
  // Pin only a live directory that really sits in the root being swept.
  return live !== undefined && dirname(live) === dir ? { dir, live } : { dir };
}

/**
 * Shared native call. `keep` is by basename, and a directory holding the running node's
 * code cache is exactly the ground truth `keep` is for — it outranks every age rule.
 */
function compileCacheArgs(plan: { dir: string; live?: string }, o: PruneCompileCacheOptions | undefined) {
  const minIntervalMs = o?.minIntervalMs ?? COMPILE_CACHE_MIN_AGE_MS;
  const options: PruneFilesOptions = {
    unit: "dir",
    id: COMPILE_CACHE_ID,
    maxAgeMs: o?.maxAgeMs ?? COMPILE_CACHE_MAX_AGE_MS,
    minAgeMs: o?.minAgeMs ?? COMPILE_CACHE_MIN_AGE_MS,
    minIntervalMs,
    leaseMs: minIntervalMs,
    // Spread in only when set: under `exactOptionalPropertyTypes` an explicit
    // `undefined` is not the same as an absent optional property.
    ...(plan.live !== undefined && { keep: basename(plan.live) }),
    ...(o?.maxCount !== undefined && { maxCount: o.maxCount }),
    ...(o?.maxTotalBytes !== undefined && { maxTotalBytes: o.maxTotalBytes }),
    ...(o?.dryRun !== undefined && { dryRun: o.dryRun }),
  };
  return [plan.dir, options] as const;
}

/** The live directory's sweep under {@link PruneCompileCacheOptions.maxLiveBytes}, or `undefined` when none runs. */
function compileCacheLiveArgs(
  plan: { dir: string; live?: string },
  o: PruneCompileCacheOptions | undefined,
  root: PruneResult,
): readonly [string, PruneFilesOptions] | undefined {
  const maxLiveBytes = o?.maxLiveBytes;
  if (maxLiveBytes === undefined || plan.live === undefined || root.skipped) {
    return undefined;
  }
  return [plan.live, { maxTotalBytes: maxLiveBytes, ...(o?.dryRun !== undefined && { dryRun: o.dryRun }) }];
}

/** `root` with the live directory's counts added. */
function addPruneResult(root: PruneResult, live: PruneResult): PruneResult {
  root.scanned += live.scanned;
  root.deleted += live.deleted;
  root.deletedBytes += live.deletedBytes;
  root.errors += live.errors;
  root.kept += live.kept;
  return root;
}

/**
 * Reclaim node's V8 compile cache (`NODE_COMPILE_CACHE`): one directory per node build,
 * and an upgrade orphans the previous one permanently — nothing in node ever deletes it.
 *
 * Evicts whole build directories by age, by default never files inside one (see `maxLiveBytes`): an entry's mtime is when
 * it was *compiled*, so the hottest entry in a warm cache is also the oldest, and age
 * inside a directory would evict precisely backwards. The directory this process is using
 * is pinned outright and can never be evicted, however old — a year on one node version
 * and one dependency tree is a warm cache, not a stale one.
 *
 * Refreshes the live directory's mtime, so "old" means *unused* rather than merely fully
 * warm — otherwise a cache in daily use with nothing left to compile ages out on schedule.
 * Directories belonging to tools that never call this still age on write time alone.
 *
 * Gated on disk to once a day by default, so calling it on every process start is free.
 * Does nothing when this process has no compile cache and no `dir` was given.
 *
 * @param options Which root to sweep and how much to keep; every field has a default.
 */
export async function pruneNodeCompileCache(options?: PruneCompileCacheOptions): Promise<PruneResult> {
  const plan = compileCachePlan(options);
  if (plan === undefined) {
    return { scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0, skipped: true };
  }
  if (plan.live !== undefined && !options?.dryRun) {
    const now = new Date();
    await promises.utimes(plan.live, now, now).catch(() => {}); // Best-effort: a read-only cache still prunes.
  }
  const root = await pruneFiles(...compileCacheArgs(plan, options));
  const live = compileCacheLiveArgs(plan, options, root);
  return live === undefined ? root : addPruneResult(root, await pruneFiles(...live));
}

/**
 * Synchronous variant of {@link pruneNodeCompileCache}. Blocks the JS thread for the scan
 * and the deletions — but the interval gate makes all but one call a day a single `stat`.
 * @param options Which root to sweep and how much to keep; every field has a default.
 */
export function pruneNodeCompileCacheSync(options?: PruneCompileCacheOptions): PruneResult {
  const plan = compileCachePlan(options);
  if (plan === undefined) {
    return { scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0, skipped: true };
  }
  if (plan.live !== undefined && !options?.dryRun) {
    try {
      const now = new Date();
      utimesSync(plan.live, now, now);
    } catch {
      // Best-effort, exactly as in the async variant.
    }
  }
  const root = pruneFilesSync(...compileCacheArgs(plan, options));
  const live = compileCacheLiveArgs(plan, options, root);
  return live === undefined ? root : addPruneResult(root, pruneFilesSync(...live));
}

/**
 * Hash a file and return the digest as a 32-character hex string.
 * Convenience wrapper around {@link digestFile} + {@link hashToHex}.
 * @param path File path.
 * @param throwOnError If false, returns an all-zero hex string on error. Default true.
 */
export async function digestFileToHex(path: string, throwOnError?: boolean): Promise<string> {
  return hashToHex(await XxHash128Stream.digestFile(path, throwOnError));
}

/**
 * Hash multiple files in parallel and return an array of 32-character hex strings.
 * Each string is the individual xxHash3-128 digest of the corresponding file.
 * @param paths Array of file paths.
 * @param concurrency Max parallel file reads (JS-level batching, 1..64). Default 8.
 * @param throwOnError If false, returns all-zero hex for unreadable files. Default true.
 */
export async function digestFilesToHexArray(
  paths: readonly string[],
  concurrency?: number,
  throwOnError?: boolean,
): Promise<string[]> {
  const n = paths.length;
  if (n === 0) {
    return [];
  }
  const conc = concurrency && concurrency > 0 && concurrency <= 64 ? concurrency : 8;
  const result = new Array<string>(n);
  let i = 0;
  const run = async () => {
    while (i < n) {
      const idx = i++;
      result[idx] = hashToHex(await XxHash128Stream.digestFile(paths[idx], throwOnError));
    }
  };
  const workers = new Array(Math.min(conc, n));
  for (let w = 0; w < workers.length; w++) {
    workers[w] = run();
  }
  await Promise.all(workers);
  return result;
}

/**
 * Read a file and LZ4-block-compress it asynchronously on a pool thread.
 * Returns the compressed data and the original uncompressed size (needed for decompression).
 * Max file size: 512 MiB.
 * @param path File path.
 */
export const lz4ReadAndCompress: (path: string) => Promise<Lz4ReadAndCompressResult> = binding.lz4ReadAndCompress;

/**
 * Decompress LZ4 data and write to a file asynchronously on a pool thread.
 * Creates parent directories if needed. The inverse of {@link lz4ReadAndCompress}.
 * @param compressedData LZ4-compressed data. Read on a pool thread — do not detach
 *   or resize its backing ArrayBuffer until the returned promise settles.
 * @param uncompressedSize Original uncompressed size (from lz4ReadAndCompress).
 * @param path Output file path.
 */
export const lz4DecompressAndWrite: (
  compressedData: Uint8Array,
  uncompressedSize: number,
  path: string,
) => Promise<boolean> = binding.lz4DecompressAndWrite;

/**
 * Wake idle native pool threads so they can self-terminate and free memory.
 * Threads with pending work will continue running — this is not a shutdown.
 * Threads respawn automatically when new work arrives.
 */
export const threadPoolTrim: () => void = binding.poolTrim;

export { clearLeases, withLease } from "./lease";
export {
  escapeGlob,
  findCommonRootPath,
  hashesToHexArray,
  hashToHex,
  normalizeFilePaths,
  releaseLease,
  toComparablePath,
  toRelativePath,
  tryLease,
};
