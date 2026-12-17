/**
 * FileHashCache — long-lived file hash cache with exclusive locking.
 *
 * {@link FileHashCache} is the public façade: a thin, validating surface over
 * {@link FileHashCacheInternal}, which holds all state and the lock/open/write
 * engine. It stores the cache path, root path, version, fingerprint, file list,
 * and lock timeout. These can be changed between opens via setters.
 *
 * {@link FileHashCacheSession} is the lock holder returned by {@link FileHashCache.open}.
 * It provides access to the cache state and a {@link FileHashCacheSession.write}
 * method to persist changes. The lock is released by {@link FileHashCacheSession.write}
 * (after writing), by {@link FileHashCacheSession.close}, or by the `using`
 * disposable pattern.
 *
 * @module
 */

import { bufferAlloc } from "../core/functions";
import { pathResolve } from "../core/utils";
import { Watcher } from "../watch/Watcher";
import { S_FILE_HANDLE, STATE_HEADER_SIZE } from "./file-hash-cache-format";
import {
  cacheIsLocked,
  cacheWaitUnlocked,
  emptyBuf,
  encodeFilesInto,
  encodeRootPath,
  setupCancel,
  teardownCancel,
} from "./file-hash-cache-internal";
import type {
  FileHashCacheConfigOptions,
  FileHashCacheOptions,
  FileHashCacheWriteOptions,
  WatchCacheOptions,
} from "./file-hash-cache-types";
import { resolveDir, resolveRoot } from "./file-hash-cache-utils";
import { copyFingerprint, FileHashCacheInternal, validateFingerprint } from "./FileHashCacheInternal";
import type { FileHashCacheSession } from "./FileHashCacheSession";

export type { FileHashCacheEntries, FileHashCacheEntry } from "./FileHashCacheEntries";
export { FileHashCacheSession } from "./FileHashCacheSession";
export type {
  CacheStatus,
  FileHashCacheConfigOptions,
  FileHashCacheOptions,
  FileHashCacheWriteOptions,
  WatchCacheOptions,
} from "./file-hash-cache-types";

/**
 * A long-lived file hash cache configuration holder.
 *
 * Stores the cache file path, root path, version, fingerprint, file list,
 * and lock timeout. These can be mutated between opens via setters.
 *
 * Call {@link open} to acquire an exclusive OS-level lock and get a
 * {@link FileHashCacheSession}. Only one session can be active at a time.
 *
 * @example
 * ```ts
 * const cache = new FileHashCache({
 *   cachePath: "cache.fsh",
 *   files,
 *   rootPath: "/project",
 *   version: 1,
 * });
 *
 * // Batch: open, check, write
 * using session = await cache.open();
 * if (session.status !== "upToDate") {
 *   await session.write();
 * }
 *
 * // Watch mode: update files, re-open
 * cache.files = newFileList;
 * cache.invalidate(["src/foo.ts"]);
 * using session2 = await cache.open();
 * ```
 */
export class FileHashCache {
  /** All state + the lock/open/write engine (see {@link FileHashCacheInternal}). */
  readonly #i: FileHashCacheInternal;

  /**
   * Create a new FileHashCache configuration.
   *
   * Normalizes and encodes file paths immediately (no I/O).
   */
  public constructor(options: FileHashCacheOptions) {
    this.#i = new FileHashCacheInternal(this, options);
  }

  /**
   * Resolved cache file path. Relative values resolve against {@link rootPath}.
   *
   * Settable so one instance (and its {@link watch | watcher}) can survive a
   * change of cache file — the content-addressed layout where the filename
   * embeds a fingerprint. Assigning a different path discards everything known
   * about the previous file, so the next {@link open} re-validates from scratch. A session or
   * {@link overwrite} in flight keeps the file it locked; the next call waits for it.
   */
  public get cachePath(): string {
    return this.#i.config.cachePath;
  }
  /** Repoint at another cache file; the tracked list and root are kept. */
  public set cachePath(value: string) {
    this.#i.setCachePath(value);
  }

