/**
 * Binary `.fuse` file format reader and writer.
 *
 * A `.fuse` file packs cache metadata, optionally gzip-compressed bundle
 * code, and sourcemap into a single binary file with a fixed 64-byte header:
 *
 * ```
 * ┌─────────────────────────────────────────────────────────┐
 * │ Header (64 bytes, fixed, cache-line aligned)            │
 * │                                                         │
 * │  Offset   Field                           Size / Type   │
 * │  ───────  ──────────────────────────────  ────────────  │
 * │  [0..3]   Magic  0x45535546 "FUSE"        u32 LE        │
 * │  [4..7]   Format version                  u32 LE        │
 * │  [8..11]  Uncompressed metadata length    u32 LE        │
 * │  [12..15] Payload byte length             i32 LE        │
 * │           ≥ 0  gzip-compressed payload                  │
 * │           −1   uncompressed (raw) payload               │
 * │           −2   no payload (empty)                       │
 * │  [16..19] Uncompressed code length        u32 LE        │
 * │  [20..23] Uncompressed sourcemap length   u32 LE        │
 * │  [24..39] Config hash                     MD5, 16 B     │
 * │  [40..43] Module count                    u32 LE        │
 * │  [44]     Flags                            u8           │
 * │           bit 0: mapIsObject                            │
 * │           bit 1: payloadExternal                        │
 * │  [45..63] Reserved (zeroed)               19 B          │
 * ├─────────────────────────────────────────────────────────┤
 * │ Metadata  (UTF-8 JSON, uncompressed)                    │
 * ├─────────────────────────────────────────────────────────┤
 * │ Payload   (gzip or raw code & sourcemap)                │
 * └─────────────────────────────────────────────────────────┘
 * ```
 *
 * Code and sourcemap are concatenated and optionally gzip-compressed as a
 * single blob, then split on read using the stored uncompressed lengths.
 * Metadata is never compressed — it's small and read on every cache check.
 *
 * When the payload byte length field is ≥ 0, the payload is gzip-compressed
 * and the gzip CRC32 checksum detects corruption automatically.
 * When the field is −1, the payload is stored raw (uncompressed) and its
 * byte length equals `codeLen + mapLen`.
 * When the field is −2, the payload section is empty (zero bytes on disk).
 *
 * `bundleSize` equals the uncompressed code length from offset [16..19].
 * `moduleCount` is stored in an explicit header field at offset [40..43].
 * Neither value is duplicated in the metadata JSON.
 *
 * The format version is the first thing checked after magic — a mismatch
 * rejects the file immediately without reading metadata or checking hashes.
 *
 * The header is 64 bytes (one cache line) so the metadata and payload that
 * follow start at an aligned offset, which helps compression throughput.
 *
 * All I/O is fully asynchronous so the event loop is never blocked.
 *
 * - {@link readFuseFile} — reads header + metadata.  When called with a
 *   callback, the callback receives a {@link FuseMetadataResult} and
 *   a lazy `readPayload` function that inflates code + map on demand.
 *   Pass `true` instead of a callback to read only header + metadata
 *   without the payload.  Throws on I/O or format errors.
 * - {@link writeFuseFile} — writes a `.fuse` file atomically.
 *
 * @module
 */

import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { gunzip, gzip } from "node:zlib";
import type { LoadBundleResult } from "../types";
import type { FuseCacheMetadata } from "./cache-helpers";

/** Magic bytes: `"FUSE"` as uint32 LE (`0x45535546`). */
export const FUSE_MAGIC = 0x45535546;

/**
 * Numeric format version stored in the binary header.
 * Increment to force cache invalidation on structural changes.
 */
export const FUSE_FORMAT_VERSION = 2;

/** Fixed binary header size in bytes (64 — one cache line). */
export const FUSE_HEADER_SIZE = 64;

/** Result returned when reading only header + metadata (no payload). */
export interface FuseMetadataResult {
  /** Parsed cache metadata from the JSON section. */
  metadata: FuseCacheMetadata;
  /** Config hash from the binary header (32-char hex MD5). */
  configHash: string;
  /** Bundle size in bytes (uncompressed code byte length from header). */
  bundleSize: number;
  /** Number of source modules included in the bundle (from header). */
  moduleCount: number;
  /** Pre-built load result, or `null` when only header + metadata were read. */
  loadResult: LoadBundleResult | null;
  /** Whether the payload (code + map) is stored externally on disk rather than embedded in the `.fuse` file. */
  payloadExternal: boolean;
}

