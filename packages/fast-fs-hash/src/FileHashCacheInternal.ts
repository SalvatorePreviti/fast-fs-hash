/**
 * FileHashCacheInternal — the shared state + lock/open/write engine backing
 * {@link FileHashCache}. Not part of the public entry; the façade validates and
 * hides it, while it and {@link FileHashCacheSession} read/mutate it directly.
 *
 * @module
 * @internal
 */

import { promises } from "node:fs";

import {
  FLAG_REUSE_LIST,
  H_FILE_COUNT,
  HEADER_SIZE,
  S_CACHE_STAT0,
  S_CACHE_STAT1,
  S_FILE_COUNT,
  S_FILE_HANDLE,
  S_FLAGS,
  S_RACY_TICK_MS,
  S_FINGERPRINT,
  S_LOCK_TIMEOUT,
  S_PAYLOAD0,
  S_PAYLOAD1,
  S_PAYLOAD2,
  S_PAYLOAD3,
  S_STATUS,
  S_VERSION,
  STATE_HEADER_SIZE,
} from "./file-hash-cache-format";
import {
  cacheClose,
  cacheIsLocked,
  cacheOpen,
  cacheOpenLockOnly,
  cacheStatHash,
  cacheWaitUnlocked,
  cacheWriteNew,
  decodeEncodedPaths,
  emptyBuf,
  encodeFilesInto,
  encodeRootPath,
  type EncodedFilesTarget,
  extractEncodedPaths,
  NO_FILES,
  setupCancel,
  teardownCancel,
  toAbsolutePaths,
} from "./file-hash-cache-internal";
import type { FileHashCacheOptions, FileHashCacheWriteOptions } from "./file-hash-cache-types";
import { resolveDir, resolveRoot } from "./file-hash-cache-utils";
import type { FileHashCache } from "./FileHashCache";
import { FileHashCacheSession } from "./FileHashCacheSession";
import { bufferAlloc, bufferAllocUnsafe } from "./functions";
import { encodeNormalizedPaths, pathResolve, toRelativePath } from "./utils";
import type { Watcher } from "./Watcher";

/** Swallow a failed last-used stamp — it is advisory, never load-bearing. */
const noopCatch = (): undefined => undefined;

/**
 * Per-cachePath wait slot, allocated **only on contention**.
 *
 * The map entry is `null` while a holder owns the slot but no waiter has
 * shown up yet — that's the common uncontended case and it skips the slot
 * allocation entirely. The first waiter promotes the entry from `null` to a
 * real `PathMutexSlot` (also constructing the promise + resolver), and any
 * subsequent waiters reuse the same promise.
 *
 * On release, the holder checks the map: if the value is still `null` it
 * just deletes the key; otherwise it deletes + resolves the promise to wake
 * the waiters.
 */
interface PathMutexSlot {
  /** Promise resolved on release. */
  p: Promise<void>;
  /** Resolver for `p`. */
  r: () => void;
}

/**
 * Module-level path mutex map: cachePath → slot of the current holder.
 * Shared across all FileHashCache instances within one V8 isolate so that two
 * instances pointing at the same cache file serialize correctly. Cross-isolate
 * and cross-process serialization is provided by the OS file lock in C++.
 *
 * The value is `null` for the uncontended-holder case (no allocation), and a
 * `PathMutexSlot` once a waiter has promoted it.
 *
 * Lazily created — only allocated once a cache is actually opened.
 */
let _pathMutexMap: Map<string, PathMutexSlot | null> | undefined;

/** Free `key`'s entry in `_pathMutexMap`, waking a waiter that promoted it to a slot. */
function releasePathSlot(key: string): void {
  const map = _pathMutexMap;
  if (map !== undefined) {
    const slot = map.get(key);
    map.delete(key);
    if (slot !== undefined && slot !== null) {
      slot.r();
    }
  }
}

/**
 * What one instance holds: its `_pathMutexMap` entry and the state buffer of its latest session (whose fileHandle is
 * the OS lock until that session closes it). Never the session itself: a held value keeping the session alive would
 * keep the instance alive.
 */
class HeldLock {
  /** The cache path whose entry in `_pathMutexMap` the instance owns, or `null`. */
  public path: string | null = null;
  public stateBuf: Buffer | null = null;
}

/** Frees what an instance collected with a session never closed still held, so later opens of its file can lock it. */
const leakedLocks = new FinalizationRegistry<HeldLock>((held) => {
  const path = held.path;
  if (path !== null) {
    releasePathSlot(path);
  }
  const sb = held.stateBuf;
  if (sb !== null) {
    cacheClose(sb);
  }
});

/** Shared frozen empty file list — returned by `files` for an explicit empty set. */
const EMPTY_FILES: readonly string[] = Object.freeze([]);

