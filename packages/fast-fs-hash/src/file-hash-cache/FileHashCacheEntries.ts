/**
 * FileHashCacheEntries and FileHashCacheEntry classes.
 *
 * Provides a readonly snapshot of all resolved file entries from a
 * {@link FileHashCacheSession}, with lazy decoding of stat metadata
 * and content hashes from the native dataBuf.
 *
 * @module
 */

import { hashToHex } from "../core/functions";
import { ENTRY_STRIDE } from "./file-hash-cache-format";
import { bodyStart } from "./file-hash-cache-internal";
import type { FileHashCacheSession } from "./FileHashCacheSession";

/**
 * Readonly snapshot of all resolved file entries from a {@link FileHashCacheSession}.
 *
 * Returned by {@link FileHashCacheSession.resolve}. Each entry contains the file's
 * current stat metadata and content hash, decoded lazily from the native dataBuf.
 *
 * Entry objects are constructed lazily on {@link get}/{@link find}/iteration, so a
 * snapshot the caller never fully walks costs no per-entry allocation.
 */
export class FileHashCacheEntries {
  /** The session that produced this snapshot. */
  public readonly session: FileHashCacheSession;

  /** Number of file entries. */
  public readonly length: number;

  readonly #dataBuf: Buffer;
  readonly #files: readonly string[];

  /** Volatile `changed` bit snapshotted eagerly: write() masks the ino state bits
   *  in dataBuf in place, so a later lazy read would see them cleared. */
  readonly #changed: Uint8Array;

  /** Lazily constructed entries, indexed by position. Allocated on first access. */
  #items: (FileHashCacheEntry | undefined)[] | null = null;

  /** path → index, built lazily on first {@link find} to avoid O(n) scans. */
  #byPath: Map<string, number> | null = null;

  /** Offset of entry 0. Not HEADER_SIZE: uncompressed payloads shift the entry table. */
  readonly #base: number;

  /** @internal */
  public constructor(session: FileHashCacheSession, dataBuf: Buffer) {
    const files = session.files;
    const fc = files.length;
    const base = bodyStart(dataBuf);
    this.session = session;
    this.length = fc;
    this.#dataBuf = dataBuf;
    this.#files = files;
    this.#base = base;
    const changed = new Uint8Array(fc);
    for (let i = 0; i < fc; i++) {
      changed[i] = dataBuf[base + i * ENTRY_STRIDE + 7] & 0x20;
    }
    this.#changed = changed;
  }

  #entryAt(index: number): FileHashCacheEntry {
    let items = this.#items;
    if (items === null) {
      items = new Array<FileHashCacheEntry | undefined>(this.length);
      this.#items = items;
    }
    let e = items[index];
    if (e === undefined) {
      e = new FileHashCacheEntry(this.#dataBuf, this.#base, index, this.#files[index], this.#changed[index] !== 0);
      items[index] = e;
    }
    return e;
  }

  /**
   * The entry at `index` in {@link FileHashCacheSession.files}: sorted by path and deduplicated, not the order the
   * files were given in (use {@link find} for a path). Returns `undefined` if out of range.
   */
  public get(index: number): FileHashCacheEntry | undefined {
    return Number.isInteger(index) && index >= 0 && index < this.length ? this.#entryAt(index) : undefined;
  }

  /** Find a file entry by absolute path. Returns `undefined` if not found. */
  public find(path: string): FileHashCacheEntry | undefined {
    let byPath = this.#byPath;
    if (byPath === null) {
      byPath = new Map<string, number>();
      const files = this.#files;
      // First occurrence wins, matching the previous first-match linear scan.
      for (let i = 0; i < files.length; i++) {
        if (!byPath.has(files[i])) {
          byPath.set(files[i], i);
        }
      }
      this.#byPath = byPath;
    }
    const idx = byPath.get(path);
    return idx === undefined ? undefined : this.#entryAt(idx);
  }

  /** Iterate all entries. */
  public *[Symbol.iterator](): IterableIterator<FileHashCacheEntry> {
    for (let i = 0; i < this.length; i++) {
      yield this.#entryAt(i);
    }
  }
}

/**
 * A single fully resolved file entry with stat metadata and content hash.
 *
 * Scalar fields (path, index, size, mtimeMs, ctimeMs, changed) are eagerly populated.
 * `contentHash` is a zero-copy Buffer view into the native dataBuf.
 * `contentHashHex` is lazily computed on first access.
 */
export class FileHashCacheEntry {
  /** Absolute file path. */
  public readonly path: string;

  /** Index in {@link FileHashCacheSession.files} (sorted by path). */
  public readonly index: number;

  /** File size in bytes. */
  public readonly size: number;

  /** Modification time in milliseconds since epoch. */
  public readonly mtimeMs: number;

  /** Change time in milliseconds since epoch. */
  public readonly ctimeMs: number;

  /** `true` if the file content changed from the cached version (or is a new file). */
  public readonly changed: boolean;

  /** 16-byte xxHash3-128 content hash (zero-copy view into the native dataBuf), the bytes {@link digestFile} gives
   *  for the same file (canonical order, as `xxh128sum` prints it). */
  public readonly contentHash: Buffer;

  #hashHex: string | null;

  /** @internal — `changed` is passed in because write() clears its source bit in dataBuf. */
  public constructor(dataBuf: Buffer, base: number, index: number, path: string, changed: boolean) {
    const offset = base + index * ENTRY_STRIDE;
    this.path = path;
    this.index = index;
    this.size = dataBuf.readUInt32LE(offset + 24) + dataBuf.readUInt32LE(offset + 28) * 0x100000000;
    this.mtimeMs = (dataBuf.readUInt32LE(offset + 8) + dataBuf.readUInt32LE(offset + 12) * 0x100000000) / 1e6;
    this.ctimeMs = (dataBuf.readUInt32LE(offset + 16) + dataBuf.readUInt32LE(offset + 20) * 0x100000000) / 1e6;
    this.changed = changed;
    this.contentHash = dataBuf.subarray(offset + 32, offset + 48);
    this.#hashHex = null;
  }

  /** Content hash as a 32-character lowercase hex string (xxHash3-128). Lazily computed. */
  public get contentHashHex(): string {
    let h = this.#hashHex;
    if (h === null) {
      h = hashToHex(this.contentHash);
      this.#hashHex = h;
    }
    return h;
  }
}
