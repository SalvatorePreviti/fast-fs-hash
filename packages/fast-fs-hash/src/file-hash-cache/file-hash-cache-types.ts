/**
 * Shared public types for the file hash cache — the option bags and status
 * union used across {@link FileHashCache}, its session, and its engine.
 *
 * @module
 */

import type { WatchOptions } from "../watch/watcher-types";

/** Options for {@link FileHashCache.watch}. A subset of {@link WatchOptions}
 *  (the watched set is the cache's tracked `files`; changes drive `invalidate`). */
export type WatchCacheOptions = Pick<
  WatchOptions,
  | "ignore"
  | "ignoreRules"
  | "debounceMs"
  | "leading"
  | "alwaysStat"
  | "maxDebounceMs"
  | "waitForGit"
  | "backend"
  | "ref"
  | "pollIntervalMs"
  | "followSymlinks"
  | "onChange"
  | "onError"
> & {
  /**
   * Extra files to watch alongside the cache's tracked set (e.g. config files).
   * A change wakes `onChange` and — for files under the cache root — marks the
   * cache stale like a tracked file, so the next `open()` re-checks.
   */
  extraFiles?: readonly string[];
};

/**
 * Cache status.
 *
 * - `'upToDate'`      — nothing changed; entries and payloads are trustable.
 * - `'statsDirty'`    — stat metadata updated but content unchanged (cache needs rewrite);
 *                       also the first open after a write that recorded files changed within
 *                       one timestamp tick of its session's open (or during it), re-verified by
 *                       their content. A hit: write to record the fresh stats.
 * - `'changed'`       — content changed (size or hash mismatch in at least one file).
 *                       Entries and payloads remain readable; some entries are stale.
 * - `'stale'`         — same `version` as the caller, but fingerprint differs. The
 *                       on-disk file is well-formed; `compressedPayloads` /
 *                       `uncompressedPayloads` / `payloadValueN` remain readable.
 *                       File-entry metadata (stat, hash) does not describe the
 *                       caller's current inputs.
 * - `'staleVersion'`  — disk `version` differs from the caller's. Same readability
 *                       guarantees as `'stale'` (payloads accessible for migration),
 *                       but callers likely need version-aware migration code since
 *                       the payload binary layout may have changed between versions.
 *                       See `FileHashCacheSession.diskVersion` for the disk version.
 * - `'missing'`       — no cache file, OR the file is unreadable / malformed (bad
 *                       magic, truncated, or torn by a crash or failed write: each
 *                       write ends with a checksum of the file). Nothing to recover.
 *                       Also the status of a session returned by {@link FileHashCache.lock}
 *                       (lock-only) — only the lock is held, no data was read.
 * - `'lockFailed'`    — could not acquire the lock (timeout, non-blocking, or cancelled).
 */
export type CacheStatus = "upToDate" | "statsDirty" | "changed" | "stale" | "staleVersion" | "missing" | "lockFailed";

/** Options for the {@link FileHashCache} constructor. */
export interface FileHashCacheOptions {
  /** Path to the cache file. */
  cachePath: string;
  /** File paths to track. Pass `null`/`undefined` to reuse the file list from
   *  the existing cache on disk (requires `rootPath`). An empty list, or one whose
   *  files all lie outside the root, tracks no files. */
  files?: Iterable<string> | null;
  /** Root directory for file path resolution. When provided, file paths are stored
   *  relative to this directory. When `null`/`undefined`, auto-detected as the
   *  common parent of all `files`. Required when `files` is `null` (reuse mode). */
  rootPath?: string | null;
  /** User-defined cache version (u32, 0-4294967295). Default: `0`. */
  version?: number;
  /** 16-byte fingerprint for fast cache rejection. `null` or omit for none. */
  fingerprint?: Uint8Array | null;
  /** Lock acquisition timeout in ms. `-1` (default) = block forever,
   *  `0` = non-blocking try, `>0` = timeout. */
  lockTimeoutMs?: number;
  /**
   * Stamp the cache file's mtime on every cache **hit**, turning it into a
   * last-used time. Default `false`.
   *
   * Without it, mtime records when an entry was *written*, which is the wrong
   * question for eviction: an artifact built once and read daily looks like the
   * stalest thing on disk, so an age-based sweep deletes exactly the entries that
   * cost the most to rebuild. With it, pairing this cache with
   * {@link pruneFiles}'s `maxAgeMs` gives a true LRU — "not used in N days"
   * rather than "not rebuilt in N days".
   *
   * The stamp is fire-and-forget (it adds nothing to the hit path) and
   * best-effort: on a read-only cache directory it is silently skipped. It never
   * affects validity — a cache file is not part of its own tracked file list, so
   * touching it cannot invalidate anything.
   */
  touchOnUse?: boolean;
}

/**
 * Options for {@link FileHashCache.configure} — sets cache configuration.
 * All fields are optional. Omitted fields keep the current value.
 */
export interface FileHashCacheConfigOptions {
  /** Point the cache at a different file (relative paths resolve against
   *  `rootPath`, which is applied first). Discards what was known about the
   *  previous file — the next `open()` re-validates from scratch. A session or
   *  write in flight keeps its file; the next call waits for it. */
  cachePath?: string;
  /** Override cache version (u32). */
  version?: number;
  /** Override fingerprint (16 bytes, or `null` to clear). */
  fingerprint?: Uint8Array | null;
  /** Override root path. Pass `true` to auto-detect from `files`. Pass `null` to detect it again from the tracked
   *  files (cleared when none are tracked). */
  rootPath?: string | true | null;
  /** Override file list. Pass `null` to clear. */
  files?: Iterable<string> | null;
  /** Override lock acquisition timeout in ms. */
  lockTimeoutMs?: number;
  /** Toggle last-used stamping. See {@link FileHashCacheOptions.touchOnUse}. */
  touchOnUse?: boolean;
}

/**
 * Options for {@link FileHashCacheSession.write} and {@link FileHashCache.overwrite}.
 *
 * Contains only per-write data (user values, payloads, signal).
 * To change files, version, fingerprint, or rootPath, use {@link FileHashCache.configure}
 * or the corresponding setters before calling write.
 */
export interface FileHashCacheWriteOptions {
  /** Payload f64 value (slot 0). Default: preserves old value (or `0` for overwrite). */
  payloadValue0?: number;
  /** Payload f64 value (slot 1). Default: preserves old value (or `0` for overwrite). */
  payloadValue1?: number;
  /** Payload f64 value (slot 2). Default: preserves old value (or `0` for overwrite). */
  payloadValue2?: number;
  /** Payload f64 value (slot 3). Default: preserves old value (or `0` for overwrite). */
  payloadValue3?: number;
  /**
   * Opaque binary payloads stored LZ4-compressed inside the cache body.
   * Default: preserves old value (or `null` for overwrite).
   */
  compressedPayloads?: readonly Uint8Array[] | null;
  /**
   * Opaque binary payloads stored raw (uncompressed) in a dedicated section
   * directly after the header — readable without decompressing the body.
   * Default: preserves old value (or `null` for overwrite).
   */
  uncompressedPayloads?: readonly Uint8Array[] | null;
  /** Optional AbortSignal to cancel the hash phase. */
  signal?: AbortSignal | null | undefined;
  /** Lock acquisition timeout in ms (overwrite/lockFailed only). `-1` = block forever, `0` = non-blocking. */
  lockTimeoutMs?: number;
}