/**
 * Get (or lazily allocate) the wait slot for an entry that may currently be
 * `null` (i.e. uncontended holder, no waiters yet).
 *
 * Promotes the map entry from `null` to a real slot the first time a waiter
 * arrives. The slot's resolver is invoked by the holder's `release` when
 * the entry is found to be a non-null slot.
 */
function lazySlotPromise(
  map: Map<string, PathMutexSlot | null>,
  key: string,
  current: PathMutexSlot | null,
): Promise<void> {
  if (current !== null) {
    return current.p;
  }
  let r!: () => void;
  const p = new Promise<void>((resolve) => {
    r = resolve;
  });
  map.set(key, { p, r });
  return p;
}

/** Validate a fingerprint: `null` or exactly 16 bytes. Returns the normalized value. */
export function validateFingerprint(value: Uint8Array | null | undefined): Uint8Array | null {
  if (value != null && (!(value instanceof Uint8Array) || value.length !== 16)) {
    throw new TypeError("FileHashCache: fingerprint must be a Uint8Array of exactly 16 bytes");
  }
  return value ?? null;
}

/** A copy of a validated fingerprint, so a caller changing its array changes no configuration. */
export function copyFingerprint(value: Uint8Array | null): Uint8Array | null {
  return value === null ? null : Uint8Array.from(value);
}

/** @internal Every tracked file dirty since invalidation number `epoch`. */
class AllDirty {
  public readonly epoch: number;

  public constructor(epoch: number) {
    this.epoch = epoch;
  }
}

/**
 * @internal The configuration one operation runs on. Never changed once published as `FileHashCacheInternal.config`:
 * a setter changes a {@link clone} and publishes that, so an operation in flight keeps the one it was called with.
 */
export class CacheConfig implements EncodedFilesTarget {
  // Memos, each beside the input it was computed from: a clone carries them, and one whose input changed is redone.
  #cachePathBuf: Buffer | null = null;
  #cachePathBufOf = "";
  #rootPathBuf: Buffer | null = null;
  #rootPathBufOf = "";
  #files: readonly string[] | null = null;
  #filesOf: Buffer | null = null; // every root change re-encodes the list into a new buffer: it keys the root too

  public constructor(
    /** Resolved cache file path. */
    public cachePath: string,
    /** Root the tracked paths are relative to; `""` when unset. */
    public rootPath: string,
    /** NUL-separated encoded paths (relative) for C++: the source of truth for file identity. */
    public encodedPaths: Buffer,
    public fileCount: number,
    /** Paths the last `files` assignment resolved outside `rootPath` and dropped. */
    public outsideRoot: readonly string[],
    /** Configured without a file list (reuse-from-disk): tells an explicit empty list from none adopted yet. */
    public reuseMode: boolean,
    public version: number,
    /** 16 bytes or `null`; a copy the caller cannot change. */
    public fingerprint: Uint8Array | null,
    public lockTimeoutMs: number,
    /** Stamp mtime on a hit, making it a last-used time (see the option's docs). */
    public touchOnUse: boolean,
  ) {}

  /** A copy to change before publishing it. */
  public clone(): CacheConfig {
    const c = new CacheConfig(
      this.cachePath,
      this.rootPath,
      this.encodedPaths,
      this.fileCount,
      this.outsideRoot,
      this.reuseMode,
      this.version,
      this.fingerprint,
      this.lockTimeoutMs,
      this.touchOnUse,
    );
    c.#cachePathBuf = this.#cachePathBuf;
    c.#cachePathBufOf = this.#cachePathBufOf;
    c.#rootPathBuf = this.#rootPathBuf;
    c.#rootPathBufOf = this.#rootPathBufOf;
    c.#files = this.#files;
    c.#filesOf = this.#filesOf;
    return c;
  }

  /** No file list of its own: reuse mode with nothing adopted yet, so the disk's list is the next open's. */
  public get takesDiskList(): boolean {
    return this.reuseMode && this.fileCount === 0;
  }

  /** `cachePath` as a NUL-terminated UTF-8 buffer, passed zero-copy to C++. */
  public cachePathBuf(): Buffer {
    let b = this.#cachePathBuf;
    if (b === null || this.#cachePathBufOf !== this.cachePath) {
      b = encodeRootPath(this.cachePath);
      this.#cachePathBuf = b;
      this.#cachePathBufOf = this.cachePath;
    }
    return b;
  }

  /** `rootPath` as a NUL-terminated UTF-8 buffer, passed zero-copy to C++. */
  public rootPathBuf(): Buffer {
    let b = this.#rootPathBuf;
    if (b === null || this.#rootPathBufOf !== this.rootPath) {
      b = encodeRootPath(this.rootPath);
      this.#rootPathBuf = b;
      this.#rootPathBufOf = this.rootPath;
    }
    return b;
  }

