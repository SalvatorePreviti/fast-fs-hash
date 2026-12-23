/**
 * Native binding loader — loads the C++ addon at module init time.
 *
 * @module
 * @internal
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { DIST_DIR } from "../dist-dir";
import { CACHE_ABI_VERSION, HEADER_SIZE, STATE_HEADER_SIZE } from "../file-hash-cache/file-hash-cache-format";
import type { WatchBackendName } from "../watch/watcher-types";
import type {
  CloneTreeResult,
  DirStatsCounts,
  NearestFile,
  NearestProjectFiles,
  ProjectRoot,
  PruneResult,
} from "./public-types";

/** What the native watcher ignores: absolute paths with all under them, then four levels of gitignore lines, the
 *  highest with a match deciding: `final`, `rules` (each a .gitignore at every root), git's files, `defaults`. */
export interface WatchNativeIgnore {
  paths: readonly string[];
  /** Ignore on any root's match; nothing re-includes them. */
  final: readonly string[];
  /** Folders below a path's innermost root kept, final as `final`; -1: no limit. */
  depth: number;
  /** The innermost root's last match first. */
  rules: readonly string[];
  /** Only where no rule above matched, and outside every git work tree when `gitignore` is on. */
  defaults: readonly string[];
  /** Read git's ignore files inside each work tree, between `rules` and `defaults`; null: not read. */
  gitignore: NativeGitEnv | null;
}

/** The files gitConfig lists: every one, the repository's own, or that and config.worktree. */
export type NativeGitConfigFiles = 0 | 1 | 2;

/** The environment git's config is found by, from the `env` option, else the calling thread's `process.env` (a
 *  worker's own: native code reading the process environment would not see it). */
export interface NativeGitEnv {
  home: string;
  xdgConfigHome: string;
  /** GIT_CONFIG_GLOBAL; null when unset. */
  configGlobal: string | null;
  /** GIT_CONFIG_SYSTEM; null when unset (the system config of the git on `path`). */
  configSystem: string | null;
  /** GIT_CONFIG_NOSYSTEM, a git boolean; empty when unset. */
  noSystem: string;
  /** GIT_ATTR_NOSYSTEM, a git boolean; empty when unset. */
  attrNoSystem: string;
  /** GIT_DISCOVERY_ACROSS_FILESYSTEM, a git boolean; empty when unset. */
  acrossFilesystem: string;
  /** PATH: the git whose system files are read; null when unset. */
  path: string | null;
  /** DEVELOPER_DIR: the developer folder Apple's `/usr/bin/git` runs from. */
  developerDir: string;
  /** GIT_CEILING_DIRECTORIES; empty when unset. */
  ceilings: string;
  /** GIT_TEST_ASSUME_DIFFERENT_OWNER, a git boolean: every repository is another user's; empty when unset. */
  otherOwner: string;
  /** SUDO_UID: whose repositories root opens beside its own; empty when unset. */
  sudoUser: string;
  /** GIT_CONFIG_PARAMETERS, then the keys and values GIT_CONFIG_COUNT counts, in turn; `null`: git fails on these;
   *  `undefined`: neither is set. */
  config: readonly string[] | null | undefined;
}

/** The environment a repository is found by too; `undefined`: the variable is not set. */
export interface NativeGitRepositoryEnv extends NativeGitEnv {
  /** GIT_DIR. */
  gitDir: string | undefined;
  /** GIT_WORK_TREE. */
  workTree: string | undefined;
  /** PWD, by which git names the folder it is in where the two are one. */
  pwd: string | undefined;
  /** GIT_INDEX_FILE. */
  indexFile: string | undefined;
  /** TZ. */
  timeZone: string | undefined;
  /** The first of LC_ALL, LC_CTYPE and LANG that is not empty: the locale git reads letters by. */
  characters: string | undefined;
  /** `undefined`: not one of them is set, as nearly always. */
  rare: NativeGitRareEnv | undefined;
}

/** The variables few environments set, apart so that native code looks for one field and not for each. */
export interface NativeGitRareEnv {
  /** GIT_COMMON_DIR. */
  commonDir: string | undefined;
  /** GIT_CONFIG, the file `git config` lists alone. */
  configFile: string | undefined;
  /** GIT_REF_STORAGE_FORMAT, else GIT_REFERENCE_BACKEND, its name before git 2.98: the format of the refs and the
   *  folder they are in. */
  refStorage: string | undefined;
  /** GIT_OBJECT_DIRECTORY. */
  objects: string | undefined;
  /** GIT_ALTERNATE_OBJECT_DIRECTORIES. */
  alternates: string | undefined;
  /** GIT_BASENAME_FACTOR. */
  sameName: string | undefined;
  /** GIT_GRAFT_FILE. */
  graftFile: string | undefined;
  /** GIT_SHALLOW_FILE. */
  shallowFile: string | undefined;
  /** GIT_REPLACE_REF_BASE; `null`: git replaces no object. */
  replaceBase: string | null | undefined;
  /** GIT_ATTR_SOURCE: the tree the folders' attributes are read from. */
  attrSource: string | undefined;
  /** GIT_LITERAL_PATHSPECS, GIT_GLOB_PATHSPECS, GIT_NOGLOB_PATHSPECS and GIT_ICASE_PATHSPECS, empty for one not set;
   *  `undefined`: none is. */
  pathspecs: readonly string[] | undefined;
  /** GIT_TEST_DATE_NOW. */
  dateNow: string | undefined;
}

/** Opaque: the native repository `gitRepositoryCreate` makes, which each git call takes first. */
export type NativeGitRepository = object;

/** Opaque: the native ignore set built by `ignoreCreate`, shared by the watcher or snapshot it is passed to. */
export type WatchNativeIgnoreHandle = object;

