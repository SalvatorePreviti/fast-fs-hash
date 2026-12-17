/**
 * FileHashCacheSession — exclusive-lock session for a FileHashCache.
 *
 * Created by {@link FileHashCache.open}. Exposes what was read from disk
 * as read-only properties and provides {@link write} to persist changes.
 * The lock is released by {@link write}, {@link close}, or `using`.
 *
 * @module
 */

import {
  FLAG_RESOLVE_ONLY,
  H_FILE_COUNT,
  H_FINGERPRINT_BYTE,
  H_PAYLOAD0_BYTE,
  H_PAYLOAD1_BYTE,
  H_PAYLOAD2_BYTE,
  H_PAYLOAD3_BYTE,
  H_VERSION,
  S_CANCEL_FLAG,
  S_FILE_COUNT,
  S_FLAGS,
  S_STATUS,
  S_VERSION,
} from "./file-hash-cache-format";
import {
  cacheClose,
  cacheWrite,
  readCompressedPayloads,
  readUncompressedPayloads,
  STATUS_MAP,
  setupCancel,
  teardownCancel,
} from "./file-hash-cache-internal";
import type { CacheStatus, FileHashCacheWriteOptions } from "./file-hash-cache-types";
import type { FileHashCache } from "./FileHashCache";
import { FileHashCacheEntries } from "./FileHashCacheEntries";
import type { CacheConfig, FileHashCacheInternal } from "./FileHashCacheInternal";

/** Payload values land in a float64 header slot, so anything non-finite is rejected here. */
function validatePayloadValue(value: number | undefined, name: string): void {
  if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new TypeError(`FileHashCacheSession.write: ${name} must be a finite number`);
  }
}

/**
 * A file hash cache session holding an exclusive OS-level lock.
 *
 * Created by {@link FileHashCache.open}. Exposes what was read from disk
 * as read-only properties. Pass payload values to {@link write}
 * to override them; omitted fields preserve the old values.
 *
 * The lock is released by {@link write} (after writing), by {@link close},
 * or by the `using` disposable pattern.
 */
export class FileHashCacheSession {
  /** Cache status determined at open time. */
  public readonly status: CacheStatus;

  /** Cache version (u32) that was active when this session was opened. */
  public readonly version: number;

  /**
   * The user `version` (u32) read from the on-disk file header.
   *
   * Differs from {@link version} only when status is `'staleVersion'`,
   * where it exposes the OLD version number so callers running
   * version-aware migrations can pick the right code path. For every
   * other status it equals {@link version}. Use `status === 'staleVersion'`
   * to detect when migration logic is needed.
   */
  public readonly diskVersion: number;

  /** Root path that was active when this session was opened. */
  public readonly rootPath: string;

  /** Payload f64 value (slot 0) read from disk. `0` when status is `'missing'`. */
  public readonly payloadValue0: number;

  /** Payload f64 value (slot 1) read from disk. `0` when status is `'missing'`. */
  public readonly payloadValue1: number;

  /** Payload f64 value (slot 2) read from disk. `0` when status is `'missing'`. */
  public readonly payloadValue2: number;

  /** Payload f64 value (slot 3) read from disk. `0` when status is `'missing'`. */
  public readonly payloadValue3: number;

  /** Shared cache state + engine — the session reads/mutates it directly
   *  (see {@link FileHashCacheInternal}). Its `cache` back-ref is the public façade. */
  readonly #internal: FileHashCacheInternal;
  /** 0 = open, 1 = writing, 2 = closed */
  #state: number;
  /** `null` for lock-only sessions (see {@link lockOnly}): no cache data was
   *  read, only the OS lock is held. */
  readonly #dataBuf: Buffer | null;
  readonly #stateBuf: Buffer;
  /** The configuration the session was opened with; its list is the one `#dataBuf` holds. */
  readonly #config: CacheConfig;
  #compressedPayloads: readonly Buffer[] | null;
  #uncompressedPayloads: readonly Buffer[] | null;
  #resolvedEntries: FileHashCacheEntries | null;
  /** Unix ms when the open started: the stats this session takes are no older, so a write records its stat window.
   *  0 for a session that never writes through `cacheWrite` (lock-only, lockFailed). */
  readonly #openedAtMs: number;