  /** The file list as absolute paths, or `null` in reuse mode with nothing adopted. Decoded on first use. */
  public getFiles(): readonly string[] | null {
    if (this.fileCount === 0) {
      return this.reuseMode ? null : EMPTY_FILES;
    }
    if (this.#filesOf !== this.encodedPaths) {
      this.#files = toAbsolutePaths(this.rootPath, decodeEncodedPaths(this.encodedPaths, this.fileCount));
      this.#filesOf = this.encodedPaths;
    }
    return this.#files;
  }
}

/**
 * @internal Shared state + lock/open/write engine backing {@link FileHashCache}.
 *
 * Not exported from the package entry — it is the single channel that
 * {@link FileHashCache} (the public façade) and {@link FileHashCacheSession}
 * both read and mutate directly. Everything here is deliberately public and
 * field-based so both classes can touch it without accessor plumbing; the
 * façade is what enforces validation and hides this from external callers.
 */
export class FileHashCacheInternal {
  /** The public façade that owns this state — returned by `session.cache`. */
  public readonly cache: FileHashCache;
  /** The configuration the next operation runs on (see {@link CacheConfig}). */
  public config: CacheConfig;
  /** The stat hash of the cache file at `config.cachePath` as the last open or write saw it (0, 0: none). */
  public stat0: number = 0;
  public stat1: number = 0;

  /**
   * Dirty-tracking state, merged into a single field:
   *  - `AllDirty` — everything dirty (initial state, after `files` reset, etc.)
   *  - `null`   — nothing dirty (clean; written or opened-upToDate)
   *  - `Map`    — specific relative paths dirty, each with the number of its latest invalidation; never empty.
   * An open() or write() clears only what was invalidated before it started ({@link clearDirty}).
   */
  public dirty: Map<string, number> | AllDirty | null = new AllDirty(0);

  /** The number of the latest invalidation. */
  public dirtyEpoch = 0;

  /** Whether open() has ever been called successfully. */
  public opened: boolean = false;
  /** The configuration whose version and fingerprint the file holds, as last written or opened upToDate. */
  public written: CacheConfig | null = null;

  /** Set by an active watch() so configure({ files }) keeps the watched set in sync. */
  public onFilesChanged: (() => void) | null = null;
  /** The watcher from an active watch(), if any (guards against double-watching). */
  public watcher: Watcher | null = null;
  /** That watcher once its baseline exists: while it is open it reports every change, so open() stats only what
   *  it invalidated. Otherwise open() stats every entry. */
  public watchBaseline: Watcher | null = null;

  public activeSession: FileHashCacheSession | null = null;
  /** What this instance holds, for {@link leakedLocks} too. */
  public readonly held = new HeldLock();

  /** Normalizes and encodes file paths immediately (no I/O). */
  public constructor(cache: FileHashCache, options: FileHashCacheOptions) {
    this.cache = cache;
    const { cachePath, files, rootPath: rootPathOpt, version, fingerprint, lockTimeoutMs } = options;
    const rootPath = rootPathOpt ?? null;
    let root = "";
    if (files) {
      root = resolveRoot(null, files, rootPath);
    } else if (rootPath) {
      root = resolveDir(rootPath);
    }
    const config = new CacheConfig(
      root ? pathResolve(root, cachePath) : pathResolve(cachePath),
      root,
      emptyBuf(),
      0,
      NO_FILES,
      !files,
      (version ?? 0) >>> 0,
      copyFingerprint(validateFingerprint(fingerprint)),
      lockTimeoutMs ?? -1,
      options.touchOnUse === true,
    );
    if (files) {
      // Absolute paths are not built here: getFiles() decodes them on first use. The common flow (set files →
      // open → never read .files) skips this N-string allocation entirely.
      encodeFilesInto(config, root, files);
    }
    this.config = config;
    leakedLocks.register(this, this.held);
  }

  /**
   * A state buffer for one operation on `config`: its slots for C++ (config, `lockTimeoutMs`, cancel flag,
   * fileHandle, the stat the instance last saw of that file) and C++'s results. Never shared between operations,
   * so a cancel, status or fd of one never reaches another.
   */
  public newStateBuf(config: CacheConfig, lockTimeoutMs: number): Buffer {
    const sb = bufferAllocUnsafe(STATE_HEADER_SIZE).fill(0);
    writeConfigSlots(sb, config, lockTimeoutMs);
    sb.writeInt32LE(-1, S_FILE_HANDLE); // no fd held
    sb.writeInt32LE(racyTickMs(), S_RACY_TICK_MS);
    if (this.describes(config)) {
      sb.writeDoubleLE(this.stat0, S_CACHE_STAT0);
      sb.writeDoubleLE(this.stat1, S_CACHE_STAT1);
    }
    return sb;
  }