/** Native watcher config passed to `watchStart`. All paths absolute, forward-slash. */
export interface WatchNativeConfig {
  /** The trees, watched by the ignore rules. */
  roots: readonly string[];
  /** The files watched whatever the rules say; null: none. */
  files: readonly string[] | null;
  ignore: WatchNativeIgnoreHandle;
  followSymlinks: boolean;
  directories: boolean;
  pollIntervalMs: number;
  debounceMs: number;
  maxDebounceMs: number;
  leading: boolean;
  alwaysStat: boolean;
  ref: boolean;
  /** A name from {@link BindingExportNative.watchBackends}. */
  backend: WatchBackendName;
  waitForGit: boolean;
  gitState: boolean;
  gitTracked: boolean;
  /** The environment waitForGit, gitState and gitTracked find the work trees in; null when none of them is set. */
  git: NativeGitEnv | null;
  /** Report at start the files modified at or after it (ms since 1970); undefined or not finite: none. */
  since: number | undefined;
  /** A snapshot to restore at start: an absolute path, or its bytes. */
  snapshot: string | Uint8Array | undefined;
  /** The options shaping the baseline's entries, written in each snapshot; a restored one must hold the same. */
  snapshotKey: string;
}

/** One gitTracked call's arguments after the repository, positional: `indexFile` absolute and `/`-separated, `folders`
 *  names from the top. */
export type NativeGitTrackedArgs = [
  /** `undefined` = the one git reads. */
  indexFile: string | undefined,
  /** `undefined` = every folder. */
  folders: readonly string[] | undefined,
  stage: boolean,
  unchecked: boolean,
  /** `undefined` = none: `folders` alone. */
  pathspecs: readonly string[] | undefined,
];

/** One gitSearch call's, as gitTracked's. */
export type NativeGitSearchArgs = [
  /** Any of them; at least one. */
  texts: readonly string[],
  index: boolean,
  untracked: boolean,
  words: boolean,
  ignoreCase: boolean,
  binary: boolean,
  /** `undefined` = every folder. */
  folders: readonly string[] | undefined,
  /** `undefined` = none: `folders` alone. */
  pathspecs: readonly string[] | undefined,
  /** Its byte set to other than 0 stops the call; `undefined`: nothing does. */
  stop: Uint8Array | undefined,
  /** The lines in place of the names; `binary` is then false. */
  lines: boolean,
  /** Each of them in a file, in place of any. */
  allTexts: boolean,
  /** `undefined` = none: the index and the work tree. */
  revision: string | undefined,
];

/** One gitUntracked call's, as gitTracked's. */
export type NativeGitUntrackedArgs = [
  /** `undefined` = the one git reads. */
  indexFile: string | undefined,
  excludeStandard: boolean,
  ignored: boolean,
  directory: boolean,
  /** `undefined` = every folder. */
  folders: readonly string[] | undefined,
  /** `undefined` = none: `folders` alone. */
  pathspecs: readonly string[] | undefined,
];

/** One gitChanges call's, as gitTracked's. */
export type NativeGitChangesArgs = [
  /** Index of GIT_UNTRACKED_MODES. */
  untracked: number,
  /** `undefined` = every folder. */
  folders: readonly string[] | undefined,
  renames: boolean,
  /** As git takes them; `undefined`, or none: every path. Not beside `folders`. */
  pathspecs: readonly string[] | undefined,
  ignored: boolean,
  /** git's word for it; `undefined`: as configured. */
  ignoreSubmodules: string | undefined,
];

/** What gitDiffRecords gives: the files and their hunks as numbers, the files' names, the hunks' headings, and the
 *  patch, null where it is not asked for or has a heading not known, where moved lines are asked for theirs, and where
 *  untracked files are asked for apart the repositories among them (git-diff-core.h's GitDiffAnswer). */
export type NativeGitDiffRecords = readonly [
  numbers: Uint32Array,
  names: Buffer,
  headings: Buffer,
  text: Buffer | null,
  moved: Uint32Array | null,
  nested: Buffer | null,
];

/** One gitDiff or gitDiffRecords call's. */
export type NativeGitDiffArgs = [
  /** `undefined` = HEAD, or by `side` the index. */
  from: string | undefined,
  /** 0 = the work tree, 1 = the index, 2 = `to`; 3 = the index against the work tree. */
  side: number,
  to: string | undefined,
  mergeBase: boolean,
  /** Names: of the new files, those these hold. */
  untracked: boolean | readonly string[],
  /** An index into GIT_DIFF_FORMATS; gitDiffRecords' own: 7, the records, 8, with the text. */
  format: number,
  /** Status letters and `*`, empty for every status. */
  filter: string,
  renames: boolean,
  /** `undefined` = every folder. */
  folders: readonly string[] | undefined,
  /** As {@link NativeGitChangesArgs}'. */
  pathspecs: readonly string[] | undefined,
  /** 0 to 2^31 - 1. */
  context: number,
  /** Of gitDiffRecords alone. */
  moved: boolean,
  /** Of gitDiff alone. */
  binary: boolean,
  srcPrefix: string,
  dstPrefix: string,
  /** Of gitDiffRecords alone. */
  untrackedApart: boolean,
  /** git's word for it; `undefined`: untracked. */
  ignoreSubmodules: string | undefined,
  /** git's word for it; `undefined`: as configured. */
  algorithm: string | undefined,
];

/** One gitShortIds call's. */
export type NativeGitShortIdArgs = [
  /** One alone: `null` for the call where it has no answer. */
  revisions: readonly string[] | string,
  /** 0 = `core.abbrev`'s. */
  length: number,
];

/** What gitInfo gives: folders absolute and `/`-separated, `top` null without a work tree. */
export interface NativeGitInfo {
  top: string | null;
  gitDir: string;
  commonDir: string;
  bare: boolean;
  sha256: boolean;
}

/** What a call about revisions starts with. */
export type NativeGitHistoryArgs = [repository: NativeGitRepository];