  /** @internal */
  public constructor(
    dataBuf: Buffer | null,
    stateBuf: Buffer,
    config: CacheConfig,
    internal: FileHashCacheInternal,
    openedAtMs = 0,
  ) {
    this.#internal = internal;
    this.#openedAtMs = openedAtMs;
    this.#state = 0;
    this.#dataBuf = dataBuf;
    this.#stateBuf = stateBuf;
    this.#config = config;
    this.#compressedPayloads = null;
    this.#uncompressedPayloads = null;
    this.#resolvedEntries = null;

    this.status = STATUS_MAP[stateBuf.readUInt32LE(S_STATUS)] ?? "missing";
    const openVersion = config.version;
    this.version = openVersion;
    this.rootPath = config.rootPath;

    if (!dataBuf) {
      this.diskVersion = openVersion;
      this.payloadValue0 = 0;
      this.payloadValue1 = 0;
      this.payloadValue2 = 0;
      this.payloadValue3 = 0;
      return;
    }

    // C++ open returns the disk version through S_VERSION, the session's own slot.
    this.diskVersion = stateBuf.readUInt32LE(S_VERSION);
    this.payloadValue0 = dataBuf.readDoubleLE(H_PAYLOAD0_BYTE);
    this.payloadValue1 = dataBuf.readDoubleLE(H_PAYLOAD1_BYTE);
    this.payloadValue2 = dataBuf.readDoubleLE(H_PAYLOAD2_BYTE);
    this.payloadValue3 = dataBuf.readDoubleLE(H_PAYLOAD3_BYTE);
  }

  /** The parent {@link FileHashCache} that created this session. */
  public get cache(): FileHashCache {
    return this.#internal.cache;
  }

  /** `true` once {@link close} or {@link write} has released the lock. */
  public get disposed(): boolean {
    return this.#state >= 2;
  }

  /** `true` while {@link resolve} or {@link write} is in progress. */
  public get busy(): boolean {
    return this.#state === 1;
  }

  /** `true` if this open (non-busy) data session should be written to persist
   *  detected on-disk changes. Always `false` for a lock-only session (pure mutex,
   *  no data) and after write/close. Ignores config changes — for the broad
   *  "would write() do anything" check use {@link wouldNeedWrite}. */
  public get needsWrite(): boolean {
    return this.#state === 0 && this.#dataBuf !== null && this.status !== "upToDate" && this.status !== "lockFailed";
  }

  /** `true` if this session was opened via {@link FileHashCache.lock} (lock-only).
   *  No cache data is available; only the OS lock is held. */
  public get lockOnly(): boolean {
    return this.#dataBuf === null;
  }

  /** Number of {@link files}. */
  public get fileCount(): number {
    return this.#config.fileCount;
  }

  /**
   * LZ4-compressed opaque binary payloads read from disk. Empty array if none.
   * Lazily decoded, zero-copy.
   */
  public get compressedPayloads(): readonly Buffer[] {
    const dataBuf = this.#dataBuf;
    if (!dataBuf) {
      return [];
    }
    let d = this.#compressedPayloads;
    if (!d) {
      d = readCompressedPayloads(dataBuf);
      this.#compressedPayloads = d;
    }
    return d;
  }

  /**
   * Uncompressed opaque binary payloads read from disk — stored raw directly
   * after the header and readable without decompressing the body. Empty array
   * if none. Lazily decoded, zero-copy.
   */
  public get uncompressedPayloads(): readonly Buffer[] {
    const dataBuf = this.#dataBuf;
    if (!dataBuf) {
      return [];
    }
    let d = this.#uncompressedPayloads;
    if (!d) {
      d = readUncompressedPayloads(dataBuf);
      this.#uncompressedPayloads = d;
    }
    return d;
  }

  /**
   * The files the session opened, as absolute paths sorted by path: the cache's `files` when
   * {@link FileHashCache.open} (or {@link FileHashCache.lock}) was called, or the disk's list when the cache reuses it.
   * A later change of the cache's `files` applies at {@link write}, not here.
   */
  public get files(): readonly string[] {
    return this.#config.getFiles() ?? [];
  }