/** All sections stored inside a `.fuse` binary cache file. */
export interface FuseFileContents extends FuseMetadataResult {
  /**
   * Pre-built load result containing code and sourcemap.
   * `null` when `payloadExternal` is `true` (code lives on disk).
   */
  loadResult: LoadBundleResult | null;
}

/** Parsed header fields. */
interface FuseHeader {
  metaLen: number;
  /** Payload byte length on disk. −1 when uncompressed (raw), −2 when empty (no payload), ≥ 0 when gzip-compressed. */
  payloadLen: number;
  codeLen: number;
  mapLen: number;
  configHash: string;
  moduleCount: number;
  flags: number;
}

/** Open flags: read-only. */
const OPEN_FLAGS = constants.O_RDONLY;

/**
 * Reads and validates the 64-byte `.fuse` header from an open file handle.
 * Returns parsed header fields, or `null` on bad magic, wrong format version,
 * or incomplete header.
 */
async function readHeader(fh: FileHandle): Promise<FuseHeader | null> {
  const buf = Buffer.allocUnsafe(FUSE_HEADER_SIZE);
  const { bytesRead } = await fh.read(buf, 0, FUSE_HEADER_SIZE, 0);
  if (
    bytesRead < FUSE_HEADER_SIZE ||
    buf.readUInt32LE(0) !== FUSE_MAGIC ||
    buf.readUInt32LE(4) !== FUSE_FORMAT_VERSION
  ) {
    return null;
  }
  return {
    metaLen: buf.readUInt32LE(8),
    payloadLen: buf.readInt32LE(12),
    codeLen: buf.readUInt32LE(16),
    mapLen: buf.readUInt32LE(20),
    configHash: buf.toString("hex", 24, 40),
    moduleCount: buf.readUInt32LE(40),
    flags: buf.readUInt8(44),
  };
}