  /** Whether what an operation on `config` learned describes the cache's file: false once `cachePath` changed. */
  public describes(config: CacheConfig): boolean {
    return config.cachePath === this.config.cachePath;
  }

  /** Keep the cache-file stat an operation saw in `sb`. */
  public takeStat(sb: Buffer): void {
    this.stat0 = sb.readDoubleLE(S_CACHE_STAT0);
    this.stat1 = sb.readDoubleLE(S_CACHE_STAT1);
  }

  /** A write to `config`'s file failed, maybe partway: its stat no longer vouches for its bytes, so the next open
   *  verifies them (on a coarse-timestamp volume a torn rewrite can keep the stat). */
  public forgetStat(config: CacheConfig): void {
    if (this.describes(config)) {
      this.stat0 = 0;
      this.stat1 = 0;
    }
  }

  /**
   * Point this cache at a different file.
   *
   * Everything we knew — `opened`, the last written version / fingerprint, and
   * the dirty set — describes the OLD file and is discarded: the next `open()`
   * re-validates the new one from scratch, exactly as a fresh instance would.
   * Skipping that would let a `dirty === null` state tell C++ to trust entries in
   * a file this instance has never validated. A session or `overwrite()` in flight
   * keeps the file it locked; the next call on this instance waits for it.
   */
  public setCachePath(value: string): void {
    const config = this.config;
    const resolved = config.rootPath ? pathResolve(config.rootPath, value) : pathResolve(value);
    if (resolved === config.cachePath) {
      return;
    }
    const next = config.clone();
    next.cachePath = resolved;
    this.config = next;
    // Nothing is known about the new file yet.
    this.opened = false;
    this.written = null;
    this.stat0 = 0;
    this.stat1 = 0;
    this.invalidateAll();
  }

  /** Mark every file dirty. */
  public invalidateAll(): void {
    this.dirty = new AllDirty(++this.dirtyEpoch);
  }

  /** Mark specific files (resolved to relative) as dirty. */
  public invalidate(paths: Iterable<string>): void {
    let dirty = this.dirty;
    const epoch = ++this.dirtyEpoch;
    if (dirty instanceof AllDirty) {
      this.dirty = new AllDirty(epoch); // still everything, now past what an open() or write() in flight checks
      return;
    }
    if (dirty === null) {
      dirty = new Map<string, number>();
      this.dirty = dirty;
    }
    const root = this.config.rootPath;
    for (const p of paths) {
      const rel = root ? toRelativePath(root, p) : p;
      if (rel) {
        dirty.set(rel, epoch);
      }
    }
    if (dirty.size === 0) {
      this.dirty = null;
    }
  }

  /** Whether the cache file on disk may have changed since the last open. */
  public checkCacheFile(): boolean {
    if (!this.opened) {
      return true;
    }
    return cacheStatHash(this.config.cachePathBuf(), this.stat0, this.stat1);
  }

  /** Whether the cache file is exclusively locked (by this instance or another process). */
  public isLocked(): boolean {
    const path = this.config.cachePath;
    return _pathMutexMap?.has(path) === true || cacheIsLocked(path);
  }

  /** Whether the cache should be opened (or re-opened). */
  public get needsOpen(): boolean {
    if (!this.opened || this.dirty !== null) {
      return true;
    }
    const written = this.written;
    if (written === null) {
      return true;
    }
    const config = this.config;
    if (config.version !== written.version) {
      return true;
    }
    const fp = config.fingerprint;
    const lfp = written.fingerprint;
    if (fp !== lfp) {
      if (!fp || !lfp) {
        return true;
      }
      // fingerprint is always exactly 16 bytes — fully unrolled, zero allocations
      if (
        fp[0] !== lfp[0] ||
        fp[1] !== lfp[1] ||
        fp[2] !== lfp[2] ||
        fp[3] !== lfp[3] ||
        fp[4] !== lfp[4] ||
        fp[5] !== lfp[5] ||
        fp[6] !== lfp[6] ||
        fp[7] !== lfp[7] ||
        fp[8] !== lfp[8] ||
        fp[9] !== lfp[9] ||
        fp[10] !== lfp[10] ||
        fp[11] !== lfp[11] ||
        fp[12] !== lfp[12] ||
        fp[13] !== lfp[13] ||
        fp[14] !== lfp[14] ||
        fp[15] !== lfp[15]
      ) {
        return true;
      }
    }
    return false;
  }

  // - Lock / session engine

