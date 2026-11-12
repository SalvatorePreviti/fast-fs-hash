/**
 * FileHashCacheInternal — the shared state + lock/open/write engine backing
 * {@link FileHashCache}. Not part of the public entry; the façade validates and
 * hides it, while it and {@link FileHashCacheSession} read/mutate it directly.
 *
 * @module
 * @internal
 */

import { utimes } from "node:fs/promises";

import {
  H_FILE_COUNT,
  HEADER_SIZE,
  S_CACHE_STAT0,
  S_CACHE_STAT1,
  S_CANCEL_FLAG,
  S_FILE_COUNT,
  S_FILE_HANDLE,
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
import { bufferAlloc } from "./functions";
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

/**
 * @internal Every tracked file dirty. A fresh instance per invalidation (invalidateAll() or invalidate()): an
 * open() or write() in flight clears an AllDirty only if it is still the instance it snapshotted.
 */
export class AllDirty {
  /** The brand that keeps a Set from typing as one. */
  public readonly all = true;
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
  /** Resolved cache file path. Settable — see {@link setCachePath}. */
  public cachePath: string;
  /** Stamp mtime on a hit, making it a last-used time (see the option's docs). */
  public touchOnUse: boolean;
  /** Shared JS ↔ C++ communication buffer: fixed-size config + results, nothing
   *  variable-length. Allocated once and never replaced. */
  public readonly stateBuf: Buffer;
  /** cachePath pre-encoded as a NUL-terminated UTF-8 buffer, passed zero-copy to
   *  C++ alongside `stateBuf` (same treatment as {@link rootPathBuf}). Filled
   *  lazily by {@link getCachePathBuf}, nulled on change. */
  public cachePathBuf: Buffer | null = null;

  public rootPath: string;
  /** rootPath pre-encoded as a NUL-terminated UTF-8 buffer, passed zero-copy to
   *  C++ (like `encodedPaths`). Filled lazily by {@link getRootPathBuf} on first
   *  use, nulled on rootPath change — coalesces repeated changes into one encode. */
  public rootPathBuf: Buffer | null = null;
  public version: number;
  public fingerprint: Uint8Array | null;
  public lockTimeoutMs: number;

  /** NUL-separated encoded paths (relative) for C++. Source of truth for file identity. */
  public encodedPaths: Buffer = emptyBuf();
  public fileCount: number = 0;
  /** Paths the last `files` assignment resolved outside `rootPath` and dropped
   *  (see {@link FileHashCache.filesOutsideRoot}). */
  public outsideRoot: readonly string[] = NO_FILES;
  /** Absolute paths — lazily populated from `encodedPaths` + `rootPath`. */
  public absoluteFiles: readonly string[] | null = null;
  /** `true` when constructed/configured WITHOUT a file list (reuse-from-disk).
   *  Distinguishes an explicit empty list (writable) from reuse mode with no
   *  adopted files yet (write must throw). Since `absoluteFiles` is now lazy,
   *  it can no longer serve as that marker. */
  public reuseMode: boolean;

  /**
   * Dirty-tracking state, merged into a single field:
   *  - `AllDirty` — everything dirty (initial state, after `files` reset, etc.)
   *  - `null`   — nothing dirty (clean; written or opened-upToDate)
   *  - `Set`    — specific relative paths dirty; always non-empty by invariant
   *               (we normalize empty sets back to `null`).
   */
  public dirty: Set<string> | AllDirty | null = new AllDirty();

  /** Whether open() has ever been called successfully. */
  public opened: boolean = false;
  /** Version that was last successfully written/opened as upToDate. */
  public lastWrittenVersion: number = -1;
  /** Fingerprint that was last successfully written/opened as upToDate (null = none). */
  public lastWrittenFingerprint: Uint8Array | null = null;

  /** Set by an active watch() so configure({ files }) keeps the watched set in sync. */
  public onFilesChanged: (() => void) | null = null;
  /** The watcher from an active watch(), if any (guards against double-watching). */
  public watcher: Watcher | null = null;

  public activeSession: FileHashCacheSession | null = null;
  /** `true` while THIS instance owns the entry in `_pathMutexMap` for `cachePath`. */
  public holdsSlot: boolean = false;
  /**
   * `true` while the stateBuf's version/fileCount/lockTimeout/fingerprint slots
   * already match the current config and the last lockTimeoutMs we passed to C++.
   * Setters that mutate these fields flip it to `false`. The next call to
   * {@link syncStateBuf} only needs to write when this is `false`.
   */
  public sbInSync: boolean = false;
  /** lockTimeoutMs value last written to stateBuf — separate from `lockTimeoutMs`
   *  because callers may pass a deducted timeout that differs from the configured one. */
  public sbLastLockTimeoutMs: number = 0;

  /** Normalizes and encodes file paths immediately (no I/O). */
  public constructor(cache: FileHashCache, options: FileHashCacheOptions) {
    this.cache = cache;
    const { cachePath, files, rootPath: rootPathOpt, version, fingerprint, lockTimeoutMs } = options;
    this.touchOnUse = options.touchOnUse === true;
    const rootPath = rootPathOpt ?? null;
    this.version = (version ?? 0) >>> 0;
    this.lockTimeoutMs = lockTimeoutMs ?? -1;
    this.fingerprint = validateFingerprint(fingerprint);

    let resolvedCachePath: string;
    if (files) {
      const root = resolveRoot(null, files, rootPath);
      this.rootPath = root;
      resolvedCachePath = pathResolve(root, cachePath);
      // Don't build absolute paths eagerly — the `files` getter reconstructs
      // them lazily from encodedPaths. The common flow (set files → open →
      // never read .files) skips this N-string allocation entirely.
      this.reuseMode = false;
      encodeFilesInto(this, root, files);
    } else {
      if (!rootPath) {
        this.rootPath = "";
        resolvedCachePath = pathResolve(cachePath);
      } else {
        const root = resolveDir(rootPath);
        this.rootPath = root;
        resolvedCachePath = pathResolve(root, cachePath);
      }
      this.reuseMode = true;
    }

    const sb = bufferAlloc(STATE_HEADER_SIZE);
    sb.writeInt32LE(-1, S_FILE_HANDLE); // no fd held
    this.stateBuf = sb;
    this.cachePath = resolvedCachePath;
  }

  /** Return `cachePathBuf`, encoding it on first use after construction/change. */
  public getCachePathBuf(): Buffer {
    return (this.cachePathBuf ??= encodeRootPath(this.cachePath));
  }

  /**
   * Point this cache at a different file.
   *
   * Everything we knew — `opened`, the last written version / fingerprint, and
   * the dirty set — describes the OLD file and is discarded: the next `open()`
   * re-validates the new one from scratch, exactly as a fresh instance would.
   * Skipping that would let a `dirty === null` state tell C++ to trust entries in
   * a file this instance has never validated.
   *
   * Rejected while a session or `overwrite()` is in flight — that would swap the
   * path out from under an fd C++ still holds.
   *
   * @returns `true` if the path actually changed.
   */
  public setCachePath(value: string): boolean {
    const resolved = this.rootPath ? pathResolve(this.rootPath, value) : pathResolve(value);
    if (resolved === this.cachePath) {
      return false;
    }
    if (this.activeSession !== null || this.holdsSlot) {
      throw new Error("FileHashCache: cachePath cannot be changed while a session is open or a write is in progress");
    }
    this.cachePath = resolved;
    this.cachePathBuf = null;
    // Nothing is known about the new file yet.
    this.opened = false;
    this.lastWrittenVersion = -1;
    this.lastWrittenFingerprint = null;
    this.dirty = new AllDirty();
    return true;
  }

  /** Return `rootPathBuf`, encoding it on first use after construction/change. */
  public getRootPathBuf(): Buffer {
    return (this.rootPathBuf ??= encodeRootPath(this.rootPath));
  }

  /** Current file list as absolute resolved paths, or `null` in reuse mode with
   *  nothing adopted yet. Lazily decoded — no allocation until first access. */
  public getFiles(): readonly string[] | null {
    let f = this.absoluteFiles;
    if (!f) {
      if (this.fileCount === 0) {
        // Reuse mode → null; explicit empty file list → empty array.
        return this.reuseMode ? null : EMPTY_FILES;
      }
      f = toAbsolutePaths(this.rootPath, decodeEncodedPaths(this.encodedPaths, this.fileCount));
      this.absoluteFiles = f;
    }
    return f;
  }

  /** Mark specific files (resolved to relative) as dirty. */
  public invalidate(paths: Iterable<string>): void {
    let dirty = this.dirty;
    if (dirty instanceof AllDirty) {
      this.dirty = new AllDirty(); // still everything, but not the instance an open() or write() in flight snapshotted
      return;
    }
    if (dirty === null) {
      dirty = new Set<string>();
      this.dirty = dirty;
    }
    const root = this.rootPath;
    for (const p of paths) {
      const rel = root ? toRelativePath(root, p) : p;
      if (rel) {
        dirty.add(rel);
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
    return cacheStatHash(this.stateBuf, this.getCachePathBuf());
  }

  /** Whether the cache file is exclusively locked (by this instance or another process). */
  public isLocked(): boolean {
    const path = this.cachePath;
    return _pathMutexMap?.has(path) === true || cacheIsLocked(path);
  }

  /** Whether the cache should be opened (or re-opened). */
  public get needsOpen(): boolean {
    if (!this.opened) {
      return true;
    }
    if (this.dirty !== null) {
      return true;
    }
    if (this.version !== this.lastWrittenVersion) {
      return true;
    }
    const fp = this.fingerprint;
    const lfp = this.lastWrittenFingerprint;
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

  public open(signal: AbortSignal | null | undefined): Promise<FileHashCacheSession> {
    const lockTimeoutMs = this.lockTimeoutMs;
    // Fast path: acquire returns a plain number (0) when the slot is free,
    // saving the `await` microtask tick. The sync path never returns -1 —
    // only acquireSlow can fail the wait. See acquire for details.
    const acquired = this.acquire(signal, lockTimeoutMs);
    if (typeof acquired === "number") {
      return this.doOpen(signal, lockTimeoutMs, acquired);
    }
    return this.openSlow(signal, lockTimeoutMs, acquired, false);
  }

  public lock(signal: AbortSignal | null | undefined): Promise<FileHashCacheSession> {
    const lockTimeoutMs = this.lockTimeoutMs;
    const acquired = this.acquire(signal, lockTimeoutMs);
    if (typeof acquired === "number") {
      return this.doOpenLockOnly(signal, lockTimeoutMs, acquired);
    }
    return this.openSlow(signal, lockTimeoutMs, acquired, true);
  }

  public async openSlow(
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    acquireP: Promise<number>,
    lockOnly: boolean,
  ): Promise<FileHashCacheSession> {
    const elapsed = await acquireP;
    if (elapsed < 0) {
      this.detachActiveSession();
      return this.makeLockFailedSession();
    }
    return lockOnly ? this.doOpenLockOnly(signal, lockTimeoutMs, elapsed) : this.doOpen(signal, lockTimeoutMs, elapsed);
  }

  public async overwrite(options?: FileHashCacheWriteOptions | null): Promise<boolean> {
    const sig = options?.signal ?? null;
    const lockTimeoutMs = options?.lockTimeoutMs ?? this.lockTimeoutMs;
    const acquired = this.acquire(sig, lockTimeoutMs);
    const elapsed = typeof acquired === "number" ? acquired : await acquired;
    if (elapsed < 0) {
      // JS-mutex wait was cancelled or timed out — mirror C++ lockFailed behavior.
      return false;
    }
    try {
      this.detachActiveSession();
      return await this.runOverwrite(options ?? null, sig, deductTimeout(lockTimeoutMs, elapsed), false);
    } finally {
      this.release();
    }
  }

  /** Shared body for overwrite + lock-only promote-to-write. Caller has already
   *  acquired the JS path mutex (or holds it via a lock-only session) and is
   *  responsible for releasing it. */
  public async runOverwrite(
    options: FileHashCacheWriteOptions | null,
    sig: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    useHeldFd: boolean,
  ): Promise<boolean> {
    if (this.reuseMode && this.fileCount === 0) {
      throw new Error("FileHashCache: files must be set before writing");
    }
    const sb = this.stateBuf;
    this.syncStateBuf(lockTimeoutMs);
    if (options) {
      sb.writeDoubleLE(options.payloadValue0 ?? 0, S_PAYLOAD0);
      sb.writeDoubleLE(options.payloadValue1 ?? 0, S_PAYLOAD1);
      sb.writeDoubleLE(options.payloadValue2 ?? 0, S_PAYLOAD2);
      sb.writeDoubleLE(options.payloadValue3 ?? 0, S_PAYLOAD3);
    } else {
      sb.fill(0, S_PAYLOAD0, S_PAYLOAD3 + 8);
    }
    // A full re-hash accounts for everything currently dirty; snapshot it so a
    // manual invalidate() during the async write is preserved, not blanket-cleared.
    const dirty = this.dirty;
    const processed: readonly string[] | AllDirty | null =
      dirty === null || dirty instanceof AllDirty ? dirty : Array.from(dirty);
    const cancelCb = setupCancel(sb, sig);
    let result: number;
    try {
      result = await cacheWriteNew(
        sb,
        this.getCachePathBuf(),
        this.encodedPaths,
        this.getRootPathBuf(),
        options?.compressedPayloads ?? null,
        options?.uncompressedPayloads ?? null,
        useHeldFd,
      );
    } finally {
      teardownCancel(sig, cancelCb);
    }
    if (result === 0) {
      this.recordWriteSuccess(processed);
    }
    return result === 0;
  }

  public async waitUnlocked(lockTimeoutMs?: number, signal?: AbortSignal | null): Promise<boolean> {
    const timeout = lockTimeoutMs ?? this.lockTimeoutMs;
    // Wait for any in-process holder on this path to release (JS mutex) — don't take the slot.
    const waited = this.waitForSlotFree(signal, timeout);
    const elapsed = typeof waited === "number" ? waited : await waited;
    if (elapsed < 0) {
      return false;
    }
    const remaining = deductTimeout(timeout, elapsed);
    if (timeout > 0 && remaining === 0) {
      // Whole budget consumed by the JS-mutex wait.
      return false;
    }
    const sb = this.stateBuf;
    const cancelCb = setupCancel(sb, signal);
    try {
      return await cacheWaitUnlocked(sb, this.getCachePathBuf(), remaining);
    } finally {
      teardownCancel(signal, cancelCb);
    }
  }

  /** Drop `processed` from the dirty set, collapsing to `null` once it empties. */
  public clearDirtyEntries(dirty: Set<string>, processed: Iterable<string>): void {
    for (const p of processed) {
      dirty.delete(p);
    }
    this.dirty = dirty.size === 0 ? null : dirty;
  }

  /**
   * Record clean state after a successful write. `processed` is the dirty
   * snapshot this write actually accounted for; anything invalidated *after* the
   * snapshot (e.g. a manual `invalidate()` during the async write) is preserved
   * so it isn't silently dropped:
   *   - `null`  → clear nothing (a session write already cleared its set at `open`);
   *   - an `AllDirty` → clear everything (a full re-hash of every file), unless invalidated again since;
   *   - paths   → clear exactly those, keeping anything invalidated since.
   */
  public recordWriteSuccess(processed: readonly string[] | AllDirty | null): void {
    this.opened = true;
    this.lastWrittenVersion = this.version;
    this.lastWrittenFingerprint = this.fingerprint;
    const dirty = this.dirty;
    if (processed instanceof AllDirty) {
      if (dirty === processed) {
        this.dirty = null;
      }
    } else if (processed !== null) {
      if (dirty !== null && !(dirty instanceof AllDirty)) {
        this.clearDirtyEntries(dirty, processed);
      }
    }
  }

  /** Called by a session on close to clear the active session and release the mutex. */
  public clearSession(session: FileHashCacheSession): void {
    if (this.activeSession === session) {
      this.activeSession = null;
      this.release();
    }
  }

  /**
   * Write configuration fields into the stateBuf before a C++ call.
   * `lockTimeoutMs` is always passed explicitly by the caller — typically
   * an already-deducted timeout after waiting on the JS mutex.
   *
   * Hot path: when nothing about the cache config changed since the last
   * sync (and the previously-written lockTimeoutMs is still correct), this
   * is a single comparison and an early return — no buffer writes at all.
   */
  public syncStateBuf(lockTimeoutMs: number): void {
    const sb = this.stateBuf;
    if (this.sbInSync) {
      // Config slots are already correct — only refresh lockTimeoutMs.
      this.syncLockTimeout(lockTimeoutMs);
      return;
    }
    const fp = this.fingerprint;
    sb.writeUInt32LE(this.version, S_VERSION);
    sb.writeInt32LE(lockTimeoutMs, S_LOCK_TIMEOUT);
    sb.writeUInt32LE(this.fileCount, S_FILE_COUNT);
    if (fp) {
      sb.set(fp, S_FINGERPRINT);
    } else {
      sb.fill(0, S_FINGERPRINT, S_FINGERPRINT + 16);
    }
    this.sbLastLockTimeoutMs = lockTimeoutMs;
    this.sbInSync = true;
  }

  /** Write lockTimeoutMs into stateBuf only when it differs from the last-synced
   *  value. Shared by {@link syncStateBuf}'s hot path and the lock-only open. */
  public syncLockTimeout(lockTimeoutMs: number): void {
    if (this.sbLastLockTimeoutMs !== lockTimeoutMs) {
      this.stateBuf.writeInt32LE(lockTimeoutMs, S_LOCK_TIMEOUT);
      this.sbLastLockTimeoutMs = lockTimeoutMs;
    }
  }

  /** Detach (and close) the previously installed session without releasing the JS slot. */
  public detachActiveSession(): void {
    const prev = this.activeSession;
    if (prev) {
      // Clear before closing so clearSession's identity check fails and release() is not called.
      this.activeSession = null;
      prev.close();
    }
  }

  /**
   * Build a synthetic lockFailed session without calling C++.
   * Used when the JS-mutex wait was cancelled or timed out.
   */
  public makeLockFailedSession(): FileHashCacheSession {
    const sb = this.stateBuf;
    sb.writeUInt32LE(5, S_STATUS); // 5 = LOCK_FAILED in STATUS_MAP
    sb.writeInt32LE(-1, S_FILE_HANDLE);
    sb.writeDoubleLE(0, S_CACHE_STAT0);
    sb.writeDoubleLE(0, S_CACHE_STAT1);
    const dataBuf = bufferAlloc(HEADER_SIZE);
    const session = new FileHashCacheSession(dataBuf, sb, this.rootPath, this.lockTimeoutMs, this);
    this.activeSession = session;
    return session;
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
  public waitForSlotFree(signal: AbortSignal | null | undefined, lockTimeoutMs: number): number | Promise<number> {
    const map = _pathMutexMap;
    if (map === undefined) {
      return 0;
    }
    const key = this.cachePath;
    if (!map.has(key)) {
      return 0;
    }
    if (lockTimeoutMs === 0 || signal?.aborted) {
      return -1;
    }
    return this.waitForSlotFreeSlow(signal, lockTimeoutMs, map, key);
  }

  /**
   * Slow path for {@link waitForSlotFree}: actually waits for the holder to release.
   *
   * Hot path optimizations:
   *  - No signal AND no finite timeout (the default `lockTimeoutMs = -1`): plain
   *    `await prev` in a tight loop. No race promise, no closures, no setTimeout,
   *    no `performance.now()`, no abort listener. The prev promise is provably
   *    never rejected, so single-arg `.then` is unnecessary too.
   *  - Race path (signal and/or finite timeout): the resolver-shuttle closures
   *    are allocated once per call, the abort listener is attached once, and
   *    only the per-iteration race promise + optional setTimeout are recreated.
   */
  public async waitForSlotFreeSlow(
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    map: Map<string, PathMutexSlot | null>,
    key: string,
  ): Promise<number> {
    // Fastest contended path: no signal AND no finite timeout. Tight `await prev`
    // loop with zero allocations beyond what `await` itself needs.
    // The slot promise is provably never rejected (see release), so the bare
    // `await` here cannot throw.
    if (!signal && lockTimeoutMs < 0) {
      while (true) {
        const cur = map.get(key);
        if (cur === undefined) {
          return 0;
        }
        await lazySlotPromise(map, key, cur);
      }
    }

    // Race path: with signal and/or finite timeout.
    // Hoist the resolver-shuttle and its handlers so they are allocated exactly
    // once per call, regardless of how many iterations the wait takes.
    const start = performance.now();
    let remaining = lockTimeoutMs; // > 0, or < 0 when paired with a signal
    let resolver: ((ok: boolean) => void) | null = null;
    const onPrev = (): void => {
      const r = resolver;
      if (r !== null) {
        resolver = null;
        r(true);
      }
    };
    const onCancel = (): void => {
      const r = resolver;
      if (r !== null) {
        resolver = null;
        r(false);
      }
    };
    if (signal) {
      signal.addEventListener("abort", onCancel);
    }
    try {
      while (true) {
        // Re-check abort each iteration: it may have fired in the synchronous
        // window between `resolver = null` and the next race-promise setup.
        if (signal?.aborted) {
          return -1;
        }
        // We store either `null` (no waiters yet) or a slot in the map, never
        // undefined — so `get()` returning undefined unambiguously means "absent".
        const cur = map.get(key);
        if (cur === undefined) {
          return performance.now() - start;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ok = await new Promise<boolean>((resolve) => {
          resolver = resolve;
          // slot promise never rejects, so single-arg .then is sufficient.
          lazySlotPromise(map, key, cur ?? null).then(onPrev);
          if (remaining > 0) {
            timer = setTimeout(onCancel, remaining);
          }
        });
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        if (!ok) {
          return -1;
        }
        // Holder released. Refresh the remaining budget; another waiter
        // may have grabbed the slot in the meantime.
        if (lockTimeoutMs > 0) {
          remaining = lockTimeoutMs - (performance.now() - start);
          if (remaining <= 0) {
            return -1;
          }
        }
      }
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onCancel);
      }
    }
  }

  /**
   * Acquire the module-level path mutex.
   *
   * Fast path: if the slot is free, grab it synchronously and return `0`
   * (so `busy` is true before any await). NOT marked `async` so that the
   * fast path returns a plain number — avoids microtask + Promise wrapping
   * that hurt the "no change" benchmark. The map entry is set to `null`
   * (no allocation) — only contention promotes it to a real `PathMutexSlot`.
   *
   * Slow path: wait for the current holder via {@link waitForSlotFree}, then
   * grab the slot. Returns the elapsed wait time in ms, or `-1` on cancellation
   * / timeout (no slot was taken).
   *
   * Cancellation and timeout never throw — they return `-1` so the caller can
   * synthesize a `lockFailed` result, mirroring the C++ side.
   */
  public acquire(signal: AbortSignal | null | undefined, lockTimeoutMs: number): number | Promise<number> {
    const key = this.cachePath;
    const map = _pathMutexMap ?? (_pathMutexMap = new Map());
    // Fast path: free slot, grab synchronously with ZERO allocations.
    // The map value stays `null` until a waiter promotes it to a real slot.
    if (!map.has(key)) {
      map.set(key, null);
      this.holdsSlot = true;
      this.watcher?.pause(); // buffer watcher events for the whole locked window
      return 0;
    }
    // Slow path delegated to an async helper so the fast path stays sync.
    return this.acquireSlow(signal, lockTimeoutMs, map, key);
  }

  public async acquireSlow(
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    map: Map<string, PathMutexSlot | null>,
    key: string,
  ): Promise<number> {
    let totalElapsed = 0;
    let remaining = lockTimeoutMs;
    while (true) {
      const w = this.waitForSlotFree(signal, remaining);
      const waited = typeof w === "number" ? w : await w;
      if (waited < 0) {
        return -1;
      }
      totalElapsed += waited;
      if (!map.has(key)) {
        map.set(key, null);
        this.holdsSlot = true;
        this.watcher?.pause(); // buffer watcher events for the whole locked window
        return totalElapsed;
      }
      // Another waiter grabbed it first — keep waiting with the remaining budget.
      // (lockTimeoutMs === 0 is impossible here: waitForSlotFree returns -1 immediately
      // for that case, so we'd have bailed at the `waited < 0` check above.)
      if (lockTimeoutMs > 0) {
        remaining = lockTimeoutMs - totalElapsed;
        if (remaining <= 0) {
          return -1;
        }
      }
    }
  }

  /** Release the module-level path mutex (no-op if we don't hold it). */
  public release(): void {
    if (!this.holdsSlot) {
      return;
    }
    this.holdsSlot = false;
    const map = _pathMutexMap;
    if (map !== undefined) {
      const key = this.cachePath;
      const slot = map.get(key);
      map.delete(key);
      // If a waiter promoted the entry to a real slot, resolve its promise.
      if (slot !== undefined && slot !== null) {
        slot.r();
      }
    }
    // Lock fully released — resume the watcher and flush anything buffered while
    // locked (paired 1:1 with the pause on slot acquire).
    this.watcher?.resume();
  }

  /**
   * Run the open path on a worker thread, returning the resulting session.
   * Caller has already acquired the JS slot via {@link acquire}. On throw we
   * release both the OS lock (via cacheClose, which is a no-op if cacheOpen
   * never grabbed it) and the JS slot.
   */
  public async doOpen(
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    elapsedWaitMs: number,
  ): Promise<FileHashCacheSession> {
    let dataBuf: Buffer;
    try {
      if (this.activeSession !== null) {
        this.detachActiveSession();
      }
      this.syncStateBuf(deductTimeout(lockTimeoutMs, elapsedWaitMs));

      // Build dirty paths buffer for C++ watch-mode optimization.
      //   `AllDirty`         → dirtyBuf=null           (stat everything)
      //   `dirty === null`   → dirtyBuf=emptyBuf()     (nothing dirty)
      //   `dirty` is a Set   → encoded paths           (stat just these)
      let dirtyBuf: Buffer | null = null;
      let dirtyCount = 0;
      const dirty = this.dirty;
      let dirtyArray: string[] | null = null;
      if (dirty === null) {
        dirtyBuf = emptyBuf();
      } else if (!(dirty instanceof AllDirty)) {
        dirtyArray = Array.from(dirty);
        dirtyBuf = encodeNormalizedPaths(dirtyArray);
        dirtyCount = dirtyArray.length;
      }

      const sb = this.stateBuf;
      if (signal) {
        // Race path: attach abort listener; tear it down via try/finally so an
        // abort during the C++ work cannot leak the listener.
        const cancelCb = setupCancel(sb, signal);
        try {
          dataBuf = await cacheOpen(
            sb,
            this.getCachePathBuf(),
            this.encodedPaths,
            this.getRootPathBuf(),
            dirtyBuf,
            dirtyCount,
          );
        } finally {
          teardownCancel(signal, cancelCb);
        }
      } else {
        // Hot path: no signal, no listener to tear down. Inline the cancel
        // flag clear (single 4-byte write) and skip the inner try/finally.
        sb.writeUInt32LE(0, S_CANCEL_FLAG);
        dataBuf = await cacheOpen(
          sb,
          this.getCachePathBuf(),
          this.encodedPaths,
          this.getRootPathBuf(),
          dirtyBuf,
          dirtyCount,
        );
      }

      // Clear the dirty state we just statted, but preserve anything invalidated
      // *during* the async open (e.g. a manual invalidate() concurrent with this
      // open) — only clear the exact entries we processed.
      if (this.dirty === dirty) {
        if (dirtyArray !== null && dirty !== null && !(dirty instanceof AllDirty)) {
          this.clearDirtyEntries(dirty, dirtyArray);
        } else {
          this.dirty = null;
        }
      }
      this.opened = true;

      // Reuse-from-disk adopts the cache file's identity; an explicit `files: []`
      // encodes identically but must not, or overwrite() would persist a list the
      // caller never asked for.
      if (this.reuseMode && this.fileCount === 0) {
        const diskFc = dataBuf.readUInt32LE(H_FILE_COUNT);
        if (diskFc > 0) {
          this.encodedPaths = extractEncodedPaths(dataBuf, diskFc);
          this.fileCount = diskFc;
          this.absoluteFiles = null;
          // stateBuf's S_FILE_COUNT slot still holds the pre-adoption 0. Force a
          // full re-sync so a later standalone overwrite() (which trusts the hot
          // path when sbInSync) rewrites the adopted count instead of writing 0.
          this.sbInSync = false;
          // An active watch() started before this first open had an empty set;
          // now that we've adopted the disk file list, push it to the watcher.
          this.onFilesChanged?.();
        }
      }

      const session = new FileHashCacheSession(dataBuf, sb, this.rootPath, this.lockTimeoutMs, this);
      this.activeSession = session;

      if (session.status === "upToDate") {
        this.lastWrittenVersion = this.version;
        this.lastWrittenFingerprint = this.fingerprint;
        if (this.touchOnUse) {
          // A hit IS a use. Not awaited — the stamp is advisory, so it must not
          // cost the hit path a syscall's latency; a read-only cache dir just
          // keeps its old timestamp.
          const now = Date.now() / 1000;
          utimes(this.cachePath, now, now).catch(noopCatch);
        }
      }

      return session;
    } catch (e) {
      // If cacheOpen acquired the OS lock but a later sync step threw, release
      // the held fd. cacheClose is a no-op when fileHandle is still invalid.
      cacheClose(this.stateBuf);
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
    signal: AbortSignal | null | undefined,
    lockTimeoutMs: number,
    elapsedWaitMs: number,
  ): Promise<FileHashCacheSession> {
    try {
      if (this.activeSession !== null) {
        this.detachActiveSession();
      }
      // Only lockTimeoutMs needs to be fresh in stateBuf; the rest of the
      // config slots are unused by the lock-only worker.
      const sb = this.stateBuf;
      this.syncLockTimeout(deductTimeout(lockTimeoutMs, elapsedWaitMs));

      if (signal) {
        const cancelCb = setupCancel(sb, signal);
        try {
          await cacheOpenLockOnly(sb, this.getCachePathBuf());
        } finally {
          teardownCancel(signal, cancelCb);
        }
      } else {
        sb.writeUInt32LE(0, S_CANCEL_FLAG);
        await cacheOpenLockOnly(sb, this.getCachePathBuf());
      }

      const session = new FileHashCacheSession(null, sb, this.rootPath, this.lockTimeoutMs, this);
      this.activeSession = session;
      return session;
    } catch (e) {
      cacheClose(this.stateBuf);
      this.release();
      throw e;
    }
  }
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