/** Promisified gzip with configurable level. */
function compressAsync(input: Buffer, level: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gzip(input, { level }, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

/** Promisified gunzip — CRC32 is verified automatically, throws on corruption. */
function decompressAsync(input: Buffer, maxOutputLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gunzip(input, { maxOutputLength }, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

/**
 * Reads a `.fuse` file.
 *
 * - **No second argument** — reads everything and returns {@link FuseFileContents}.
 * - **`true`** — reads only header + metadata, returns {@link FuseMetadataResult}.
 * - **Callback** — receives `(info, readPayload)`.  `info` contains the
 *   parsed metadata, config hash, bundle size, and module count.  The
 *   callback can compare the config hash and return `null` to skip the
 *   payload entirely, or call `readPayload()` to inflate code + map.
 *   When the stored sourcemap was originally an object, it is automatically
 *   `JSON.parse`d back — the returned {@link LoadBundleResult} is ready to use.
 *
 * Throws on I/O or format errors — callers are responsible for catching.
 *
 * @param filePath     Absolute path to the `.fuse` file.
 * @param onMetadata   `true` for metadata-only, or a callback for lazy payload.
 */
export async function readFuseFile(filePath: string): Promise<FuseFileContents>;
export async function readFuseFile(filePath: string, metadataOnly: true): Promise<FuseMetadataResult>;
export async function readFuseFile<T>(
  filePath: string,
  onMetadata: (
    info: FuseMetadataResult,
    readPayload: () => Promise<LoadBundleResult | null>
  ) => Promise<T | null> | T | null
): Promise<T | null>;
export async function readFuseFile(
  filePath: string,
  onMetadata?:
    | true
    | ((info: FuseMetadataResult, readPayload: () => Promise<LoadBundleResult | null>) => Promise<unknown> | unknown)
): Promise<unknown> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(filePath, OPEN_FLAGS);
    const [header, { size: fileSize }] = await Promise.all([readHeader(fh), fh.stat()]);
    if (!header) {
      throw new Error(`Invalid .fuse header: ${filePath}`);
    }
    const { metaLen, payloadLen, codeLen, mapLen } = header;
    // payloadLen: −2 = no payload, −1 = uncompressed (raw), ≥ 0 = gzip length.
    if (payloadLen < -2) {
      throw new Error(`Invalid .fuse payload length (${payloadLen}): ${filePath}`);
    }
    const payloadBytesOnDisk = payloadLen === -2 ? 0 : payloadLen < 0 ? codeLen + mapLen : payloadLen;
    const expectedSize = FUSE_HEADER_SIZE + metaLen + payloadBytesOnDisk;
    if (fileSize < expectedSize) {
      throw new Error(`Truncated .fuse file (expected ${expectedSize}, got ${fileSize}): ${filePath}`);
    }

    // Read metadata section (always uncompressed).
    const metaBuf = Buffer.allocUnsafe(metaLen);
    const { bytesRead: metaRead } = await fh.read(metaBuf, 0, metaLen, FUSE_HEADER_SIZE);
    if (metaRead < metaLen) {
      throw new Error(`Short metadata read in ${filePath}`);
    }
    const metadata = metaBuf.toString("utf8");
    const parsed: FuseCacheMetadata = JSON.parse(metadata);
    const { configHash, codeLen: bundleSize, moduleCount, flags } = header;
    const payloadExternal = (flags & 2) !== 0;
    const info: FuseMetadataResult = {
      metadata: parsed,
      configHash,
      bundleSize,
      moduleCount,
      loadResult: null,
      payloadExternal,
    };

    // Metadata-only mode.
    if (onMetadata === true) {
      return info;
    }

    // Lazy payload reader — inflates compressed code+map on demand.
    const fhRef = fh;
    const payloadOffset = FUSE_HEADER_SIZE + metaLen;
    const mapIsObject = (flags & 1) !== 0;
    const readPayload = async (): Promise<LoadBundleResult | null> => {
      if (payloadLen === -2) {
        return null;
      }
      const uncompressedLen = codeLen + mapLen;
      if (uncompressedLen === 0) {
        return { code: "", map: null };
      }
      const raw = Buffer.allocUnsafe(payloadBytesOnDisk);
      const { bytesRead } = await fhRef.read(raw, 0, payloadBytesOnDisk, payloadOffset);
      if (bytesRead < payloadBytesOnDisk) {
        throw new Error(`Short payload read in ${filePath}`);
      }
      // payloadLen < 0 → stored raw; otherwise gzip-compressed.
      const inflated = payloadLen < 0 ? raw : await decompressAsync(raw, uncompressedLen);
      const code = inflated.toString("utf8", 0, codeLen);
      const mapRaw = mapLen > 0 ? inflated.toString("utf8", codeLen, uncompressedLen) : null;
      const map = mapRaw ? (mapIsObject ? JSON.parse(mapRaw) : mapRaw) : null;
      return { code, map };
    };

    // Callback mode.
    if (typeof onMetadata === "function") {
      return await onMetadata(info, readPayload);
    }

    // Default: read everything (unless payload is external).
    const loadResult = payloadExternal ? null : await readPayload();
    return { ...info, loadResult } satisfies FuseFileContents;
  } finally {
    await fh?.close();
  }
}

/** Encodes the payload (code + sourcemap) for a .fuse file. */
async function encodePayload(
  loadResult: LoadBundleResult | null,
  level: number,
  bundleSize: number | undefined
): Promise<{
  codeBuf: Buffer | null;
  mapBuf: Buffer | null;
  codeLen: number;
  mapLen: number;
  mapIsObject: boolean;
  payloadBuf: Buffer;
  /** −2 = no payload, −1 = raw (uncompressed), ≥ 0 = gzip-compressed byte length. */
  payloadLenField: number;
}> {
  if (loadResult === null) {
    return {
      codeBuf: null,
      mapBuf: null,
      codeLen: bundleSize ?? 0,
      mapLen: 0,
      mapIsObject: false,
      payloadBuf: Buffer.alloc(0),
      payloadLenField: -2,
    };
  }

  const { code, map: rawMap } = loadResult;
  const mapIsObject = rawMap !== null && typeof rawMap !== "string";
  const mapStr: string | null = rawMap ? (mapIsObject ? JSON.stringify(rawMap) : (rawMap as string)) : null;

  const codeBuf = Buffer.from(code, "utf8");
  const codeLen = codeBuf.length;
  const mapBuf = mapStr ? Buffer.from(mapStr, "utf8") : null;
  const mapLen = mapBuf ? mapBuf.length : 0;

  const uncompressedLen = codeLen + mapLen;
  if (uncompressedLen === 0) {
    return { codeBuf, mapBuf, codeLen, mapLen, mapIsObject, payloadBuf: Buffer.alloc(0), payloadLenField: -2 };
  }

  const raw = mapBuf ? Buffer.concat([codeBuf, mapBuf], uncompressedLen) : codeBuf;
  if (level === 0) {
    return { codeBuf, mapBuf, codeLen, mapLen, mapIsObject, payloadBuf: raw, payloadLenField: -1 };
  }

  const payloadBuf = await compressAsync(raw, level);
  return { codeBuf, mapBuf, codeLen, mapLen, mapIsObject, payloadBuf, payloadLenField: payloadBuf.length };
}

/**
 * Writes a `.fuse` file atomically (temp file + rename).
 *
 * Code and map are concatenated and optionally gzip-compressed as a single
 * blob.  When `compressionLevel` is 0 the payload is stored raw; otherwise
 * gzip at the requested level is used and its CRC32 ensures integrity.
 * Metadata is stored uncompressed for fast header+metadata-only reads.
 *
 * Creates parent directories if they don't exist.
 *
 * @param filePath           Absolute path for the `.fuse` output file.
 * @param metadata           Cache metadata object (will be JSON-serialised).
 * @param loadResult         The bundle load result containing code and optional sourcemap,
 *                           or `null` when the payload is stored externally on disk
 *                           (i.e. `writeOutFiles` is enabled). When `null`, the
 *                           `payloadExternal` flag is set in the header.
 *                           When the map is an object it is JSON-stringified for storage
 *                           and a flag is set in the header so readers can parse it back.
 * @param configHash         Config hash as 32-char hex MD5 string.
 * @param moduleCount        Number of source modules in the bundle.
 * @param compressionLevel   Gzip level 0–9. `0` stores raw (no gzip).
 * @param bundleSize         Bundle size in bytes (uncompressed code length).
 */
export async function writeFuseFile(
  filePath: string,
  metadata: FuseCacheMetadata,
  loadResult: LoadBundleResult | null,
  configHash: string,
  moduleCount: number,
  compressionLevel: number | undefined,
  bundleSize: number | undefined
): Promise<void> {
  const metaBuf = Buffer.from(JSON.stringify(metadata), "utf8");
  const metaLen = metaBuf.length;

  const payloadExternal = loadResult === null;
  const { codeLen, mapLen, mapIsObject, payloadBuf, payloadLenField } = await encodePayload(
    loadResult,
    compressionLevel ?? 1,
    bundleSize
  );

  const payloadBytesOnDisk = payloadBuf.length;
  const totalLen = FUSE_HEADER_SIZE + metaLen + payloadBytesOnDisk;
  const buf = Buffer.allocUnsafe(totalLen);

  // Header (64 bytes, cache-line aligned)
  buf.writeUInt32LE(FUSE_MAGIC, 0);
  buf.writeUInt32LE(FUSE_FORMAT_VERSION, 4);
  buf.writeUInt32LE(metaLen, 8);
  buf.writeInt32LE(payloadLenField, 12); // [12..15] −2 = no payload, −1 = raw, ≥ 0 = gzip length
  buf.writeUInt32LE(codeLen, 16);
  buf.writeUInt32LE(mapLen, 20);
  buf.write(configHash, 24, 16, "hex"); // [24..39] config hash
  buf.writeUInt32LE(moduleCount, 40); // [40..43] module count
  buf.writeUInt8((mapIsObject ? 1 : 0) | (payloadExternal ? 2 : 0), 44); // [44] flags
  buf.fill(0, 45, 64); // [45..63] reserved

  // Body
  metaBuf.copy(buf, FUSE_HEADER_SIZE);
  payloadBuf.copy(buf, FUSE_HEADER_SIZE + metaLen);

  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  await writeFile(tmpPath, buf);
  await rename(tmpPath, filePath);
}