  /** Open with the configuration as it is now: a change while the open waits or runs applies to the next one. */
  public open(signal: AbortSignal | null | undefined): Promise<FileHashCacheSession> {
    const config = this.config;
    // A free slot comes back as a plain 0, saving the `await` tick; only waitTurn can fail the wait.
    const acquired = this.acquire(config.cachePath, signal, config.lockTimeoutMs);
    if (typeof acquired === "number") {
      return this.doOpen(config, signal, acquired);
    }
    return this.openSlow(config, signal, acquired, false);
  }

  public lock(signal: AbortSignal | null | undefined): Promise<FileHashCacheSession> {
    const config = this.config;
    const acquired = this.acquire(config.cachePath, signal, config.lockTimeoutMs);
    if (typeof acquired === "number") {
      return this.doOpenLockOnly(config, signal, acquired);
    }
    return this.openSlow(config, signal, acquired, true);
  }

  public async openSlow(
    config: CacheConfig,
    signal: AbortSignal | null | undefined,
    acquireP: Promise<number>,
    lockOnly: boolean,
  ): Promise<FileHashCacheSession> {
    const elapsed = await acquireP;
    if (elapsed < 0) {
      return this.makeLockFailedSession(config);
    }
    return lockOnly ? this.doOpenLockOnly(config, signal, elapsed) : this.doOpen(config, signal, elapsed);
  }

  public async overwrite(options?: FileHashCacheWriteOptions | null): Promise<boolean> {
    const config = this.config;
    const sig = options?.signal ?? null;
    const lockTimeoutMs = options?.lockTimeoutMs ?? config.lockTimeoutMs;
    const acquired = this.acquire(config.cachePath, sig, lockTimeoutMs);
    const elapsed = typeof acquired === "number" ? acquired : await acquired;
    if (elapsed < 0) {
      // JS-mutex wait was cancelled or timed out — mirror C++ lockFailed behavior.
      return false;
    }
    try {
      const timeout = deductTimeout(lockTimeoutMs, elapsed);
      return await this.runOverwrite(config, options ?? null, sig, this.newStateBuf(config, timeout), timeout, false);
    } finally {
      this.release();
    }
  }

  /** Shared body for overwrite + lock-only promote-to-write, writing `config` through `sb` (the overwrite's own, or
   *  the lock-only session's holding its fd: `useHeldFd`). Caller has already acquired the JS path mutex (or holds
   *  it via a lock-only session) and is responsible for releasing it. */
  public async runOverwrite(
    config: CacheConfig,
    options: FileHashCacheWriteOptions | null,
    sig: AbortSignal | null | undefined,
    sb: Buffer,
    lockTimeoutMs: number,
    useHeldFd: boolean,
  ): Promise<boolean> {
    if (config.takesDiskList) {
      throw new Error("FileHashCache: files must be set before writing");
    }
    writeConfigSlots(sb, config, lockTimeoutMs);
    if (options) {
      sb.writeDoubleLE(options.payloadValue0 ?? 0, S_PAYLOAD0);
      sb.writeDoubleLE(options.payloadValue1 ?? 0, S_PAYLOAD1);
      sb.writeDoubleLE(options.payloadValue2 ?? 0, S_PAYLOAD2);
      sb.writeDoubleLE(options.payloadValue3 ?? 0, S_PAYLOAD3);
    } else {
      sb.fill(0, S_PAYLOAD0, S_PAYLOAD3 + 8);
    }
    // A full re-hash accounts for every invalidation made before it starts.
    const epoch = this.dirtyEpoch;
    const cancelCb = setupCancel(sb, sig);
    let result: number;
    try {
      result = await cacheWriteNew(
        sb,
        config.cachePathBuf(),
        config.encodedPaths,
        config.rootPathBuf(),
        options?.compressedPayloads ?? null,
        options?.uncompressedPayloads ?? null,
        useHeldFd,
      );
    } finally {
      teardownCancel(sig, cancelCb);
    }
    if (result === 0) {
      this.recordWriteSuccess(config, epoch, sb);
    } else {
      this.forgetStat(config);
    }
    return result === 0;
  }

  public async waitUnlocked(lockTimeoutMs?: number, signal?: AbortSignal | null): Promise<boolean> {
    const config = this.config;
    const timeout = lockTimeoutMs ?? config.lockTimeoutMs;
    // Wait for any in-process holder on this path to release (JS mutex) — don't take the slot.
    const waited = this.waitForSlotFree(config.cachePath, signal, timeout);
    const elapsed = typeof waited === "number" ? waited : await waited;
    if (elapsed < 0) {
      return false;
    }
    const remaining = deductTimeout(timeout, elapsed);
    if (timeout > 0 && remaining === 0) {
      // Whole budget consumed by the JS-mutex wait.
      return false;
    }
    const sb = this.newStateBuf(config, remaining);
    const cancelCb = setupCancel(sb, signal);
    try {
      return await cacheWaitUnlocked(sb, config.cachePathBuf(), remaining);
    } finally {
      teardownCancel(signal, cancelCb);
    }
  }

