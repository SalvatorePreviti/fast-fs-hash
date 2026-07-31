/**
 * Public types for fast-fs-hash.
 *
 * @module
 */

/** Result of {@link pruneFiles} / {@link pruneFilesSync}. */
export interface PruneResult {
  /** Candidate files examined (`0` when the size guard skipped the scan entirely). */
  scanned: number;
  /** Files deleted — or, with `dryRun`, that would have been deleted. */
  deleted: number;
  /** Sum of the deleted files' sizes in bytes, as a `bigint`. */
  deletedBytes: bigint;
  /** Files slated for deletion that could not be unlinked (in-use / permission). `0` in `dryRun`. */
  errors: number;
  /** Candidate files deliberately retained (policy survivors + `maxDeletes` leftovers). */
  kept: number;
}

/** Result of {@link dirStats} / {@link dirStatsSync}. */
export interface DirStats {
  /** Total matched entries (`files + dirs + others`). */
  count: number;
  /** Number of regular files among the matches. */
  files: number;
  /** Number of directories among the matches. */
  dirs: number;
  /** Number of other entries (symlinks, fifos, sockets, …) among the matches. */
  others: number;
  /** Sum of the matched regular files' sizes in bytes, as a `bigint` (handles multi-TB totals). */
  bytes: bigint;
}

/** Options for {@link countFiles} / {@link countFilesSync} / {@link dirStats} / {@link dirStatsSync}. */
export interface CountFilesOptions {
  /** Glob pattern(s) matched against each entry's file name (git/rsync-style, e.g. `"*.ts"`). */
  match?: string | readonly string[];
  /** Extension(s) to match, with or without the leading dot (e.g. `"ts"` or `".ts"`). Case-sensitive. */
  extensions?: string | readonly string[];
  /** Stop counting once this many entries match. `0`/omitted = no limit. */
  max?: number;
  /** Recurse into subdirectories. Default `false` (direct entries only). */
  recursive?: boolean;
  /**
   * Count only regular files — exclude directories, symlinks, and other entries.
   * Default `false` (every entry counts). Note: enabling this opts out of the
   * macOS O(1) fast path (it must enumerate to classify entries).
   */
  onlyFiles?: boolean;
  /**
   * Exclude dot-prefixed names (and, when recursive, don't descend dot-directories).
   * Default `false` (hidden entries are included). Enabling this opts out of the
   * macOS O(1) fast path.
   */
  skipHidden?: boolean;
}

/**
 * Options for {@link removeFiles} / {@link removeFilesSync} — the candidate
 * filters of {@link PruneFilesOptions} with no retention policy, since every
 * match is deleted.
 */
export interface RemoveFilesOptions {
  /** Glob pattern(s) selecting which file names are deleted (e.g. `"*.tmp"`). Use `escapeGlob` for literal text. */
  match?: string | readonly string[];
  /** Extension(s) selecting files to delete, with or without the leading dot. Case-sensitive. */
  extensions?: string | readonly string[];
  /**
   * Suffixes that bind several files into one unit (e.g. `[".mjs", ".mjs.map"]`).
   * Only affects reporting here — every unit is deleted either way — but keeps
   * the option shape identical to {@link pruneFiles} so the two are swappable.
   */
  group?: string | readonly string[];
  /** Cap the number of files deleted in this call (bounds latency). `0`/omitted = unlimited. */
  maxDeletes?: number;
  /** Report what would be deleted without deleting anything. */
  dryRun?: boolean;
  /** Exclude dot-prefixed names. Default `true` — this API deletes, and eating a stray `.npmrc` is unrecoverable. */
  skipHidden?: boolean;
}

/** Options for {@link pruneFiles} / {@link pruneFilesSync}. */
export interface PruneFilesOptions {
  /** Glob pattern(s) selecting which file names are prune candidates (e.g. `"*.tmp"`). */
  match?: string | readonly string[];
  /** Extension(s) selecting candidates, with or without the leading dot. Case-sensitive. */
  extensions?: string | readonly string[];
  /**
   * Suffixes that group several files into one unit pruned together — the unit's
   * age is its newest member's mtime (e.g. `[".mjs", ".mjs.map", ".fsh"]` keeps a
   * built artifact's sidecars with it). Omitted ⇒ each file is its own unit.
   */
  group?: string | readonly string[];
  /** Keep at most this many newest units; delete the rest. `0`/omitted = no count limit. */
  maxCount?: number;
  /** Delete units whose newest file is older than this many milliseconds. `0`/omitted = no age limit. */
  maxAgeMs?: number;
  /** Keep newest units until their cumulative size would exceed this many bytes. `0`/omitted = no size limit. */
  maxTotalBytes?: number | bigint;
  /**
   * Delete oldest units until the directory's filesystem has at least this many
   * bytes free (measured on the first directory's volume). `0`/omitted = disabled.
   */
  minFreeBytes?: number | bigint;
  /** Cap the number of files deleted in this call (bounds latency on a big backlog). `0`/omitted = unlimited. */
  maxDeletes?: number;
  /**
   * Skip pruning entirely unless the directory holds at least this many entries —
   * an O(1) check on macOS (`getattrlist`). Defaults to `maxCount + 1` in the
   * count-only case (nothing can exceed the budget below it), else no guard.
   */
  minEntries?: number;
  /** Report what would be deleted (`scanned`/`deleted`/`deletedBytes`) without deleting anything. */
  dryRun?: boolean;
  /**
   * Exclude dot-prefixed names from the candidate set. Default `true` — unlike
   * {@link CountFilesOptions.skipHidden}, which defaults to `false`: this API
   * deletes, and eating a stray `.gitkeep`/`.npmrc` is unrecoverable. Set `false`
   * to prune hidden files too.
   */
  skipHidden?: boolean;
}

