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

import { binding } from "./core/init-native";

export {
  digestBuffer,
  digestBufferRange,
  digestBufferTo,
  digestBufferRangeTo,
  digestString,
  digestStringTo,
  digestFile,
  digestFileTo,
  digestFilesSequential,
  digestFilesSequentialTo,
  digestFilesParallel,
  digestFilesParallelTo,
  digestFileToHex,
  digestFilesToHexArray,
} from "./hash/digest";
export {
  lz4CompressBound,
  lz4CompressBlock,
  lz4CompressBlockTo,
  lz4CompressBlockAsync,
  lz4DecompressBlock,
  lz4DecompressBlockTo,
  lz4DecompressBlockAsync,
  lz4ReadAndCompress,
  lz4DecompressAndWrite,
} from "./lz4/lz4";
export { filesEqual, filesEqualSync, writeFileAtomic, writeFileAtomicSync } from "./io/files";
export { FileValueCache } from "./io/FileValueCache";
export {
  findProjectRoot,
  findProjectRootSync,
  findNearestProjectFiles,
  findNearestProjectFilesSync,
  findNearestFile,
  findNearestFileSync,
} from "./project/find";
export { countFiles, countFilesSync, dirStats, dirStatsSync } from "./tree/count-files";
export { pruneFiles, pruneFilesSync, removeFiles, removeFilesSync } from "./tree/prune-files";
export { cloneTree, cloneTreeSync } from "./tree/clone-tree";
export { pruneNodeCompileCache, pruneNodeCompileCacheSync } from "./tree/compile-cache";

export { XxHash128Stream } from "./hash/XxHash128Stream";

export type {
  CacheStatus,
  FileHashCacheConfigOptions,
  FileHashCacheEntries,
  FileHashCacheEntry,
  FileHashCacheOptions,
  FileHashCacheSession,
  FileHashCacheWriteOptions,
  WatchCacheOptions,
} from "./file-hash-cache/FileHashCache";
export { FileHashCache } from "./file-hash-cache/FileHashCache";
export type {
  CloneTreeOptions,
  CloneTreeResult,
  CountFilesOptions,
  DirStats,
  DirStatsCounts,
  DirStatsOptions,
  DirStatsSizedOptions,
  FileValueCacheOptions,
  FindNearestFileOptions,
  IXxHash128Functions,
  Lz4ReadAndCompressResult,
  NearestFile,
  NearestProjectFiles,
  ProjectRoot,
  PruneCompileCacheOptions,
  PruneFailure,
  PruneFilesOptions,
  PruneResult,
  RemoveFilesOptions,
  WriteFileAtomicOptions,
} from "./core/public-types";
export type {
  GitAheadBehind,
  GitChangesOptions,
  GitConfigEntry,
  GitConfigOptions,
  GitDiffFile,
  GitDiffAlgorithm,
  GitDiffFormat,
  GitDiffIgnoreSubmodules,
  GitDiffHunk,
  GitDiffOptions,
  GitDiffRecords,
  GitDiffRecordsOptions,
  GitFileStatus,
  GitLineRange,
  GitLineSpan,
  GitLogField,
  GitLogFile,
  GitLogOptions,
  GitLogRecord,
  GitLogRecordOf,
  GitLogRecordsOptions,
  GitMergedTree,
  GitMergeTreeOptions,
  GitMovedLines,
  GitNewIndexEntry,
  GitNewObject,
  GitObject,
  GitRef,
  GitRefListOptions,
  GitRepositoryInfo,
  GitRepositoryOptions,
  GitShortIdOptions,
  GitStatusOptions,
  GitSearchLine,
  GitSearchLinesOptions,
  GitSearchOptions,
  GitTrackedOptions,
  GitTreeOptions,
  GitIgnoreSubmodules,
  GitUntrackedMode,
  GitUntrackedOptions,
  GitWorktree,
  GitWriteObjectsOptions,
} from "./git/git-types";
export { GitRepository, GitRepositoryDamagedError } from "./git/GitRepository";
export type { WatchSnapshotOptions } from "./watch/Watcher";
export { getWatchEventsSince, WatchError, Watcher, watch, writeWatchSnapshot } from "./watch/Watcher";
export type {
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
} from "./watch/watcher-types";

/**
 * Wake idle native pool threads so they can self-terminate and free memory.
 * Threads with pending work will continue running — this is not a shutdown.
 * Threads respawn automatically when new work arrives.
 */
export const threadPoolTrim: () => void = binding.poolTrim;

export type {
  FileLock,
  FileLockOptions,
  FileLockState,
  FileLockSyncOptions,
  FileLockWaitOptions,
  LockFileOptions,
  LockKey,
} from "./lock/lock-file";
export { FileLockError, LockFile } from "./lock/lock-file";
export { clearLeases, withLease } from "./lease/lease";

export { hashesToHexArray, hashToHex } from "./core/functions";
export { releaseLease, tryLease } from "./lease/lease";
export { escapeGlob, findCommonRootPath, normalizeFilePaths, toComparablePath, toRelativePath } from "./core/utils";