  /**
   * Drop what an operation that started at invalidation `epoch` re-checked: `checked` (relative paths), or every file
   * when `null`. An invalidation made since it started stays.
   */
  public clearDirty(epoch: number, checked: readonly string[] | null): void {
    const dirty = this.dirty;
    if (dirty === null) {
      return;
    }
    if (dirty instanceof AllDirty) {
      if (checked === null && dirty.epoch <= epoch) {
        this.dirty = null;
      }
      return;
    }
    if (checked === null) {
      for (const [p, e] of dirty) {
        if (e <= epoch) {
          dirty.delete(p);
        }
      }
    } else {
      for (const p of checked) {
        if ((dirty.get(p) ?? Infinity) <= epoch) {
          dirty.delete(p);
        }
      }
    }
    if (dirty.size === 0) {
      this.dirty = null;
    }
  }

  /**
   * Record clean state after a successful write of `written` through `sb`. `epoch`: the invalidation number a write
   * that re-checked every file started at, its dirty state cleared ({@link clearDirty}); `null` for a session's write,
   * whose open already cleared what it checked.
   */
  public recordWriteSuccess(written: CacheConfig, epoch: number | null, sb: Buffer): void {
    if (!this.describes(written)) {
      return;
    }
    this.opened = true;
    this.written = written;
    this.takeStat(sb);
    if (epoch !== null) {
      this.clearDirty(epoch, null);
    }
  }

  /** Called by a session on close: the active one releases the mutex it holds; a lockFailed one holds nothing. */
  public clearSession(session: FileHashCacheSession): void {
    if (this.activeSession === session) {
      this.activeSession = null;
      this.release();
    }
  }

  /**
   * Build a synthetic lockFailed session without calling C++, when the JS-mutex wait was cancelled or timed out. Like
   * every lockFailed session it holds nothing and changes nothing: the active session, if any, stays.
   */
  public makeLockFailedSession(config: CacheConfig): FileHashCacheSession {
    const sb = this.newStateBuf(config, config.lockTimeoutMs);
    sb.writeUInt32LE(5, S_STATUS); // 5 = LOCK_FAILED in STATUS_MAP
    return new FileHashCacheSession(bufferAlloc(HEADER_SIZE), sb, config, this);
  }

  /**
   * Wait until the path slot is free, **without taking it**.
   *
   * Returns a plain number when the answer is known synchronously:
   *   - `0`  when the slot is already free (no wait happened),
   *   - `-1` when we can fail immediately (already-aborted signal, or
   *          `lockTimeoutMs === 0` while contended).
   * Otherwise returns a Promise resolving to the elapsed wait time in ms (≥ 0)
   * or `-1` on cancellation/timeout.
   *
   * The sync split lets the common "slot free" case avoid an `async` method's
   * microtask + Promise allocation entirely.
   */
  public waitForSlotFree(
    key: string,
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
  ): number | Promise<number> {
    const map = _pathMutexMap;
    if (map === undefined) {
      return 0;
    }
    if (!map.has(key)) {
      return 0;
    }
    if (lockTimeoutMs === 0 || signal?.aborted) {
      return -1;
    }
    return this.waitTurn(map, key, signal, lockTimeoutMs, false);
  }

  /**
   * Take the module-level path mutex for `key`: only while this instance holds no entry and nobody holds `key`.
   * Not `async`: the free case returns `0` synchronously (no microtask, `busy` true before any await). Otherwise
   * {@link waitTurn}'s elapsed ms, or `-1` on cancellation or timeout, never a throw (the caller reports lockFailed).
   */
  public acquire(key: string, signal: AbortSignal | null | undefined, lockTimeoutMs: number): number | Promise<number> {
    const map = _pathMutexMap ?? (_pathMutexMap = new Map());
    // Fast path: free slot, grab synchronously with ZERO allocations.
    // The map value stays `null` until a waiter promotes it to a real slot.
    if (this.held.path === null && !map.has(key)) {
      map.set(key, null);
      this.held.path = key;
      this.watcher?.pause(); // buffer watcher events for the whole locked window
      return 0;
    }
    // Slow path delegated to an async helper so the fast path stays sync.
    return this.waitTurn(map, key, signal, lockTimeoutMs, true);
  }