type NativeGitHistoryPair = [...NativeGitHistoryArgs, left: string, right: string];
export type NativeGitMergeTree = [
  ...NativeGitHistoryPair,
  base: string | undefined,
  favorTheirs: boolean,
  write: boolean,
];
export type NativeGitRevisions = [...NativeGitHistoryArgs, revisions: readonly string[]];
/** `types`: git's numbers of them, 1 a commit, 2 a tree, 3 a blob, 4 a tag; `bodies`: a body for each. */
export type NativeGitWriteObjects = [...NativeGitHistoryArgs, types: number[], bodies: Uint8Array[], fresh: boolean];
/** One of the two; `tree`: the id of one; `listed`: of each entry its mode, a space, its id, a tab, its path, a NUL. */
export type NativeGitWriteIndex = [...NativeGitHistoryArgs, tree: string | null, listed: string | null];
/** `code`: of the system's error, empty for what was refused before a write. */
export type NativeGitWriteFailure = [code: string, message: string];
export type NativeGitTree = [
  ...NativeGitHistoryArgs,
  revision: string,
  recursive: boolean,
  folders: readonly string[] | undefined,
  trees: boolean,
];
export type NativeGitLog = [
  ...NativeGitHistoryArgs,
  from: readonly string[],
  not: readonly string[],
  firstParent: boolean,
  limit: number | undefined,
  message: string | undefined,
  maxParents: number | undefined,
  /** Seconds since 1970. */
  before: number | undefined,
  since: number | undefined,
  ancestryPath: boolean,
  /** The boundary commits too, a `-` before the id of each. */
  boundary: boolean,
  /** 0, the ids alone, a line each; 1, each commit's changed names too, as logRecordsOf reads them; 2, with renames. */
  names: number,
  /** The fields beside those, the sum of 1, the parents; 2, the tree; 4, the time: 0, a Buffer answers. */
  fields: number,
];
/** `inside`: how many commits come before the boundary's. Of each commit, `numbers`: how many parents, its time in
 *  seconds; `ids`, a line each: its own, its tree's, its parents'; `files`: what `names` alone gives. */
export type NativeGitLogColumns = readonly [inside: number, numbers: Float64Array, ids: Buffer, files: Buffer | null];

/** Columnar batch delivered by the watcher (paths are forward-slash absolute).
 *  `types`/`dirs` are parallel to `paths`; `WatchEvent` objects are built lazily
 *  JS-side. `types` holds `WatchEventType` codes (1=create, 2=update, 3=delete, 4=git). */
export interface WatchNativeBatch {
  paths: string[];
  types: Uint8Array;
  dirs: Uint8Array;
  /** With `alwaysStat` only: a file create's or update's size and mtimeMs, NaN for the other events. */
  sizes?: Float64Array | undefined;
  mtimes?: Float64Array | undefined;
}

/**
 * One prune or remove call's arguments, positional in the native `PruneOptions`' field order. Every one is always
 * passed; cutoffs are absolute unix ms, so native code stays clock-free.
 */
export type NativePruneArgs = [
  dir: string | readonly string[],
  globs: readonly string[] | undefined,
  exts: readonly string[] | undefined,
  excludeGlobs: readonly string[] | undefined,
  groupSuffixes: readonly string[] | undefined,
  /** Keep at most this many newest units; `undefined` = no count budget. */
  maxCount: number | undefined,
  /** Evict units whose newest mtime is below this; `undefined` = no age limit. */
  olderThanMs: number | undefined,
  /** Protect units whose newest mtime is at or after this (the `minAgeMs` floor); 0 = off. */
  newerThanMs: number,
  keep: readonly string[] | undefined,
  /** Process-global claim for the sweep; "" = no lease. */
  leaseKey: string,
  leaseTtlNs: number,
  /** Skip when the interval marker is at or after this; 0 = no interval gate. */
  stampCutoffMs: number,
  /** Interval marker basename; "" = the default name. */
  stampName: string,
  maxTotalBytes: number | undefined,
  minFreeBytes: number | undefined,
  maxDeletes: number | undefined,
  minEntries: number | undefined,
  dryRun: boolean,
  skipHidden: boolean,
  /** No retention: every candidate is evicted (removeFiles). */
  removeAll: boolean,
  dirUnits: boolean,
  keepNewest: boolean,
  listDeleted: boolean,
  /** Absolute folder the evicted are moved into; `undefined` = they are deleted. */
  moveTo: string | undefined,
  listFailures: boolean,
];

