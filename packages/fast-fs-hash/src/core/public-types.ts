/**
 * Public types for fast-fs-hash.
 *
 * @module
 */

/** Result of {@link pruneFiles} / {@link pruneFilesSync}. */
/** Result of {@link lz4ReadAndCompress}. */
export interface Lz4ReadAndCompressResult {
  /** The LZ4-compressed bytes. */
  data: Buffer;
  /** Original byte length — {@link lz4DecompressBlock} needs it to size its output. */
  uncompressedSize: number;
}

/**
 * What a {@link pruneFiles} / {@link removeFiles} pass examined and deleted.
 * Under `unit: "dir"` every count below is directories rather than files —
 * except `deletedBytes`, which is always the bytes of the files removed. With
 * {@link PruneFilesOptions.moveTo}, "deleted" reads as "moved" in all of them.
 */
export interface PruneResult {
  /** Candidate files examined (`0` when the size guard skipped the scan entirely). */
  scanned: number;
  /** Files this call deleted — or, with `dryRun`, would have. One already gone (another sweep got there first) counts
   *  nowhere, neither here nor in `errors`. */
  deleted: number;
  /** Sum of the deleted files' sizes in bytes, as a `bigint`. */
  deletedBytes: bigint;
  /** Files slated for deletion that could not be unlinked (in-use / permission), or moved (`moveTo` holds the name
   *  too, or one of its `group` unit). `0` in `dryRun`. */
  errors: number;
  /** Candidate files deliberately retained (policy survivors + `maxDeletes` leftovers). */
  kept: number;
  /** `true` when a {@link PruneFilesOptions.leaseMs} lease was already held, so
   *  nothing was scanned or deleted. Absent (not `false`) on every other path. */
  skipped?: boolean;
  /**
   * With {@link PruneFilesOptions.listDeleted}: the absolute path of each file (each folder, under `unit: "dir"`)
   * counted in `deleted`, in the order they were deleted, stalest first. Empty when the sweep was skipped. Absent
   * unless asked.
   */
  deletedPaths?: string[];
  /**
   * With {@link PruneFilesOptions.listFailures}: each file (each folder, under `unit: "dir"`) counted in `errors`, in
   * the order met, stalest first. Empty when the sweep was skipped and in `dryRun`. Absent unless asked.
   */
  failures?: PruneFailure[];
}

/** An entry {@link pruneFiles} / {@link removeFiles} left in place. */
export interface PruneFailure {
  /** Its absolute path. */
  path: string;
  /**
   * The code node's `fs` gives the error (`EACCES`, `EPERM`, `EBUSY`). Of a folder, the first error met in it,
   * `EBUSY` for a file system mounted there. `EEXIST`: `moveTo` holds the name, or that of another file of its `group`
   * unit.
   */
  code: string;
}

/** Options for {@link cloneTree} / {@link cloneTreeSync}. */
export interface CloneTreeOptions {
  /**
   * Glob pattern(s) of names left out of a folder's copy at every depth, with all they hold (e.g. `"node_modules"`),
   * matched as {@link CountFilesOptions.exclude}. `from` itself is never matched.
   */
  exclude?: string | readonly string[];
  /**
   * Whether a copied file shares its disk blocks with the source until one of the two is written (copy-on-write).
   * - Unset: where the file system can (APFS, Btrfs, XFS, ReFS), else the bytes are copied.
   * - `true`: required. The call fails with `ENOTSUP` or `EXDEV` on the first file that cannot; always on Windows and
   *   FreeBSD, which do not tell.
   * - `false`: never, every byte is written anew. On Windows it fails with `ENOTSUP` on a volume that may share
   *   them unasked (ReFS, a Dev Drive).
   */
  copyOnWrite?: boolean;
  /**
   * Copy a folder others work in (a build, an editor), where without it a change during the copy fails with `EBUSY`.
   * Each entry is copied as it is met, so the copy may mix moments: not for a source deleted afterwards. Default
   * `false`.
   * - A file being written is copied as its bytes stand, perhaps half-written, up to the size it had when opened
   *   (64 MiB for an empty one), with the time it had before.
   * - An entry deleted, or replaced by one of another kind, between its listing and its copy is left out; one that
   *   comes meanwhile may be.
   * - Names of one file stay so, unless it is written between their copies (not told on Windows); links that share a
   *   file become links of their own.
   * - Anything else still fails, with `ENOENT` for `from` itself being gone or of another kind when it is opened, or
   *   for a folder gone or replaced by the end. On Windows a file its writer lets nobody read fails, and so may a
   *   deleted one still held open.
   */
  live?: boolean;
}