  /** Number of tracked files. */
  public get fileCount(): number {
    return this.#i.config.fileCount;
  }

  /**
   * Paths from the last {@link files} assignment that resolved outside
   * {@link rootPath} and were therefore dropped. Empty in the normal case.
   *
   * A dropped path is **not tracked**: changing it will never make {@link open}
   * report anything but `'upToDate'`. Anything that treats this cache as an
   * is-my-output-still-valid check must look here, or it will serve a stale
   * result forever. Widen `rootPath` to cover them, or stop caching.
   */
  public get filesOutsideRoot(): readonly string[] {
    return this.#i.config.outsideRoot;
  }

  /**
   * `true` while THIS instance holds the path mutex — i.e. while a session
   * is active (from `open()` until `session.close()`), or while `overwrite()`
   * is in progress. Does NOT reflect other instances holding the same path;
   * use {@link isLocked} for that.
   */
  public get busy(): boolean {
    return this.#i.held.path !== null;
  }

  /**
   * The session holding this cache's lock (from {@link open} or {@link lock} until it is closed or written), or
   * `null`. A `lockFailed` session holds nothing and is never it: a failed call leaves the live session in place.
   */
  public get activeSession(): FileHashCacheSession | null {
    return this.#i.activeSession;
  }

  /**
   * Root path used for file path resolution, with a trailing separator; `""` when unset.
   * Set to `null` or `""` to detect it again from the tracked files (their common folder, as the constructor does
   * without one); with no files tracked it stays unset.
   *
   * A tracked file keeps its identity across a change: paths are stored relative
   * to the root, so they are re-encoded against the new one rather than
   * reinterpreted under it (which would silently retarget every entry). Files the
   * new root does not contain are dropped — see {@link filesOutsideRoot}.
   */
  public get rootPath(): string {
    return this.#i.config.rootPath;
  }
  /** Change the root tracked paths are stored relative to. Set before `cachePath` — a relative one resolves against it. */
  public set rootPath(value: string | null) {
    const i = this.#i;
    const config = i.config;
    // Absolute, from the old root: what keeps each file across the change.
    const files = config.fileCount > 0 ? config.getFiles() : null;
    const root = value ? resolveDir(value) : files ? resolveRoot(null, files, null) : "";
    if (root === config.rootPath) {
      return;
    }
    const next = config.clone();
    next.rootPath = root;
    if (files) {
      encodeFilesInto(next, root, files);
    }
    i.config = next;
    i.invalidateAll();
  }

  /** User-defined cache version (u32). */
  public get version(): number {
    return this.#i.config.version;
  }
  /** Bump to invalidate every existing cache file of this shape. */
  public set version(value: number) {
    const v = value >>> 0;
    const i = this.#i;
    if (v !== i.config.version) {
      const next = i.config.clone();
      next.version = v;
      i.config = next;
    }
  }