  /**
   * Wait until nobody holds `key` (elapsed ms, `-1` on abort or timeout); with `take`, first until this instance's
   * own entry is released (another instance taking that file next never holds this call up), then take `key`.
   */
  public async waitTurn(
    map: Map<string, PathMutexSlot | null>,
    key: string,
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    take: boolean,
  ): Promise<number> {
    const start = performance.now();
    while (true) {
      if (signal?.aborted) {
        return -1;
      }
      const inTheWay = take ? (this.held.path ?? key) : key;
      const slot = map.get(inTheWay);
      if (slot === undefined) {
        // Nothing in the way: this instance holds nothing (its entry is always in the map) and `key` is free.
        if (take) {
          map.set(key, null);
          this.held.path = key;
          this.watcher?.pause(); // buffer watcher events for the whole locked window
        }
        return performance.now() - start;
      }
      if (!signal && lockTimeoutMs < 0) {
        await lazySlotPromise(map, inTheWay, slot); // the slot promise never rejects
        continue;
      }
      const remaining = lockTimeoutMs < 0 ? -1 : lockTimeoutMs - (performance.now() - start);
      if (lockTimeoutMs >= 0 && remaining <= 0) {
        return -1; // before lazySlotPromise: a try-once call allocates no slot nobody awaits
      }
      if (!(await raceRelease(lazySlotPromise(map, inTheWay, slot), signal, remaining))) {
        return -1;
      }
    }
  }

  /** Release the module-level path mutex (no-op if we don't hold it). */
  public release(): void {
    const held = this.held;
    const key = held.path;
    if (key === null) {
      return;
    }
    held.path = null;
    releasePathSlot(key);
    // Lock fully released — resume the watcher and flush anything buffered while
    // locked (paired 1:1 with the pause on slot acquire).
    this.watcher?.resume();
  }

  /**
   * Run the open path on a worker thread for `config`, returning the resulting session.
   * Caller has already acquired the JS slot via {@link acquire}. On throw we
   * release both the OS lock (via cacheClose, which is a no-op if cacheOpen
   * never grabbed it) and the JS slot.
   */
  public async doOpen(
    config: CacheConfig,
    signal: AbortSignal | null | undefined,
    elapsedWaitMs: number,
  ): Promise<FileHashCacheSession> {
    let dataBuf: Buffer;
    const sb = this.newStateBuf(config, deductTimeout(config.lockTimeoutMs, elapsedWaitMs));
    try {
      // Only while a watcher vouches for the rest, C++ stats just the dirty paths: none for `null`, a Map's keys;
      // otherwise (no such watcher, `AllDirty`) dirtyBuf stays null: stat everything.
      let dirtyBuf: Buffer | null = null;
      let dirtyCount = 0;
      const dirty = this.dirty;
      const epoch = this.dirtyEpoch;
      let checked: string[] | null = null; // null: every file (none dirty before it are left)
      const watcher = this.watchBaseline;
      if (watcher !== null && !watcher.closed) {
        if (dirty === null) {
          dirtyBuf = emptyBuf();
        } else if (!(dirty instanceof AllDirty)) {
          checked = Array.from(dirty.keys());
          dirtyBuf = encodeNormalizedPaths(checked);
          dirtyCount = checked.length;
        }
      }

      // Reuse is said, never inferred from an empty list.
      const reuse = config.takesDiskList;
      sb.writeUInt32LE(reuse ? FLAG_REUSE_LIST : 0, S_FLAGS);
      const cachePathBuf = config.cachePathBuf();
      const openedAtMs = Date.now();
      if (signal) {
        // Race path: attach abort listener; tear it down via try/finally so an
        // abort during the C++ work cannot leak the listener.
        const cancelCb = setupCancel(sb, signal);
        try {
          dataBuf = await cacheOpen(sb, cachePathBuf, config.encodedPaths, config.rootPathBuf(), dirtyBuf, dirtyCount);
        } finally {
          teardownCancel(signal, cancelCb);
        }
      } else {
        // Hot path: no signal, no listener to tear down, and the buffer's cancel flag is still clear.
        dataBuf = await cacheOpen(sb, cachePathBuf, config.encodedPaths, config.rootPathBuf(), dirtyBuf, dirtyCount);
      }

      // From here only `config` describes what was opened. Reuse-from-disk opened the disk's list: the session's,
      // and the cache's too while it still takes the disk's list of this file under the same root.
      let opened = config;
      if (reuse) {
        const diskFc = dataBuf.readUInt32LE(H_FILE_COUNT);
        if (diskFc > 0) {
          const paths = extractEncodedPaths(dataBuf, diskFc);
          opened = config.clone();
          opened.encodedPaths = paths;
          opened.fileCount = diskFc;
          const now = this.config;
          if (now.takesDiskList && now.rootPath === config.rootPath && this.describes(config)) {
            let adopted = opened;
            if (now !== config) {
              adopted = now.clone();
              adopted.encodedPaths = paths;
              adopted.fileCount = diskFc;
            }
            this.config = adopted;
            // An active watch() started before this first open had an empty set;
            // now that we've adopted the disk file list, push it to the watcher.
            this.onFilesChanged?.();
          }
        }
      }

      const session = new FileHashCacheSession(dataBuf, sb, opened, this, openedAtMs);
      const status = session.status;
      if (status === "lockFailed") {
        this.release(); // it holds no lock: nothing for the mutex to guard
      } else {
        this.activeSession = session;
        this.held.stateBuf = sb;
      }

      if (status !== "lockFailed" && this.describes(config)) {
        this.clearDirty(epoch, checked); // a lockFailed open statted nothing
        this.opened = true;
        this.takeStat(sb);
        if (status === "upToDate") {
          this.written = opened;
        }
      }

      if (status === "upToDate") {
        if (config.touchOnUse) {
          // A hit IS a use. Not awaited — the stamp is advisory, so it must not
          // cost the hit path a syscall's latency; a read-only cache dir just
          // keeps its old timestamp.
          const now = Date.now() / 1000;
          promises.utimes(config.cachePath, now, now).catch(noopCatch);
        }
      }

      return session;
    } catch (e) {
      // If cacheOpen acquired the OS lock but a later sync step threw, release
      // the held fd. cacheClose is a no-op when fileHandle is still invalid.
      cacheClose(sb);
      this.release();
      throw e;
    }
  }