/** Result of {@link cloneTree} / {@link cloneTreeSync}. */
export interface CloneTreeResult {
  /** Absolute paths of the sockets, pipes and devices in `from`, which are not copied, in no order. */
  skipped: string[];
}

/** Result of {@link dirStats} / {@link dirStatsSync} where `bytes` may be turned off. */
export interface DirStatsCounts {
  /** Total matched entries (`files + dirs + others`). */
  count: number;
  /** Number of regular files among the matches. */
  files: number;
  /** Number of directories among the matches. */
  dirs: number;
  /** Number of other entries (symlinks, fifos, sockets, …) among the matches. */
  others: number;
  /**
   * Sum of the matched regular files' sizes in bytes, as a `bigint` (handles multi-TB totals). Absent with
   * {@link DirStatsOptions.bytes} `false`.
   */
  bytes?: bigint;
  /**
   * With {@link DirStatsOptions.diskBytes}: the bytes the matched entries and each path given take on disk, as a
   * `bigint`. Absent unless asked, and on Windows.
   */
  diskBytes?: bigint;
  /**
   * With {@link DirStatsOptions.diskBytes}: how many entries `diskBytes` lacks, as they were gone or could not be read,
   * a directory that could not be listed included, and one more for each path given that does not exist or cannot be
   * looked up. Absent when `diskBytes` is.
   */
  unreadable?: number;
  /**
   * With {@link DirStatsOptions.newestMtime}: the newest modification time of the entries `count` counts, in
   * milliseconds as node's `mtimeMs`; `0` when none is after 1970. Absent unless asked.
   */
  newestMtimeMs?: number;
}

/** Result of {@link dirStats} / {@link dirStatsSync}. */
export interface DirStats extends DirStatsCounts {
  bytes: bigint;
}