  /** 16-byte fingerprint for fast cache rejection, or `null`. A copy: changing it changes nothing until it is set. */
  public get fingerprint(): Uint8Array | null {
    return copyFingerprint(this.#i.config.fingerprint);
  }
  /** Configuration digest; a mismatch makes the next `open()` report `stale`. Copied: a later change of the array
   *  changes nothing. */
  public set fingerprint(value: Uint8Array | null) {
    const i = this.#i;
    const next = i.config.clone();
    next.fingerprint = copyFingerprint(validateFingerprint(value));
    i.config = next;
  }

  /** Lock acquisition timeout in ms. `-1` = block forever, `0` = non-blocking, `>0` = timeout. */
  public get lockTimeoutMs(): number {
    return this.#i.config.lockTimeoutMs;
  }
  /** How long `open()`/`lock()` wait for another process's lock before giving up. */
  public set lockTimeoutMs(value: number) {
    const i = this.#i;
    const next = i.config.clone();
    next.lockTimeoutMs = value;
    i.config = next;
  }

  /**
   * Current file list as absolute resolved paths (sorted).
   * `null` before the first open when constructed without `files` (reuse-from-disk mode).
   * Lazily decoded from encoded paths — no allocation until first access.
   */
  public get files(): readonly string[] | null {
    return this.#i.config.getFiles();
  }
  /**
   * Set the file list. Accepts absolute or relative paths — they are resolved
   * against rootPath, normalized, sorted, and deduplicated. Paths outside
   * rootPath are silently dropped. Marks all entries as dirty.
   */
  public set files(value: Iterable<string> | null) {
    const i = this.#i;
    const next = i.config.clone();
    if (value) {
      const root = next.rootPath;
      if (!root) {
        throw new Error("FileHashCache: rootPath must be set before setting files, or pass files to the constructor");
      }
      next.reuseMode = false;
      encodeFilesInto(next, root, value);
    } else {
      next.reuseMode = true;
      next.encodedPaths = emptyBuf();
      next.fileCount = 0;
      next.outsideRoot = [];
    }
    i.config = next;
    i.invalidateAll();
    i.onFilesChanged?.();
  }

  /**
   * Set multiple configuration options at once.
   *
   * Equivalent to setting individual properties (version, fingerprint, files, rootPath, lockTimeoutMs).
   * Can be called between `open()` and `write()` to change what gets written.
   *
   * @param opts Configuration options. Omitted fields keep the current value.
   */
  public configure(opts: FileHashCacheConfigOptions): void {
    const rp = opts.rootPath;
    if (rp !== undefined) {
      if (rp === true) {
        const files = opts.files;
        if (files) {
          this.rootPath = resolveRoot(null, files, true);
        }
      } else {
        this.rootPath = rp;
      }
    }
    // After rootPath: a relative cachePath resolves against it.
    if (opts.cachePath !== undefined) {
      this.cachePath = opts.cachePath;
    }
    if (opts.version !== undefined) {
      this.version = opts.version;
    }
    if (opts.fingerprint !== undefined) {
      this.fingerprint = opts.fingerprint;
    }
    if (opts.files !== undefined) {
      this.files = opts.files;
    }
    if (opts.lockTimeoutMs !== undefined) {
      this.lockTimeoutMs = opts.lockTimeoutMs;
    }
    if (opts.touchOnUse !== undefined) {
      this.touchOnUse = opts.touchOnUse;
    }
  }

  /** Stamp the cache file's mtime on every hit, making it a last-used time.
   *  See {@link FileHashCacheOptions.touchOnUse}. */
  public get touchOnUse(): boolean {
    return this.#i.config.touchOnUse;
  }

  /** Stamp the cache file on a hit, so retention sweeps measure last USE, not last write. */
  public set touchOnUse(value: boolean) {
    const i = this.#i;
    const next = i.config.clone();
    next.touchOnUse = value;
    i.config = next;
  }

  // - Dirty marking

  /**
   * Mark specific files as dirty: {@link needsOpen} turns `true`. While a {@link watch}
   * whose baseline exists vouches for the other files, the next {@link open} stats only
   * these (and those invalidated before); otherwise every open stats every entry.
   */
  public invalidate(paths: Iterable<string>): void {
    this.#i.invalidate(paths);
  }

  /** Mark all files as dirty. Next {@link open} will stat-match every entry. */
  public invalidateAll(): void {
    this.#i.invalidateAll();
  }

  // - Watching

  /**
   * Watch the tracked file set and auto-invalidate on change, turning the cache
   * into a live incremental-build primitive. Returns a started {@link Watcher}
   * whose `files` are the cache's current `files` and the `extraFiles`.
   *
   * When a tracked file changes, its path is passed to {@link invalidate} — a
   * cheap synchronous signal. The authoritative check happens on the next
   * {@link open}, which re-stats (and re-hashes only if needed) the invalidated
   * subset, so a no-op save never forces a rebuild and no file is read twice.
   *
   * The cache owns the watcher (one active at a time) and keeps the watched set
   * in sync with `configure({ files })` automatically — so you don't manage it.
   * Reach the underlying watcher via {@link FileHashCache.watcher} for advanced
   * control (`pause`/`resume`/`ref`), and stop with {@link closeWatcher}.
   *
   * Lock-safe: the cache's lock is only ever on the cache file, never on the
   * tracked source files, so the watcher never contends with `open()`/`write()`.
   *
   * The watcher takes its baseline in the background, and a change made before it is
   * taken is part of it, not an event. So every file counts as invalidated at `watch()`
   * and again once the baseline exists (`await cache.watcher.flush()` tells when):
   * {@link needsOpen} is `true` and the next {@link open} re-stats every entry, one stat
   * pass that never misses a change.
   *
   * @returns `this`, for chaining.
   */
  public watch(options?: WatchCacheOptions): this {
    const i = this.#i;
    if (i.watcher && !i.watcher.closed) {
      throw new Error("FileHashCache is already watching — call closeWatcher() before watch() again.");
    }
    const { extraFiles, onChange, ...watchOptions } = options ?? {};
    const extra = extraFiles ?? [];
    const watchedFiles = (): readonly string[] =>
      extra.length === 0 ? (this.files ?? []) : [...(this.files ?? []), ...extra];

    const watcher = new Watcher({
      ...watchOptions,
      files: watchedFiles(),
      filter: undefined, // every change invalidates: a JS caller's untyped filter would leave files stale
      onChange: (batch) => {
        this.invalidate(batch.paths);
        // Returned, not dropped: Watcher decides whether to serialize batches and
        // where to route a rejection by inspecting this value.
        return onChange?.(batch);
      },
    });
    i.watcher = watcher;
    i.onFilesChanged = () => {
      if (watcher.closed) {
        i.watcher = null; // watcher gone: release the sync hook
        i.watchBaseline = null;
        i.onFilesChanged = null;
        return;
      }
      watcher.setFiles(watchedFiles());
    };
    watcher.start();
    // A change made before the watcher's baseline is taken is part of it, never an event: every entry is
    // re-checked by the next open() now, and again once the baseline exists.
    this.invalidateAll();
    void watcher.flush().then(() => {
      if (i.watcher === watcher) {
        i.watchBaseline = watcher;
      }
      this.invalidateAll();
    });
    if (i.held.path !== null) {
      watcher.pause(); // a lock is held right now — keep the invariant; release() resumes it
    }
    return this;
  }

  /** The watcher from an active {@link watch}, or `null` when not watching. */
  public get watcher(): Watcher | null {
    const w = this.#i.watcher;
    return w && !w.closed ? w : null;
  }

  /** Whether a {@link watch} is currently active. */
  public get watching(): boolean {
    return this.watcher !== null;
  }

  /** Stop the {@link watch} (if any) and release its resources, as {@link Watcher.close}: the promise resolves once
   *  the watcher's OS handles are freed (at once when no watch() was made or it was already released). Idempotent. */
  public closeWatcher(): Promise<void> {
    const i = this.#i;
    const closed = i.watcher?.close() ?? Promise.resolve();
    i.watcher = null;
    i.watchBaseline = null;
    i.onFilesChanged = null;
    return closed;
  }

  /**
   * Whether the cache should be opened (or re-opened).
   *
   * Returns `true` when the cache has never been opened, files/version/fingerprint
   * changed, or invalidateAll/invalidate was called. Without a {@link watch}, a file
   * can change on disk while it is `false`: {@link open} stats every entry anyway.
   */
  public get needsOpen(): boolean {
    return this.#i.needsOpen;
  }

  /** Check whether the cache file on disk may have changed since the last open. */
  public checkCacheFile(): boolean {
    return this.#i.checkCacheFile();
  }

  /** Check whether the cache file is exclusively locked (by this instance or another process). */
  public isLocked(): boolean {
    return this.#i.isLocked();
  }

  // - Lock / session operations

  /**
   * Open the cache with an exclusive OS-level lock.
   *
   * The JS-side path mutex is acquired first (so worker threads are not tied up
   * waiting on an in-isolate contender). The wait honors `signal` and the
   * configured `lockTimeoutMs`. If the JS wait is cancelled or times out, a
   * `lockFailed` session is returned without ever calling C++. Any time spent
   * waiting on the JS mutex is deducted from the timeout passed to C++.
   *
   * @param signal Optional AbortSignal to cancel the lock wait and/or stat phase.
   * @returns A session holding the lock (or a `lockFailed` session).
   */
  public open(signal?: AbortSignal | null): Promise<FileHashCacheSession> {
    return this.#i.open(signal);
  }

  /**
   * Acquire the OS lock without reading or parsing the cache file.
   *
   * Use this when you only need cross-process mutual exclusion on the cache
   * path — no entries, no payloads, no stat loop. The returned session has
   * status `'missing'` and `lockOnly === true`; its data accessors return empty
   * defaults. The cache file is created (0 bytes) if it doesn't exist; its
   * contents are not read.
   *
   * Callers may still call {@link FileHashCacheSession.write} on the returned
   * session to write a fresh cache (equivalent to {@link overwrite}, but
   * reusing the already-held lock — no release / re-acquire dance).
   *
   * @param signal Optional AbortSignal to cancel the lock wait.
   * @returns A session with status `'missing'` (or `'lockFailed'`).
   */
  public lock(signal?: AbortSignal | null): Promise<FileHashCacheSession> {
    return this.#i.lock(signal);
  }

  /**
   * Write a brand-new cache file without reading the old one.
   *
   * Uses the current cache configuration (files, version, fingerprint, rootPath).
   * Call {@link configure} or set properties before calling this method.
   *
   * Returns `false` if the lock could not be acquired (timeout/cancel) or the C++
   * write failed. Throws if no files are configured — that's a programmer error,
   * not a runtime condition.
   *
   * @param options Optional write options (payload values, payload data, signal, lockTimeoutMs).
   */
  public overwrite(options?: FileHashCacheWriteOptions | null): Promise<boolean> {
    return this.#i.overwrite(options);
  }

  /**
   * Wait until the cache file is no longer exclusively locked: the file {@link cachePath} names now (a session of
   * this cache on a file it named before is not waited for; the next {@link open} waits for it).
   *
   * @param lockTimeoutMs Maximum time to wait in ms. Defaults to this instance's lockTimeoutMs.
   * @param signal Optional AbortSignal to cancel the wait.
   * @returns `true` if unlocked, `false` on timeout or cancellation.
   */
  public waitUnlocked(lockTimeoutMs?: number, signal?: AbortSignal | null): Promise<boolean> {
    return this.#i.waitUnlocked(lockTimeoutMs, signal);
  }

  // - Static API

  /** Check whether another process currently holds an exclusive lock on `cachePath`. */
  public static isLocked(cachePath: string): boolean {
    return cacheIsLocked(pathResolve(cachePath));
  }

  /**
   * Wait until the cache file is no longer exclusively locked by another process.
   *
   * Each wait holds a native thread, of 32 at most: 32 at once hold up every other asynchronous call, the write of a
   * session of this process that has the lock included.
   *
   * @param cachePath Path to the cache file to wait on.
   * @param lockTimeoutMs Maximum time to wait in ms. `-1` = block until unlocked, `0` = check, `>0` = timeout.
   * @param signal Optional AbortSignal to cancel the wait.
   * @returns `true` if unlocked, `false` on timeout or cancellation.
   */
  public static async waitUnlocked(
    cachePath: string,
    lockTimeoutMs?: number,
    signal?: AbortSignal | null,
  ): Promise<boolean> {
    // Static version needs a throwaway stateBuf just for the cancel flag.
    const sb = bufferAlloc(STATE_HEADER_SIZE);
    sb.writeInt32LE(-1, S_FILE_HANDLE);
    const cancelCb = setupCancel(sb, signal);
    try {
      return await cacheWaitUnlocked(sb, encodeRootPath(pathResolve(cachePath)), lockTimeoutMs);
    } finally {
      teardownCancel(signal, cancelCb);
    }
  }
}