/** Shape of the native binding export. */
export interface BindingExportNative {
  digestBufferTo(this: void, input: Uint8Array, out: Uint8Array, outOffset?: number): Uint8Array;
  digestBufferRangeTo(
    this: void,
    input: Uint8Array,
    offset: number,
    length: number,
    out: Uint8Array,
    outOffset?: number,
  ): Uint8Array;
  digestStringTo(this: void, input: string, out: Uint8Array, outOffset?: number): Uint8Array;
  digestFileTo<TOut extends Uint8Array = Buffer>(
    this: void,
    path: string,
    out: TOut,
    outOffset?: number,
    throwOnError?: boolean,
  ): Promise<TOut>;
  encodedPathsDigestFilesParallelTo(
    this: void,
    pathsBuf: Uint8Array,
    concurrency: number,
    output: Uint8Array,
    outputOffset?: number,
    throwOnError?: boolean,
  ): Promise<Uint8Array>;
  encodedPathsDigestFilesSequentialTo(
    this: void,
    pathsBuf: Uint8Array,
    output: Uint8Array,
    outputOffset?: number,
    throwOnError?: boolean,
  ): Promise<Uint8Array>;
  streamAllocState(this: void, seedLow: number, seedHigh: number): object;
  streamReset(this: void, state: object, seedLow: number, seedHigh: number): void;
  streamAddBuffer(this: void, state: object, input: Uint8Array, offset?: number, length?: number): void;
  streamAddString(this: void, state: object, str: string): void;
  streamDigestTo(this: void, state: object, out: Uint8Array, offset?: number): Uint8Array;
  streamAddFile(this: void, state: object, path: string, throwOnError?: boolean): Promise<void>;
  streamAddFilesParallel(
    this: void,
    state: object,
    pathsBuf: Uint8Array,
    concurrency: number,
    throwOnError?: boolean,
  ): Promise<void>;
  streamAddFilesSequential(this: void, state: object, pathsBuf: Uint8Array, throwOnError?: boolean): Promise<void>;
  streamIsBusy(this: void, state: object): boolean;
  streamClone(this: void, dst: object, src: object): void;
  cacheOpen(
    this: void,
    stateBuf: Uint8Array,
    cachePath: Uint8Array,
    encodedPaths: Uint8Array,
    rootPath: Uint8Array,
    dirtyPaths?: Uint8Array | null,
    dirtyCount?: number,
  ): Promise<Buffer>;
  cacheOpenLockOnly(this: void, stateBuf: Uint8Array, cachePath: Uint8Array): Promise<void>;
  cacheWrite(
    this: void,
    stateBuf: Uint8Array,
    dataBuf: Uint8Array,
    encodedPaths: Uint8Array | null,
    rootPath: Uint8Array,
    compressedPayloads: readonly Uint8Array[] | null | undefined,
    uncompressedPayloads: readonly Uint8Array[] | null | undefined,
    openedAtMs: number,
  ): Promise<number>;
  cacheWriteNew(
    this: void,
    stateBuf: Uint8Array,
    cachePath: Uint8Array,
    encodedPaths: Uint8Array,
    rootPath: Uint8Array,
    compressedPayloads: readonly Uint8Array[] | null | undefined,
    uncompressedPayloads: readonly Uint8Array[] | null | undefined,
    useHeldFd?: boolean,
  ): Promise<number>;
  cacheClose(this: void, stateBuf: Uint8Array): boolean;
  cacheIsLocked(this: void, cachePath: string): boolean;
  cacheWaitUnlocked(this: void, stateBuf: Uint8Array, cachePath: Uint8Array, lockTimeoutMs?: number): Promise<boolean>;
  cacheFireCancel(this: void, stateBuf: Uint8Array): void;
  cacheStatHash(this: void, cachePath: Uint8Array, stat0: number, stat1: number): boolean;
  filesEqual(this: void, pathA: string, pathB: string): Promise<boolean>;
  filesEqualSync(this: void, pathA: string, pathB: string): boolean;
  writeFileAtomic(
    this: void,
    path: string,
    data: string | ArrayBufferView | ArrayBuffer,
    mode?: number,
    newMode?: number,
    onlyIfChanged?: boolean,
    flush?: boolean,
    makeFolders?: boolean,
  ): Promise<boolean>;
  writeFileAtomicSync(
    this: void,
    path: string,
    data: string | ArrayBufferView | ArrayBuffer,
    mode?: number,
    newMode?: number,
    onlyIfChanged?: boolean,
    flush?: boolean,
    makeFolders?: boolean,
  ): boolean;
  /** POSIX only. `out` needs `pathCount + 2` slots: [0] kept, [1] rejected, [2…] rejected input indices. */
  normalizeEncodePaths(this: void, rootPath: Uint8Array, rawPaths: Uint8Array, out: Int32Array): Buffer;
  findProjectRoot(this: void, startPath: string, homePath?: string, stopPath?: string): Promise<ProjectRoot>;
  findProjectRootSync(this: void, startPath: string, homePath?: string, stopPath?: string): ProjectRoot;
  findNearestProjectFiles(
    this: void,
    startPath: string,
    homePath?: string,
    stopPath?: string,
  ): Promise<NearestProjectFiles>;
  findNearestProjectFilesSync(this: void, startPath: string, homePath?: string, stopPath?: string): NearestProjectFiles;
  findNearestFile(
    this: void,
    startPath: string,
    names: readonly string[],
    homePath: string,
    stopPath: string,
    read: boolean,
  ): Promise<NearestFile>;
  findNearestFileSync(
    this: void,
    startPath: string,
    names: readonly string[],
    homePath: string,
    stopPath: string,
    read: boolean,
  ): NearestFile;
  countFiles(
    this: void,
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
  ): Promise<number>;
  countFilesSync(
    this: void,
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
  ): number;
  dirStats(
    this: void,
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
    bytes: boolean,
    diskBytes: boolean,
    newestMtime: boolean,
  ): Promise<DirStatsCounts>;
  dirStatsSync(
    this: void,
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
    bytes: boolean,
    diskBytes: boolean,
    newestMtime: boolean,
  ): DirStatsCounts;
  /** Absolute paths; `copyOnWrite` undefined: where the file system can. */
  cloneTree(
    this: void,
    from: string,
    to: string,
    exclude: readonly string[] | undefined,
    copyOnWrite: boolean | undefined,
    live: boolean | undefined,
  ): Promise<CloneTreeResult>;
  cloneTreeSync(
    this: void,
    from: string,
    to: string,
    exclude: readonly string[] | undefined,
    copyOnWrite: boolean | undefined,
    live: boolean | undefined,
  ): CloneTreeResult;
  pruneFiles(this: void, ...args: NativePruneArgs): Promise<PruneResult>;
  pruneFilesSync(this: void, ...args: NativePruneArgs): PruneResult;
  watchStart(
    this: void,
    config: WatchNativeConfig,
    onChange: (batch: WatchNativeBatch) => void,
    onError?: (error: Error) => void,
  ): number;
  /** The backends this build runs on this OS, the platform's default first. */
  watchBackends(this: void): WatchBackendName[];
  watchClose(this: void, handle: number): Promise<void>;
  watchSetTargets(this: void, handle: number, roots: readonly string[], files: readonly string[] | null): void;
  watchSetRef(this: void, handle: number, keepAlive: boolean): void;
  /** Hold delivery: `paused` lets only a flush() deliver; `busy` (an async listener settling) holds all. */
  watchSetHold(this: void, handle: number, paused: boolean, busy: boolean): void;
  /** Whether the watcher watches `path` (absolute, '/') as a listed file; false for a closed handle. */
  watchIsListed(this: void, handle: number, path: string): boolean;
  /** The backend running now, or undefined for a closed handle. */
  watchBackend(this: void, handle: number): WatchBackendName | undefined;
  watchFlush(this: void, handle: number): Promise<void>;
  /** The baseline as a snapshot once every change before the call is delivered; rejects once closed. */
  watchSnapshot(this: void, handle: number, list: false): Promise<Buffer>;
  /** The baseline's paths (folders with `directories`), as the snapshot would hold them. */
  watchSnapshot(this: void, handle: number, list: true): Promise<string[]>;
  /** The paths the core holds undelivered now (internal: tests' "reached and held"); none for an unknown handle. */
  watchPending(this: void, handle: number, inboxed: boolean): string[];
  /** Whether the start task has ended, its end not yet taken in by the loop thread (internal: tests); false for an
   *  unknown handle. */
  watchStartTaskDone(this: void, handle: number): boolean;
  /** Tests alone, null but on macOS: the events flagged as lost to every watcher of the process so far, its rescans of
   *  every root (a drop's, a stall's, an unanswered barrier's) and the longest, the events copied while a watcher was
   *  busy, those of them classified since, and how often they were more than it holds. */
  watchDropsForTests(
    this: void,
  ): Record<"user" | "kernel" | "mustScan" | "rescans" | "longestNs" | "copied" | "taken" | "capped", number> | null;
  watchWriteSnapshot(
    this: void,
    root: string,
    snapshotPath: string,
    ignore: WatchNativeIgnoreHandle,
    followSymlinks: boolean,
  ): Promise<string>;
  watchEventsSince(
    this: void,
    root: string,
    snapshotPath: string,
    ignore: WatchNativeIgnoreHandle,
    followSymlinks: boolean,
    alwaysStat: boolean,
  ): Promise<WatchNativeBatch>;
  ignoreCreate(this: void, spec: WatchNativeIgnore): WatchNativeIgnoreHandle;
  /** Whether the rules ignore `path` (absolute, forward-slash) under `roots`; `isDir` undefined: stat'ed when a
   *  folder-only line decides, following a link when `follow`. */
  ignoreTest(
    this: void,
    handle: WatchNativeIgnoreHandle,
    path: string,
    roots: readonly string[],
    isDir: boolean | undefined,
    follow: boolean,
  ): boolean;
  /** The lines two texts differ in as git diff tells them, null for one past git's size; `hunks`: four numbers each,
   *  those of -U0 or, with `context`, one for each change that -U1 and up shows; `algorithm`: 0 or left out for
   *  myers, 1 minimal, 2 patience, 3 histogram; `indents`: false under diff.indentHeuristic=false; `groupMoves`: how
   *  many times a group of changed lines was moved. */
  gitLines(
    this: void,
    from: Uint8Array,
    to: Uint8Array,
    hunks: boolean,
    context?: boolean,
    algorithm?: number,
    indents?: boolean,
  ): { binary: boolean; removed: number; added: number; groupMoves: number; hunks: Uint32Array } | null;
  /** Tests alone: the text a merge of `ours` and `theirs`, both made from `base`, gives, as git-merge-text-core.h
   *  makes it, and how many conflicts it marks; `size`: a marker's characters. */
  gitMergeText(
    this: void,
    base: Uint8Array,
    ours: Uint8Array,
    theirs: Uint8Array,
    ourLabel: string,
    theirLabel: string,
    size: number,
    favorTheirs: boolean,
  ): { text: Buffer; conflicts: number } | null;
  /** Tests alone, in a process of their own: sets each git size limit given (git-limits.h's GitLimit order: copy,
   *  filter kept, read, text string, diff held, lines, start, thread object, diff room) to a positive
   *  integer; the limits in force, in that order. */
  gitLimitsForTests(this: void, limits?: readonly (number | undefined)[]): number[];
  /** Tests alone: the files synced as they were written so far, handed to the disk and waited for in full. */
  gitSyncsForTests(this: void): [handed: number, full: number];
  /** Tests alone: the small files (config, ignore rules, .git, HEAD, commondir) read whole for git's answers so far. */
  gitReadsForTests(this: void): number;
  /** Tests alone: the bytes V8 was told of beside its heap, what a GitRepository keeps among them. */
  externalMemoryForTests(this: void): number;
  /** `root` absolute and `/`-separated; reads no file. The paths the calls take are too. `programs`: whether the
   *  config's filters may be started, once `gitRepositoryPrograms` gave them their environment. `tells`: whether a call
   *  gives, in place of a null, a symbol whose description is the reason. */
  gitRepositoryCreate(
    this: void,
    root: string,
    env: NativeGitRepositoryEnv,
    revalidate: boolean,
    programs: boolean,
    tells?: boolean,
  ): NativeGitRepository;
  /** Gives the repository the environment of a filter's program, unless given already: what `read` gives, `true` for
   *  this process's, or the `NAME=value` of each variable. */
  gitRepositoryPrograms(this: void, repository: NativeGitRepository, read: () => true | readonly string[]): void;
  /** Lets the handle's reference go, every call after on it refused: "GitRepository is disposed"; the memory the
   *  repository reported comes back with its last reference, a call under way's at its end. Whether it held one: false
   *  once disposed. */
  gitRepositoryDispose(this: void, repository: NativeGitRepository, forget?: boolean): boolean;
  /** Gives the class every git call fails with where it met a damaged repository: made (path, object | null). */
  gitRepositoryDamagedError(this: void, type: new (path: string, object: string | null) => Error): void;
  /** null where git fails or only git can tell, as every call's answer. */
  gitInfo(this: void, repository: NativeGitRepository): Promise<NativeGitInfo | null>;
  gitInfoSync(this: void, repository: NativeGitRepository): NativeGitInfo | null;
  /** Per path a character, its code the status' (an index into GIT_STATUS_NAMES). Status, blobIds, changes and
   *  diff answer, where a filter's program needed an environment not given yet, a handle of their own on the
   *  repository, to give it to (gitRepositoryPrograms), ask again on, then let go. */
  gitStatus(
    this: void,
    repository: NativeGitRepository,
    paths: readonly string[],
    ignored: boolean,
  ): Promise<string | NativeGitRepository>;
  gitStatusSync(
    this: void,
    repository: NativeGitRepository,
    paths: readonly string[],
    ignored: boolean,
  ): string | NativeGitRepository;
  /** Per path a character, its code 1 when the ignore rules leave it out, 0 when not, 2 where only git can tell. */
  gitIgnored(this: void, repository: NativeGitRepository, paths: readonly string[]): Promise<string>;
  gitIgnoredSync(this: void, repository: NativeGitRepository, paths: readonly string[]): string;
  /** Per path a line, its blob's id, or nothing where git has none or only it can tell. */
  gitBlobIds(
    this: void,
    repository: NativeGitRepository,
    paths: readonly string[],
  ): Promise<Buffer | NativeGitRepository>;
  gitBlobIdsSync(this: void, repository: NativeGitRepository, paths: readonly string[]): Buffer | NativeGitRepository;
  /** The attribute `name`'s state for each path, null where only git can tell. */
  gitAttribute(
    this: void,
    repository: NativeGitRepository,
    paths: readonly string[],
    name: string,
  ): Promise<(string | null)[]>;
  gitAttributeSync(
    this: void,
    repository: NativeGitRepository,
    paths: readonly string[],
    name: string,
  ): (string | null)[];
  /** Names from the top, each ended by NUL. */
  gitTracked(this: void, repository: NativeGitRepository, ...args: NativeGitTrackedArgs): Promise<Buffer | null>;
  gitTrackedSync(this: void, repository: NativeGitRepository, ...args: NativeGitTrackedArgs): Buffer | null;
  /** As gitTracked; with `lines`, what git grep -n -z -I prints. */
  gitSearch(this: void, repository: NativeGitRepository, ...args: NativeGitSearchArgs): Promise<Buffer | null>;
  gitSearchSync(this: void, repository: NativeGitRepository, ...args: NativeGitSearchArgs): Buffer | null;
  /** As gitTracked. */
  gitUntracked(this: void, repository: NativeGitRepository, ...args: NativeGitUntrackedArgs): Promise<Buffer | null>;
  gitUntrackedSync(this: void, repository: NativeGitRepository, ...args: NativeGitUntrackedArgs): Buffer | null;
  /** What git status --porcelain -z prints. */
  gitChanges(
    this: void,
    repository: NativeGitRepository,
    ...args: NativeGitChangesArgs
  ): Promise<Buffer | null | NativeGitRepository>;
  gitChangesSync(
    this: void,
    repository: NativeGitRepository,
    ...args: NativeGitChangesArgs
  ): Buffer | null | NativeGitRepository;
  /** What git diff -z prints. */
  gitDiff(
    this: void,
    repository: NativeGitRepository,
    ...args: NativeGitDiffArgs
  ): Promise<Buffer | null | NativeGitRepository>;
  gitDiffSync(
    this: void,
    repository: NativeGitRepository,
    ...args: NativeGitDiffArgs
  ): Buffer | null | NativeGitRepository;
  gitDiffRecords(
    this: void,
    repository: NativeGitRepository,
    ...args: NativeGitDiffArgs
  ): Promise<NativeGitDiffRecords | null | NativeGitRepository>;
  gitDiffRecordsSync(
    this: void,
    repository: NativeGitRepository,
    ...args: NativeGitDiffArgs
  ): NativeGitDiffRecords | null | NativeGitRepository;
  /** A line each, as gitResolve's, of the id's first digits. */
  gitShortIds(this: void, repository: NativeGitRepository, ...args: NativeGitShortIdArgs): Promise<Buffer | null>;
  gitShortIdsSync(this: void, repository: NativeGitRepository, ...args: NativeGitShortIdArgs): Buffer | null;
  /** Every entry of the files `of` names, in git's order. */
  gitConfig(
    this: void,
    repository: NativeGitRepository,
    of: NativeGitConfigFiles,
  ): Promise<[key: string, value: string | null][] | null>;
  gitConfigSync(
    this: void,
    repository: NativeGitRepository,
    of: NativeGitConfigFiles,
  ): [key: string, value: string | null][] | null;
  /** A line per name: empty, or the ref as gitRefList's, its object id empty where its symbolic refs end nowhere. */
  gitRefs(this: void, repository: NativeGitRepository, names: readonly string[]): Promise<string | Buffer | null>;
  gitRefsSync(this: void, repository: NativeGitRepository, names: readonly string[]): string | Buffer | null;
  /** A line per ref: its object id, its name and, of a symbolic one, the ref it ends at, parted by a space. */
  gitRefList(this: void, repository: NativeGitRepository, prefix: string): Promise<string | Buffer | null>;
  gitRefListSync(this: void, repository: NativeGitRepository, prefix: string): string | Buffer | null;
  /** Per work tree its path, head, branch, marks (b: bare, d: detached, p: prunable, l: locked) and lock reason, each
   *  ended by NUL. */
  gitWorktrees(this: void, repository: NativeGitRepository): Promise<string | Buffer | null>;
  gitWorktreesSync(this: void, repository: NativeGitRepository): string | Buffer | null;
  /** A line per revision: its id, empty for none, `?` where only git can tell. */
  gitResolve(this: void, ...args: NativeGitRevisions): Promise<Buffer | null>;
  gitResolveSync(this: void, ...args: NativeGitRevisions): Buffer | null;
  /** As gitResolve, an id followed by the object's type and size, then on the next line its bytes. Where a Buffer ends
   *  the lines go on in the next one; but an object whose size has a `+` after it is a whole one, the next by then. */
  gitRead(this: void, ...args: NativeGitRevisions): Promise<Buffer[] | null>;
  gitReadSync(this: void, ...args: NativeGitRevisions): Buffer[] | null;
  /** The ids one after the other, or why they were not all written. */
  gitWriteObjects(this: void, ...args: NativeGitWriteObjects): Promise<string | NativeGitWriteFailure | null>;
  gitWriteObjectsSync(this: void, ...args: NativeGitWriteObjects): string | NativeGitWriteFailure | null;
  /** The id of the tree, then each path in conflict after a NUL. */
  gitMergeTree(this: void, ...args: NativeGitMergeTree): Promise<string | NativeGitWriteFailure | null>;
  gitMergeTreeSync(this: void, ...args: NativeGitMergeTree): string | NativeGitWriteFailure | null;
  /** An empty string, or why it was not written. */
  gitWriteIndex(this: void, ...args: NativeGitWriteIndex): Promise<string | NativeGitWriteFailure | null>;
  gitWriteIndexSync(this: void, ...args: NativeGitWriteIndex): string | NativeGitWriteFailure | null;
  /** As gitWriteIndex; `tree`: the id of one. */
  gitReset(
    this: void,
    ...args: [...NativeGitHistoryArgs, tree: string]
  ): Promise<string | NativeGitWriteFailure | NativeGitRepository | null>;
  gitResetSync(
    this: void,
    ...args: [...NativeGitHistoryArgs, tree: string]
  ): string | NativeGitWriteFailure | NativeGitRepository | null;
  gitTree(this: void, ...args: NativeGitTree): Promise<Buffer | null>;
  gitTreeSync(this: void, ...args: NativeGitTree): Buffer | null;
  /** An id a line. */
  gitMergeBases(this: void, ...args: NativeGitHistoryPair): Promise<Buffer | null>;
  gitMergeBasesSync(this: void, ...args: NativeGitHistoryPair): Buffer | null;
  /** `1` or `0`. */
  gitIsAncestor(this: void, ...args: NativeGitHistoryPair): Promise<Buffer | null>;
  gitIsAncestorSync(this: void, ...args: NativeGitHistoryPair): Buffer | null;
  /** Two numbers parted by a space. */
  gitAheadBehind(this: void, ...args: NativeGitHistoryPair): Promise<Buffer | null>;
  gitAheadBehindSync(this: void, ...args: NativeGitHistoryPair): Buffer | null;
  /** An id a line. */
  gitLog(this: void, ...args: NativeGitLog): Promise<Buffer | NativeGitLogColumns | null>;
  gitLogSync(this: void, ...args: NativeGitLog): Buffer | NativeGitLogColumns | null;
  /** The lines of gitRefList. */
  gitMergedInto(
    this: void,
    ...args: [...NativeGitHistoryArgs, prefix: string, revision: string]
  ): Promise<Buffer | null>;
  gitMergedIntoSync(this: void, ...args: [...NativeGitHistoryArgs, prefix: string, revision: string]): Buffer | null;
  /** As gitMergedInto. */
  gitRefsContaining(
    this: void,
    ...args: [...NativeGitHistoryArgs, prefix: string, revision: string]
  ): Promise<Buffer | null>;
  gitRefsContainingSync(
    this: void,
    ...args: [...NativeGitHistoryArgs, prefix: string, revision: string]
  ): Buffer | null;
  /** Opaque handle (an External wrapping the decoded map); `null` = unreadable file. */
  leaseClaim(this: void, key: string, ttlMs: number): number;
  leaseRelease(this: void, key: string, token: number): void;
  leaseSize(this: void): number;
  leaseClear(this: void): void;
  /** The number of a lock file's path in the calls below; nothing is opened. */
  fileLockPath(this: void, path: string): number;
  /** A token over 0; 0 when another has the lock; a libuv error under 0. */
  fileLockTake(this: void, path: number, key: string, shared: boolean): number;
  /** A number for one fileLockWait, no other's in this process. */
  fileLockWaitId(this: void): number;
  /**
   * As fileLockTake, once the lock is had or cannot be, and after one that answered 0; `id`: for fileLockCancel.
   * `mark`: a slot held, shared, while it waits, in whichever file that is.
   */
  fileLockWait(this: void, path: number, key: string, shared: boolean, id: number, mark: number): Promise<number>;
  /** The wait resolves to 0, unless it was settled before. */
  fileLockCancel(this: void, key: string, id: number): void;
  /**
   * As fileLockWait, blocking `ms` at most (under 0: no limit). `nothing`, called now and then, does nothing: a call
   * that fails tells that this code was cut (a worker ended, a vm's timeout), and then nothing is held.
   * `-EDEADLK` at once for a lock this thread has itself.
   */
  fileLockBlock(
    this: void,
    path: number,
    key: string,
    shared: boolean,
    ms: number,
    nothing: () => void,
    mark: number,
  ): number;
  /** Two keys of one slot are one lock. */
  fileLockSlot(this: void, key: string): number;
  /**
   * The holder's pid, its negative when this thread is the holder; 0 when none is or the system cannot tell. `anew`:
   * the file its path names now is opened first where it is not open yet, never made; without, after a take.
   */
  fileLockHolder(this: void, path: number, key: string, anew: boolean): number;
  fileLockRelease(this: void, token: number): void;
  poolTrim(this: void): void;
  lz4CompressBlock(this: void, input: Uint8Array, offset?: number, length?: number): Buffer;
  lz4CompressBlockTo(
    this: void,
    input: Uint8Array,
    output: Uint8Array,
    outputOffset?: number,
    inputOffset?: number,
    inputLength?: number,
  ): number;
  lz4CompressBlockAsync(this: void, input: Uint8Array, offset?: number, length?: number): Promise<Buffer>;
  lz4DecompressBlock(this: void, input: Uint8Array, uncompressedSize: number, offset?: number, length?: number): Buffer;
  lz4DecompressBlockTo(
    this: void,
    input: Uint8Array,
    uncompressedSize: number,
    output: Uint8Array,
    outputOffset?: number,
    inputOffset?: number,
    inputLength?: number,
  ): number;
  lz4DecompressBlockAsync(
    this: void,
    input: Uint8Array,
    uncompressedSize: number,
    offset?: number,
    length?: number,
  ): Promise<Buffer>;
  lz4CompressBound(this: void, inputSize: number): number;
  lz4ReadAndCompress(this: void, path: string): Promise<{ data: Buffer; uncompressedSize: number }>;
  lz4DecompressAndWrite(
    this: void,
    compressedData: Uint8Array,
    uncompressedSize: number,
    path: string,
  ): Promise<boolean>;
  getCpuFeatures(this: void): { avx2: boolean; avx512: boolean };
  cacheAbiVersion: number;
  /** The native sources' hash it was built from; absent in an addon older than the check. */
  buildId: string | undefined;
  cacheAbiStateHeaderSize: number;
  cacheAbiHeaderSize: number;
}