  /**
   * Release the exclusive lock and mark this session as disposed. Safe to call multiple times.
   * If called while {@link resolve} or {@link write} is in progress, cancels the operation
   * via the cancel flag and closes immediately. A session never closed keeps the lock while its cache is reachable;
   * once both are garbage-collected the lock is freed, when the GC decides.
   */
  public close(): void {
    if (this.#state >= 2) {
      return;
    }
    const wasBusy = this.#state === 1;
    const needsInvalidate = this.#state === 0;
    this.#state = 2;
    if (wasBusy) {
      // Cancel in-progress async operation so C++ exits early
      this.#stateBuf.writeUInt32LE(1, S_CANCEL_FLAG);
    }
    const internal = this.#internal;
    // Skip for lock-only sessions (#dataBuf null): they carry no data and make
    // no changes, so invalidating would force a needless full re-stat next open.
    if (needsInvalidate && this.#dataBuf) {
      const s = this.status;
      if (s !== "upToDate" && s !== "lockFailed") {
        internal.invalidateAll();
      }
    }
    internal.clearSession(this);
    cacheClose(this.#stateBuf);
  }

  /** Disposable — `using session = await cache.open()` calls {@link close}. */
  public [Symbol.dispose](): void {
    this.close();
  }

  /**
   * Resolve all file entries — complete stat + hash for every file the session opened ({@link files}).
   *
   * After `open()`, some entries may be only partially resolved (CacheOpen exits
   * early on the first change). This method completes stat + hash for ALL files,
   * then returns a {@link FileHashCacheEntries} snapshot with per-file metadata.
   *
   * Can be called before `write()`. The resolved data is reused by write.
   * Cannot be called after `write()` or `close()`.
   * Returns cached result on subsequent calls.
   *
   * @param signal Optional AbortSignal to cancel the resolve phase.
   * @returns Readonly snapshot of all file entries.
   */
  public async resolve(signal?: AbortSignal | null): Promise<FileHashCacheEntries> {
    const dataBuf = this.#dataBuf;
    if (!dataBuf) {
      throw new Error("FileHashCacheSession: resolve() is not available on a lock-only session");
    }
    if (this.#resolvedEntries) {
      return this.#resolvedEntries;
    }
    if (this.#state !== 0) {
      throw new Error("FileHashCacheSession: " + (this.#state >= 2 ? "already closed" : "operation in progress"));
    }
    this.#state = 1;
    const config = this.#config;
    const sb = this.#stateBuf;
    // The open's list and root, which `dataBuf` holds (a lockFailed session's holds no entries: its count, 0,
    // resolves none). A later `files` or `rootPath` change applies at write().
    sb.writeUInt32LE(dataBuf.readUInt32LE(H_FILE_COUNT), S_FILE_COUNT);
    sb.writeUInt32LE(FLAG_RESOLVE_ONLY, S_FLAGS);
    const cancelCb = setupCancel(sb, signal);
    try {
      await cacheWrite(sb, dataBuf, config.encodedPaths, config.rootPathBuf(), null, null, this.#openedAtMs);
    } finally {
      teardownCancel(signal, cancelCb);
      sb.writeUInt32LE(0, S_FLAGS);
      if (this.#state === 1) {
        this.#state = 0; // back to open (session still holds the lock)
      }
      // If state is 2, close() was called during resolve — session is already closed
    }
    if (this.#state >= 2) {
      throw new Error("FileHashCacheSession: closed during resolve");
    }
    const entries = new FileHashCacheEntries(this, dataBuf);
    this.#resolvedEntries = entries;
    return entries;
  }

  /**
   * `true` if the cache configuration (files, version, fingerprint) was modified
   * since this session was opened (via setters or {@link FileHashCache.configure}).
   */
  public get configChanged(): boolean {
    return this.#internal.needsOpen;
  }

  /**
   * Check if a write is needed — either because the cache status indicates changes
   * on disk, or because the cache configuration was modified since this session was opened.
   *
   * Equivalent to `session.status !== 'upToDate' || session.configChanged`. Reflects
   * raw status, so it is `true` for a lock-only session (status `'missing'`) — unlike
   * {@link needsWrite}, which is always `false` for lock-only.
   */
  public get wouldNeedWrite(): boolean {
    return this.status !== "upToDate" || this.#internal.needsOpen;
  }

  /**
   * Write the cache file and release the lock.
   *
   * Can only be called once per session. After write completes (success or failure),
   * the session is disposed and the lock is released.
   *
   * Omitted user-value fields preserve the values read from disk.
   * Config overrides (version, fingerprint, rootPath, files) are applied
   * to the parent {@link FileHashCache} before writing.
   *
   * @param options Optional write options.
   * @returns `true` if the write succeeded, `false` on lock failure.
   */
  public async write(options?: FileHashCacheWriteOptions | null): Promise<boolean> {
    if (this.#state !== 0) {
      throw new Error("FileHashCacheSession: " + (this.#state >= 2 ? "already closed" : "write already in progress"));
    }
    if (options) {
      // Before the busy state, so a rejected arg leaves the session reusable.
      validatePayloadValue(options.payloadValue0, "payloadValue0");
      validatePayloadValue(options.payloadValue1, "payloadValue1");
      validatePayloadValue(options.payloadValue2, "payloadValue2");
      validatePayloadValue(options.payloadValue3, "payloadValue3");
    }
    this.#state = 1;
    try {
      return await this.#write(options);
    } catch (e) {
      // A throw before the inner finally would strand the OS lock and the path mutex,
      // deadlocking every later open() on this path (default lockTimeoutMs is -1).
      this.close();
      throw e;
    }
  }

  async #write(options?: FileHashCacheWriteOptions | null): Promise<boolean> {
    const internal = this.#internal;
    const signal = options?.signal;
    const dataBuf = this.#dataBuf;
    // The cache's configuration as it is now, written onto the session's own file: what it changed since the open
    // is written, a new `cachePath` applies to the next open.
    let now = internal.config;
    if (now.cachePath !== this.#config.cachePath) {
      now = now.clone();
      now.cachePath = this.#config.cachePath;
    }

    if (this.status === "lockFailed") {
      // A lockFailed session holds neither the JS path mutex nor the OS lock, so it cannot write through itself:
      // overwrite() acquires both. Its own payloads are empty, so the options alone say what to write.
      this.close();
      return internal.overwrite({ ...options, lockTimeoutMs: options?.lockTimeoutMs ?? this.#config.lockTimeoutMs });
    }

    if (dataBuf === null) {
      // Lock-only session has no dataBuf to merge with — write a fresh cache
      // from the supplied options, reusing the already-held lock (no release /
      // re-acquire). The session is closed after the write completes (success
      // or failure). The JS path mutex is held by this session and released
      // by close() in the finally block.
      try {
        const timeout = options?.lockTimeoutMs ?? this.#config.lockTimeoutMs;
        return await internal.runOverwrite(now, options ?? null, signal ?? null, this.#stateBuf, timeout, true);
      } finally {
        // Close the held fd here, not in close(): a reject BEFORE the C++ write
        // consumes it (e.g. internal.runOverwrite throws "files must be set", or a
        // malformed-payload early-return) leaves the fd registered and the lock
        // held. cacheClose is a no-op once the fd was consumed (C++ invalidates
        // fileHandle in this session's stateBuf) and releases it otherwise. Mark
        // closed so a later close() doesn't double-release.
        this.#state = 2;
        this.#internal.clearSession(this);
        cacheClose(this.#stateBuf);
      }
    }

    const p0 = options?.payloadValue0 ?? this.payloadValue0;
    const p1 = options?.payloadValue1 ?? this.payloadValue1;
    const p2 = options?.payloadValue2 ?? this.payloadValue2;
    const p3 = options?.payloadValue3 ?? this.payloadValue3;
    const compressed =
      options?.compressedPayloads !== undefined
        ? (options.compressedPayloads ?? null)
        : this.compressedPayloads.length > 0
          ? this.compressedPayloads
          : null;
    const uncompressed =
      options?.uncompressedPayloads !== undefined
        ? (options.uncompressedPayloads ?? null)
        : this.uncompressedPayloads.length > 0
          ? this.uncompressedPayloads
          : null;
    // The cache's list, or the session's own when the cache has none (its `files` set to null since the open):
    // names and root from one configuration.
    const list = now.takesDiskList ? this.#config : now;
    const sb = this.#stateBuf;
    const fp = now.fingerprint;

    // dataBuf is non-null here: the lock-only (dataBuf === null) branch returned above.
    dataBuf.writeDoubleLE(p0, H_PAYLOAD0_BYTE);
    dataBuf.writeDoubleLE(p1, H_PAYLOAD1_BYTE);
    dataBuf.writeDoubleLE(p2, H_PAYLOAD2_BYTE);
    dataBuf.writeDoubleLE(p3, H_PAYLOAD3_BYTE);

    // Persist the CURRENT caller version, not the one stamped into dataBuf at
    // open time — cacheWrite copies the header version verbatim, so a version
    // change between open() and write() would otherwise be silently dropped.
    dataBuf.writeUInt32LE(now.version, H_VERSION);

    // fp is already validated (length === 16) by FileHashCache.fingerprint setter.
    if (fp) {
      dataBuf.set(fp, H_FINGERPRINT_BYTE);
    } else {
      dataBuf.fill(0, H_FINGERPRINT_BYTE, H_FINGERPRINT_BYTE + 16);
    }

    sb.writeUInt32LE(list.fileCount, S_FILE_COUNT);
    const cancelCb = setupCancel(sb, signal);
    let written = false;
    try {
      written =
        (await cacheWrite(
          sb,
          dataBuf,
          list.encodedPaths,
          list.rootPathBuf(),
          compressed,
          uncompressed,
          this.#openedAtMs,
        )) === 0;
      if (written) {
        // `open()` already cleared the dirty entries it hashed into `dataBuf`;
        // clear nothing here so a manual invalidate() since is preserved.
        internal.recordWriteSuccess(now, null, sb);
      }
      return written;
    } finally {
      teardownCancel(signal, cancelCb);
      if (!written) {
        internal.invalidateAll(); // what open() found changed is still not on disk
        internal.forgetStat(now);
      }
      this.close();
    }
  }
}