  /**
   * Lock-only open: acquire the OS lock without reading or parsing the file.
   * Mirrors {@link doOpen}'s try/finally lock release pattern but skips the
   * stat loop and dataBuf — the session carries no cache data.
   */
  public async doOpenLockOnly(
    config: CacheConfig,
    signal: AbortSignal | null | undefined,
    elapsedWaitMs: number,
  ): Promise<FileHashCacheSession> {
    const sb = this.newStateBuf(config, deductTimeout(config.lockTimeoutMs, elapsedWaitMs));
    try {
      if (signal) {
        const cancelCb = setupCancel(sb, signal);
        try {
          await cacheOpenLockOnly(sb, config.cachePathBuf());
        } finally {
          teardownCancel(signal, cancelCb);
        }
      } else {
        await cacheOpenLockOnly(sb, config.cachePathBuf());
      }

      const session = new FileHashCacheSession(null, sb, config, this);
      if (session.status === "lockFailed") {
        this.release(); // it holds no lock: nothing for the mutex to guard
      } else {
        this.activeSession = session;
        this.held.stateBuf = sb;
      }
      return session;
    } catch (e) {
      cacheClose(sb);
      this.release();
      throw e;
    }
  }
}

/** Write `config`'s slots and the lock timeout C++ reads into a state buffer. */
function writeConfigSlots(sb: Buffer, config: CacheConfig, lockTimeoutMs: number): void {
  const fp = config.fingerprint;
  if (fp) {
    sb.set(fp, S_FINGERPRINT);
  } else {
    sb.fill(0, S_FINGERPRINT, S_FINGERPRINT + 16);
  }
  sb.writeUInt32LE(config.version, S_VERSION);
  sb.writeInt32LE(lockTimeoutMs, S_LOCK_TIMEOUT);
  sb.writeUInt32LE(config.fileCount, S_FILE_COUNT);
}

/** `true` once `released` resolves, `false` if `signal` aborts or `remainingMs` (when >= 0) passes first. */
function raceRelease(
  released: Promise<void>,
  signal: AbortSignal | null | undefined,
  remainingMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (ok: boolean): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = (): void => done(false);
    signal?.addEventListener("abort", onAbort);
    if (remainingMs >= 0) {
      timer = setTimeout(onAbort, remainingMs);
    }
    void released.then(() => done(true));
  });
}

/**
 * Subtract elapsed JS-mutex wait time from a `lockTimeoutMs` budget.
 * Returns `-1` (forever) and `0` (try-once) unchanged. Otherwise returns
 * `max(0, floor(lockTimeoutMs - elapsed))` as an integer.
 */
function deductTimeout(lockTimeoutMs: number, elapsedMs: number): number {
  if (lockTimeoutMs <= 0) {
    return lockTimeoutMs;
  }
  const remaining = lockTimeoutMs - elapsedMs;
  return remaining > 0 ? Math.floor(remaining) : 0;
}

/**
 * `FAST_FS_HASH_RACY_TICK_MS` as each operation's state buffer carries it ({@link S_RACY_TICK_MS}): the timestamp tick
 * of the racily-clean rule in ms (0 turns it off), or -1 for the default (20 ms, 2 s on whole-second volumes). Read per
 * operation from this thread's `process.env`.
 */
function racyTickMs(): number {
  const raw = process.env.FAST_FS_HASH_RACY_TICK_MS;
  if (raw === undefined || !/^\d{1,7}$/.test(raw)) {
    return -1; // unset, or not plain digits (" ", "1e3", "0x10"): the default
  }
  const ms = Number(raw);
  return ms <= 3_600_000 ? ms : -1;
}