/** Presence of the musl dynamic loader — one `stat` (~2µs). A wrong guess only
 *  reorders the two candidates below, so unmapped arches are harmless. */
function isMuslHint(arch: string): boolean {
  const ldso = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  return ldso !== null && existsSync(`/lib/ld-musl-${ldso}.so.1`);
}

function loadBinding(): BindingExportNative {
  const { platform, arch } = process;
  const req = require("node:module").createRequire(resolve(DIST_DIR, "_"));
  const errors: string[] = [];

  const tryLoad = (
    id: string,
  ): (BindingExportNative & { getCpuFeatures?: () => { avx2: boolean; avx512: boolean } }) | null => {
    try {
      return req(id);
    } catch (error) {
      errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  // Build the list of candidate paths (baseline suffix "" always included)
  const candidates: string[] = [];

  const pkgBase = `@fast-fs-hash/fast-fs-hash-node-${platform}-${arch}`;
  if (platform === "linux") {
    // Both libcs are tried regardless — a wrong-libc addon fails at dlopen
    // (missing versioned glibc symbols / missing libc.musl-*.so.1), never
    // half-loads. So this is only a hint for which to try first, which is why
    // it may not use `process.report.getReport()`: that is a ~10ms full
    // diagnostic dump, more than the rest of this module's load put together.
    const libcs = isMuslHint(arch) ? ["musl", "gnu"] : ["gnu", "musl"];
    for (const libc of libcs) {
      candidates.push(`${pkgBase}-${libc}/fast_fs_hash.node`);
    }
  } else {
    const pkg = platform === "win32" ? `${pkgBase}-msvc` : pkgBase;
    candidates.push(`${pkg}/fast_fs_hash.node`);
  }
  candidates.push(resolve(DIST_DIR, "..", "build", "Release", "fast_fs_hash.node"));
  candidates.push(resolve(DIST_DIR, "..", "build", "Debug", "fast_fs_hash.node")); // local debug build

  // Step 1: Load baseline (always safe — compiled for generic x64 / arm64)
  let baseline: ReturnType<typeof tryLoad> = null;
  for (const c of candidates) {
    baseline = tryLoad(c);
    if (baseline) {
      break;
    }
  }

  if (!baseline) {
    const details = errors.length > 0 ? errors.join("\n  - ") : "no candidates found";
    throw new Error(
      `fast-fs-hash: native binding unavailable. Ensure the correct platform-specific package is installed.\n  - ${details}`,
    );
  }

  // Step 2: On x64, check CPU features and try loading an optimized variant
  if (arch === "x64") {
    // FAST_FS_HASH_ISA=avx512|avx2|baseline picks a build, never one this CPU cannot run (SIGILL kills the process).
    const isaOverride = process.env.FAST_FS_HASH_ISA?.toLowerCase();
    if (isaOverride === "baseline") {
      return baseline;
    }
    const features = baseline.getCpuFeatures?.();
    const best = features?.avx512 ? "avx512" : features?.avx2 ? "avx2" : undefined;
    const asked = isaOverride === "avx2" || isaOverride === "avx512" ? isaOverride : undefined;
    const runnable = asked === undefined || (asked === "avx2" ? best !== undefined : best === "avx512");
    const target = runnable ? (asked ?? best) : best;
    // The variant asked, else AVX2 when the AVX-512 one is not installed, else the baseline.
    const tries = target === "avx512" ? ["avx512", "avx2"] : target === "avx2" ? ["avx2"] : [];
    let loaded = baseline;
    let loadedName = "baseline";
    search: for (const name of tries) {
      for (const c of candidates) {
        const optimized = tryLoad(c.replace(/\.node$/, `_${name}.node`));
        if (optimized) {
          loaded = optimized;
          loadedName = name;
          break search;
        }
      }
    }
    if (!runnable) {
      process.emitWarning(
        `fast-fs-hash: FAST_FS_HASH_ISA=${asked} names a build this CPU cannot run; using ${loadedName}`,
      );
    }
    return loaded;
  }

  return baseline;
}

/** The native sources' hash the bundler defines (scripts/lib/build-package.js); absent when run from source. */
declare const __FSH_BUILD_ID__: string;

/** Fail loudly if the loaded `.node` was built from other native sources than this JS (its calls could abort the
 *  process), or predates the current JS cache layout (a mismatch silently misreads state-buffer fields). */
function assertNativeAbi(b: BindingExportNative): void {
  const jsBuildId = typeof __FSH_BUILD_ID__ === "string" ? __FSH_BUILD_ID__ : "";
  if (jsBuildId !== "" && b.buildId !== jsBuildId) {
    throw new Error(
      `fast-fs-hash: the native addon was built from other sources than this JavaScript ` +
        `(addon ${b.buildId ?? "without a build id"}, JavaScript ${jsBuildId}). ` +
        `Rebuild both (\`npm run build\`), or reinstall the package.`,
    );
  }
  if (
    b.cacheAbiVersion !== CACHE_ABI_VERSION ||
    b.cacheAbiStateHeaderSize !== STATE_HEADER_SIZE ||
    b.cacheAbiHeaderSize !== HEADER_SIZE
  ) {
    throw new Error(
      `fast-fs-hash: native binding ABI mismatch — the compiled addon is out of sync with the JavaScript. ` +
        `Rebuild the native addon (\`npm run build:native\`). ` +
        `native: v${b.cacheAbiVersion} state=${b.cacheAbiStateHeaderSize} header=${b.cacheAbiHeaderSize}; ` +
        `expected: v${CACHE_ABI_VERSION} state=${STATE_HEADER_SIZE} header=${HEADER_SIZE}.`,
    );
  }
}

export const binding = loadBinding();
assertNativeAbi(binding);