/** Options for {@link countFiles} / {@link countFilesSync} / {@link dirStats} / {@link dirStatsSync}. */
export interface CountFilesOptions {
  /** Glob pattern(s) matched against each entry's file name (git/rsync-style, e.g. `"*.ts"`). */
  match?: string | readonly string[];
  /** Extension(s) to match, with or without the leading dot (e.g. `"ts"` or `".ts"`). Case-sensitive. */
  extensions?: string | readonly string[];
  /**
   * Glob pattern(s) whose matches are never candidates, whatever `match`/`extensions` say.
   * Selecting broadly and carving out precisely is the only way to express "everything except",
   * which no include-glob can.
   *
   * Under `recursive`, an excluded **directory** is not descended into either — `"node_modules"`
   * skips the subtree rather than merely leaving its own entry uncounted, exactly as `skipHidden`
   * treats dot-directories. That is also the cheaper answer.
   */
  exclude?: string | readonly string[];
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

/** Options for {@link dirStats} / {@link dirStatsSync}. */
export interface DirStatsOptions extends CountFilesOptions {
  /**
   * Sum the files' sizes in {@link DirStats.bytes}. Default `true`. `false` leaves `bytes` out and saves
   * reading each file's size: the main cost of the scan on Linux, on macOS only in directories of many files. On
   * Windows sizes cost nothing.
   */
  bytes?: boolean;
  /**
   * Give the space on disk too, in {@link DirStats.diskBytes}, as `du` counts it: what each matched entry is allocated,
   * a directory and a link itself included, so a sparse or compressed file counts less than its size. Default `false`.
   * On macOS a tree of many directories takes up to a third longer; on Linux, one read more per directory and link.
   *
   * - Everything counts once over all the paths given: a file of several hard links, a directory given twice or inside
   *   another one given.
   * - Each path given counts itself too, whatever the filters: a directory, a file, or a link, whose target's entries
   *   then count in the other figures only.
   * - An entry that is gone or cannot be read never throws: it counts in {@link DirStats.unreadable}.
   *
   * Not on Windows, where both figures are absent.
   */
  diskBytes?: boolean;
  /**
   * Give the newest modification time too, in {@link DirStats.newestMtimeMs}. The entries counted are those of `count`:
   * files, directories and links alike, a link by its own time, unless `onlyFiles` or another filter leaves them out;
   * with `recursive`, those of the whole tree. The directories given are not among them, so that an entry deleted right
   * in one, which changes its time alone, does not show. Default `false`.
   */
  newestMtime?: boolean;
}

/** {@link DirStatsOptions} that keep {@link DirStats.bytes} in the result. */
export interface DirStatsSizedOptions extends DirStatsOptions {
  bytes?: true;
}

/**
 * Options for {@link removeFiles} / {@link removeFilesSync} — the candidate
 * filters of {@link PruneFilesOptions} with no retention policy, since every
 * match is deleted.
 */
export interface RemoveFilesOptions {
  /**
   * What a candidate is — see {@link PruneFilesOptions.unit}. `"dir"` deletes matching direct
   * **subdirectories** with their whole tree, which is how a cache whose unit is a folder
   * invalidates one: the alternative is enumerating the tree into JS to unlink it file by file.
   */
  unit?: "file" | "dir";
  /** Glob pattern(s) selecting which file names are deleted (e.g. `"*.tmp"`). Use `escapeGlob` for literal text. */
  match?: string | readonly string[];
  /** Extension(s) selecting files to delete, with or without the leading dot. Case-sensitive. */
  extensions?: string | readonly string[];
  /** Glob pattern(s) protected from deletion, whatever `match`/`extensions` say. See {@link PruneFilesOptions.exclude}. */
  exclude?: string | readonly string[];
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
  /** Name each deleted path in {@link PruneResult.deletedPaths}. See {@link PruneFilesOptions.listDeleted}. */
  listDeleted?: boolean;
  /** Name each path left in place in {@link PruneResult.failures}. See {@link PruneFilesOptions.listFailures}. */
  listFailures?: boolean;
  /** Exclude dot-prefixed names. Default `true` — this API deletes, and eating a stray `.npmrc` is unrecoverable. */
  skipHidden?: boolean;
}

/** Options for {@link pruneFiles} / {@link pruneFilesSync}. */
export interface PruneFilesOptions {
  /**
   * What a candidate is. `"file"` (default) prunes the direct regular files and never
   * enters a subdirectory. `"dir"` prunes the direct **subdirectories** instead, each
   * evicted with its whole tree — for a cache whose unit of retention is a folder, like
   * node's compile cache (see {@link pruneNodeCompileCache}).
   *
   * Under `"dir"` every filter, the retention policy and {@link PruneResult}'s counts
   * read as directories. A directory's age is the newest mtime in its tree (its own, its
   * subdirectories' and its files'), since a folder's own mtime moves only when an entry
   * directly in it comes or goes. Measuring a tree costs a walk: every candidate's under
   * `maxCount`, `maxTotalBytes` or `minFreeBytes`; under `maxAgeMs` alone, only the
   * candidates whose own mtime is past the cutoff. The file mode gets both from the scan.
   *
   * Symlinks are never candidates and never followed, in either mode. Under `"dir"` an
   * evicted tree goes at any depth (bounded by the open-file limit, one directory per level;
   * on Windows, by 32,767 UTF-16 units of path), but never across into another file system: a
   * mount inside it stays, with the directories around it, and the candidate counts in
   * `errors`. On Windows a volume mount point, like a junction, is only removed as a link.
   * {@link PruneFilesOptions.moveTo} enters no tree: it renames the folder with all it holds, mounts too.
   */
  unit?: "file" | "dir";
  /**
   * Names this policy's gates, so several policies can share a directory: it separates
   * both the {@link PruneFilesOptions.leaseMs} key and the {@link PruneFilesOptions.minIntervalMs}
   * marker, which are otherwise keyed on the directory alone — the first policy to sweep
   * would then silence the second for the whole interval. Omitted ⇒ one unnamed policy
   * per directory. Non-word characters are replaced, since it becomes part of a file name.
   */
  id?: string;
  /** Glob pattern(s) selecting which file names are prune candidates (e.g. `"*.tmp"`). */
  match?: string | readonly string[];
  /** Extension(s) selecting candidates, with or without the leading dot. Case-sensitive. */
  extensions?: string | readonly string[];
  /**
   * Glob pattern(s) that disqualify a candidate, whatever `match`/`extensions` say. Unlike
   * {@link PruneFilesOptions.keep} — which pins named files a policy would otherwise evict —
   * this decides what the policy is allowed to see at all, so its budgets are computed over
   * the remainder. Selecting broadly and carving out precisely is the only way to express
   * "every artifact except these bundles'", which no include-glob can.
   */
  exclude?: string | readonly string[];
  /**
   * Suffixes that group several files into one unit pruned together — the unit's
   * age is its newest member's mtime (e.g. `[".mjs", ".mjs.map", ".fsh"]` keeps a
   * built artifact's sidecars with it). Omitted ⇒ each file is its own unit.
   */
  group?: string | readonly string[];
  /** Keep at most this many newest units; delete the rest. `0`/omitted = no count limit. */
  maxCount?: number;
  /**
   * Delete units whose newest file is older than this many milliseconds (under
   * `unit: "dir"`, the newest mtime in the tree). `0`/omitted = no age limit.
   *
   * Note what "old" means: mtime records when a file was *written*. For a cache
   * that is written once and read often this evicts backwards — the entry that
   * never changes is the oldest on disk, and usually the dearest to rebuild. If
   * these units are {@link FileHashCache} entries, set that cache's `touchOnUse`
   * so a hit stamps its mtime; this then reads as "not *used* in N ms", which is
   * almost certainly what you meant.
   */
  maxAgeMs?: number;
  /**
   * Protection floor: never evict a unit whose newest file (under `unit: "dir"`, the
   * newest mtime in its tree) is younger than this,
   * whatever `maxCount` / `maxTotalBytes` / `minFreeBytes` would say. Their budgets
   * may then be exceeded — deliberately, since deleting an artifact something is
   * still using costs more than the overage. `0`/omitted = no floor.
   *
   * Use it when eviction order (mtime) is only a proxy for "in use". When you
   * actually know which files are live, name them in {@link PruneFilesOptions.keep}
   * instead — that is exact, this is a safety net for the ones you don't know about.
   */
  minAgeMs?: number;
  /**
   * File names (basenames) that are never evicted. A match pins the whole unit, so
   * an artifact's sidecars survive with it rather than being torn apart.
   *
   * This is the caller's ground truth — "these are the files I just wrote, and the
   * ones I am about to read" — and it beats any age heuristic. Names not present in
   * the directory are simply ignored.
   */
  keep?: string | readonly string[];
  /** Keep newest units until their cumulative size would exceed this many bytes. `0`/omitted = no size limit. */
  maxTotalBytes?: number | bigint;
  /**
   * Delete oldest units until the directory's filesystem has at least this many
   * bytes free (measured on the first directory's volume). `0`/omitted = disabled.
   */
  minFreeBytes?: number | bigint;
  /**
   * Cap the number of files deleted in this call (bounds latency on a big backlog), or of
   * directories under `unit: "dir"` — where one of them is a whole tree, so the cap bounds
   * far more work. `0`/omitted = unlimited.
   */
  maxDeletes?: number;
  /**
   * Skip pruning entirely unless the directory holds at least this many entries —
   * an O(1) check on macOS (`getattrlist`). Defaults to `maxCount + 1` in the
   * count-only case (nothing can exceed the budget below it), else no guard.
   */
  minEntries?: number;
  /**
   * Run this sweep at most once per interval, process-wide (see {@link tryLease}).
   * A losing caller returns `{ skipped: true }` having touched nothing; the winner
   * releases its lease if the sweep throws, so a failure retries instead of waiting
   * out the interval. Pruning is housekeeping — the point is that a burst of writes,
   * or several worker threads sharing a cache directory, sweeps once rather than
   * once each. `0`/omitted = every call sweeps.
   *
   * The lease is keyed on the directories and {@link PruneFilesOptions.id}, so two
   * policies over one directory only take turns when they share an id; `dryRun` never
   * leases. For anything else, gate the call yourself with {@link tryLease}.
   */
  leaseMs?: number;
  /**
   * Skip the sweep unless this long has passed since the last one *completed*,
   * remembered on disk — so it holds across process restarts, where
   * {@link PruneFilesOptions.leaseMs} forgets. A short-lived CLI or a fresh test
   * run would otherwise re-sweep every invocation. Losing returns
   * `{ skipped: true }`. `0`/omitted = no interval.
   *
   * The timestamp is the mtime of a `.fast-fs-hash-prune` file in the directory
   * (the first one, when several are pruned together), suffixed with
   * {@link PruneFilesOptions.id} when there is one. Markers are never candidates, with
   * `skipHidden: false` too (only {@link removeFiles} deletes them). Writing it is best-effort: a read-only directory
   * still prunes, it just prunes every time. `dryRun` neither reads nor writes it. A timestamp more than one interval in the future (a
   * clock set back, a directory copied from another machine) is ignored, so it cannot stop sweeps for years.
   *
   * Combines with `leaseMs`: the free in-process gate runs first, the stat second.
   */
  minIntervalMs?: number;
  /**
   * Protect the newest unit from every budget, so a retention policy can never empty
   * the directory it exists to bound — a byte budget below one artifact's size would
   * otherwise wipe the cache. Default `true`.
   *
   * Set `false` only when the candidates are known dead rather than merely surplus
   * (artifacts of a config that no longer exists, say); `keep` and `minAgeMs` still
   * apply. To delete everything unconditionally, use {@link removeFiles}.
   */
  keepNewest?: boolean;
  /** Report what would be deleted (`scanned`/`deleted`/`deletedBytes`) without deleting anything. */
  dryRun?: boolean;
  /**
   * Name each deleted path in {@link PruneResult.deletedPaths} (with `dryRun`, each one that would be), so a tool can
   * show a sweep item by item without walking the directory again. Default `false`: the common call builds no list.
   */
  listDeleted?: boolean;
  /** Name each path that could not be deleted, or moved, and why, in {@link PruneResult.failures}. Default `false`. */
  listFailures?: boolean;
  /**
   * Move what the policy rejects into this folder instead of deleting it: each file (each folder whole, under
   * `unit: "dir"`) is renamed there under its own name, its mtime kept. Resolved to an absolute path; made with its
   * parents when the first entry moves.
   *
   * A folder moves as it is, with the links and the mounts in it.
   *
   * Nothing there is ever replaced: an entry whose name is taken stays where it is and counts in `errors` (so does
   * the second of one name from two directories), and with it every file of its {@link PruneFilesOptions.group} unit.
   *
   * The folder may lie inside a pruned directory: neither it nor a folder it is in is then a candidate.
   *
   * The call fails with nothing moved, a `dryRun` too, when the folder is on another volume than a pruned directory,
   * is one itself or is a file; a sweep also does when it cannot make the folder. Moving frees no space, so together
   * with {@link PruneFilesOptions.minFreeBytes} it throws a `TypeError`, as an empty path does.
   */
  moveTo?: string;
  /**
   * Exclude dot-prefixed names from the candidate set. Default `true` — unlike
   * {@link CountFilesOptions.skipHidden}, which defaults to `false`: this API
   * deletes, and eating a stray `.gitkeep`/`.npmrc` is unrecoverable. Set `false`
   * to prune hidden files too.
   */
  skipHidden?: boolean;
}

/**
 * Options for {@link pruneNodeCompileCache} / {@link pruneNodeCompileCacheSync}.
 * Every field has a default chosen to reclaim only what is unambiguously dead.
 */
export interface PruneCompileCacheOptions {
  /**
   * The `NODE_COMPILE_CACHE` root. Defaults to the parent of the directory this process
   * is actually using, so the caller does not have to re-derive it from the environment.
   * Pass it to sweep a root no process here has enabled — nothing is pinned then, so the
   * `keep` rules below fall back to "never the newest". An empty string is refused with a `TypeError` (it would
   * resolve to the working directory).
   */
  dir?: string;
  /** Evict a build's directory after this long unused. Default 30 days. */
  maxAgeMs?: number;
  /** Protection floor — never evict a directory younger than this. Default 1 day. */
  minAgeMs?: number;
  /** Also cap the root to this many build directories, newest first. Omitted ⇒ age only. Costs a tree walk per
   *  directory to age it. */
  maxCount?: number;
  /** Also cap the root's total size. Costs a tree walk per directory to measure. */
  maxTotalBytes?: number | bigint;
  /**
   * Also cap the entries of the directory this process compiles into, which no other rule touches, to this many
   * bytes, deleting the oldest first. It grows when the code compiled keeps changing path (tools copied into fresh
   * temp folders, scratch worktrees). An entry records no source and its mtime is when it was compiled, so the oldest
   * are often the entries used most: each one evicted is compiled again once. Runs only when the sweep runs (the
   * interval and the lease gate it too); nothing to cap when no directory here is live. Its files add to the result's
   * counts. `0`/omitted ⇒ no cap.
   */
  maxLiveBytes?: number | bigint;
  /** Re-sweep at most this often, remembered on disk across runs. Default 1 day. */
  minIntervalMs?: number;
  /** Report what would be deleted without deleting anything. */
  dryRun?: boolean;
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
  /** Digest a whole buffer. */
  digestBuffer(input: Uint8Array): Buffer;
  /** Digest a byte range of a buffer. */
  digestBufferRange(input: Uint8Array, offset: number, length?: number): Buffer;
  /** {@link digestBuffer} writing into `out` instead of allocating. */
  digestBufferTo<TOut extends Uint8Array = Buffer>(input: Uint8Array, out: TOut, outOffset?: number): TOut;
  /** {@link digestBufferRange} writing into `out` instead of allocating. */
  digestBufferRangeTo<TOut extends Uint8Array = Buffer>(
    input: Uint8Array,
    offset: number,
    length: number,
    out: TOut,
    outOffset?: number,
  ): TOut;
  /** Digest a string's UTF-8 bytes. */
  digestString(input: string): Buffer;
  /** {@link digestString} writing into `out` instead of allocating. */
  digestStringTo<TOut extends Uint8Array = Buffer>(input: string, out: TOut, outOffset?: number): TOut;
  /** Digest a file's contents on a pool thread. */
  digestFile(path: string, throwOnError?: boolean): Promise<Buffer>;
  /** {@link digestFile} writing into `out` instead of allocating. */
  digestFileTo<TOut extends Uint8Array = Buffer>(
    path: string,
    out: TOut,
    outOffset?: number,
    throwOnError?: boolean,
  ): Promise<TOut>;
  /** One digest over several files, hashed in order on a single thread. */
  digestFilesSequential(paths: readonly string[], throwOnError?: boolean): Promise<Buffer>;
  /** {@link digestFilesSequential} writing into `out` instead of allocating. */
  digestFilesSequentialTo<TOut extends Uint8Array>(
    paths: readonly string[],
    out: TOut,
    outOffset?: number,
    throwOnError?: boolean,
  ): Promise<TOut>;
  /** One digest over several files, hashed concurrently across pool threads. */
  digestFilesParallel(paths: readonly string[], concurrency?: number, throwOnError?: boolean): Promise<Buffer>;
  /** {@link digestFilesParallel} writing into `out` instead of allocating. */
  digestFilesParallelTo<TOut extends Uint8Array>(
    paths: readonly string[],
    out: TOut,
    outOffset?: number,
    concurrency?: number,
    throwOnError?: boolean,
  ): Promise<TOut>;
}

/** Options of {@link writeFileAtomic} and {@link writeFileAtomicSync}. */
export interface WriteFileAtomicOptions {
  /**
   * The file's permissions, from `0` to `0o7777`, set exactly (the umask is not applied), on a file already there too.
   * Default: the ones the file has, less its set-ID bits where its owner or group is not the writer's; for a new file,
   * `newMode`. Ignored on Windows.
   */
  mode?: number | undefined;