/**
 * Result of {@link findProjectRoot} / {@link findProjectRootSync}.
 *
 * Every field is independently populated as the walker climbs the parent
 * chain from the start path. A field is `null` when its marker was not
 * found before the walk hit a stop boundary (filesystem root, user home,
 * enclosing `.git`, or the depth cap of 128).
 */
export interface ProjectRoot {
  /** Innermost directory containing a `.git` (directory OR file). Matches `git rev-parse --show-toplevel`. */
  gitRoot: string | null;
  /** Outermost directory containing a `.git` *directory*. `null` when not inside a submodule/worktree. */
  gitSuperRoot: string | null;
  /** First `package.json` encountered walking up from the start path. */
  nearestPackageJson: string | null;
  /** Last `package.json` walking up, bounded by `gitRoot` (does not cross into a superproject). */
  rootPackageJson: string | null;
  /** First `tsconfig.json` encountered walking up from the start path. */
  nearestTsconfigJson: string | null;
  /** Last `tsconfig.json` walking up, bounded by `gitRoot`. */
  rootTsconfigJson: string | null;
  /** First `node_modules/` directory encountered walking up. */
  nearestNodeModules: string | null;
  /** Last `node_modules/` walking up, bounded by `gitRoot`. */
  rootNodeModules: string | null;
  /**
   * The canonical lockfile next to {@link rootPackageJson}, or `null` if
   * none exists. Picks whichever of `pnpm-lock.yaml`, `yarn.lock`, or
   * `package-lock.json` has the most recent mtime — the active package
   * manager rewrites its lockfile on every install, so stale lockfiles
   * left behind from a tool switch are passed over naturally. Ties on
   * mtime resolve in the order pnpm > yarn > npm. Bun's `bun.lockb` is
   * intentionally not included.
   */
  rootLockfile: string | null;
}

/** Options for {@link findNearestFile} / {@link findNearestFileSync}. */
export interface FindNearestFileOptions {
  /**
   * Stop the walk at this directory (or any strict ancestor of it) without
   * probing it — the same rule as {@link findProjectRoot}'s `stopPath`.
   */
  stopPath?: string;
  /**
   * Also return the matched file's bytes, read during the same walk. Saves the
   * caller a second `open` of a path the walker just had in hand.
   */
  read?: boolean;
}

/** Result of {@link findNearestFile} / {@link findNearestFileSync}. */
export interface NearestFile {
  /** Absolute path of the first match walking up, or `null` if nothing matched. */
  path: string | null;
  /**
   * File bytes — non-`null` only when `read` was requested **and** the read
   * succeeded. A match that could not be read (permission, larger than 64 MiB,
   * deleted mid-walk) yields a non-`null` `path` with a `null` `content`.
   */
  content: Buffer | null;
}

/**
 * Result of {@link findNearestProjectFiles} / {@link findNearestProjectFilesSync}.
 *
 * Each field is the FIRST occurrence walking up from the start path. The walk
 * stops as soon as all three fields are populated, or at a stop boundary
 * (filesystem root, user home, optional `stopPath`, or the depth cap of 128).
 */
export interface NearestProjectFiles {
  /** First `package.json` (regular file) encountered walking up from the start path. */
  packageJson: string | null;
  /** First `tsconfig.json` (regular file) encountered walking up from the start path. */
  tsconfigJson: string | null;
  /** First `node_modules/` directory encountered walking up. Also detected when the
   *  start path is already inside a `node_modules` tree. */
  nodeModules: string | null;
}

/**
 * Stateless xxHash128 digest functions — available as static methods on XxHash128Stream.
 */
export interface IXxHash128Functions {
  digestBuffer(input: Uint8Array): Buffer;
  digestBufferRange(input: Uint8Array, offset: number, length?: number): Buffer;
  digestBufferTo<TOut extends Uint8Array = Buffer>(input: Uint8Array, out: TOut, outOffset?: number): TOut;
  digestBufferRangeTo<TOut extends Uint8Array = Buffer>(
    input: Uint8Array,
    offset: number,
    length: number,
    out: TOut,
    outOffset?: number
  ): TOut;
  digestString(input: string): Buffer;
  digestStringTo<TOut extends Uint8Array = Buffer>(input: string, out: TOut, outOffset?: number): TOut;
  digestFile(path: string, throwOnError?: boolean): Promise<Buffer>;
  digestFileTo<TOut extends Uint8Array = Buffer>(
    path: string,
    out: TOut,
    outOffset?: number,
    throwOnError?: boolean
  ): Promise<TOut>;
  digestFilesSequential(paths: readonly string[], throwOnError?: boolean): Promise<Buffer>;
  digestFilesSequentialTo<TOut extends Uint8Array>(
    paths: readonly string[],
    out: TOut,
    outOffset?: number,
    throwOnError?: boolean
  ): Promise<TOut>;
  digestFilesParallel(paths: readonly string[], concurrency?: number, throwOnError?: boolean): Promise<Buffer>;
  digestFilesParallelTo<TOut extends Uint8Array>(
    paths: readonly string[],
    out: TOut,
    outOffset?: number,
    concurrency?: number,
    throwOnError?: boolean
  ): Promise<TOut>;
}