  /**
   * The permissions of a new file alone, from `0` to `0o7777`, set exactly: a file already there keeps its own. Unused
   * where `mode` is given. Default: those any new file gets (`0o666` less the umask). Ignored on Windows.
   */
  newMode?: number | undefined;

  /**
   * Write nothing when the file already holds exactly these bytes, so that it keeps its mtime. `false` replaces the
   * file always, which gives it a new mtime. Default: `true`.
   */
  onlyIfChanged?: boolean | undefined;

  /**
   * Put the bytes in order on the disk before the rename. `false` is several times faster on a small file, and a power
   * cut or a system crash may then leave it empty or cut, never a process that stops: for a cache. Default: `true`.
   */
  flush?: boolean | undefined;

  /**
   * Make the parent folders that are missing. `false` throws `ENOENT` instead, for a folder another process may have
   * removed: it does not come back holding this file alone. Default: `true`.
   */
  makeFolders?: boolean | undefined;
}

/** Options of {@link FileValueCache}. */
export interface FileValueCacheOptions {
  /**
   * Most files whose value is held; past it the one asked longest ago is dropped. Give more than one pass asks for:
   * a pass over more files than this finds none of them kept the next time. With `disk`, give twice what one run asks
   * for: at just the count, one new file can make the whole pass compute again. Default: 10,000.
   */
  readonly maxFiles?: number | undefined;

  /**
   * Where the values are kept between runs. The file is read once, by the constructor, and written by
   * {@link FileValueCache.saveSync} alone. One that is missing, cut, not JSON, of another format or version, or with a
   * malformed row is read as empty. A letter altered inside a value is not noticed.
   * Default: they are held in memory alone.
   */
  readonly disk?:
    | {
        /** The file, this cache's alone. A relative path is resolved once, by the constructor. */
        readonly file: string;
        /**
         * What the values depend on beside their files, such as a hash of the code that computes them: those saved
         * under another version are dropped. They must be what JSON gives back unchanged; `undefined` is not saved.
         */
        readonly version: string;
        /** As {@link WriteFileAtomicOptions.makeFolders}, when the file is saved. Default: `true`. */
        readonly makeFolders?: boolean | undefined;
      }
    | undefined;
}
