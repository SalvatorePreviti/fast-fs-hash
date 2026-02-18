/**
 * Binary `.fuse` file format reader and writer.
 *
 * A `.fuse` file packs cache metadata, gzip-compressed bundle code, and
 * sourcemap into a single binary file with a fixed 64-byte header:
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
 * │  [12..15] Compressed payload length       u32 LE        │
 * │  [16..19] Uncompressed code length        u32 LE        │
 * │  [20..23] Uncompressed sourcemap length   u32 LE        │
 * │  [24..39] Config hash                     MD5, 16 B     │
 * │  [40..43] Module count                    u32 LE        │
 * │  [44]     Flags (bit 0: mapIsObject)       u8           │
 * │  [45..63] Reserved (zeroed)               19 B          │
 * ├─────────────────────────────────────────────────────────┤
 * │ Metadata  (UTF-8 JSON, uncompressed)                    │
 * ├─────────────────────────────────────────────────────────┤
 * │ Payload   (gzip  code & sourcemap)                      │
 * └─────────────────────────────────────────────────────────┘
 * ```
 *
 * Code and sourcemap are concatenated, gzip-compressed as a single blob,
 * and split on read using the stored uncompressed lengths.  Metadata is
 * never compressed — it's small and read on every cache check.
 *
 * The payload uses gzip (level 1 for speed) which embeds a CRC32 checksum.
 * Corrupted data is detected automatically during decompression — `gunzip`
 * throws on CRC mismatch, so no additional integrity logic is needed.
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
import { gunzip, gzip, constants as zlibConstants } from "node:zlib";
import type { LoadBundleResult } from "../types";
import type { FuseCacheMetadata } from "./cache-helpers";

/** Magic bytes: `"FUSE"` as uint32 LE (`0x45535546`). */
export const FUSE_MAGIC = 0x45535546;

/**
 * Numeric format version stored in the binary header.
 * Increment to force cache invalidation on structural changes.
 */
export const FUSE_FORMAT_VERSION = 1;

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
}

/** All sections stored inside a `.fuse` binary cache file. */
export interface FuseFileContents extends FuseMetadataResult {
  /** Pre-built load result containing code and sourcemap. */
  loadResult: LoadBundleResult;
}

/** Parsed header fields. */
interface FuseHeader {
  metaLen: number;
  compressedLen: number;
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
    compressedLen: buf.readUInt32LE(12),
    codeLen: buf.readUInt32LE(16),
    mapLen: buf.readUInt32LE(20),
    configHash: buf.toString("hex", 24, 40),
    moduleCount: buf.readUInt32LE(40),
    flags: buf.readUInt8(44),
  };
}

/** Gzip options: level 1 (fastest) — these are local cache files, write speed matters more than ratio. */
const GZIP_OPTIONS = { level: zlibConstants.Z_BEST_SPEED } as const;

/** Promisified gzip (level 1). */
function compressAsync(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gzip(input, GZIP_OPTIONS, (err, result) => (err ? reject(err) : resolve(result)));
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
  onMetadata: (info: FuseMetadataResult, readPayload: () => Promise<LoadBundleResult>) => Promise<T | null> | T | null
): Promise<T | null>;
export async function readFuseFile(
  filePath: string,
  onMetadata?:
    | true
    | ((info: FuseMetadataResult, readPayload: () => Promise<LoadBundleResult>) => Promise<unknown> | unknown)
): Promise<unknown> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(filePath, OPEN_FLAGS);
    const [header, { size: fileSize }] = await Promise.all([readHeader(fh), fh.stat()]);
    if (!header) {
      throw new Error(`Invalid .fuse header: ${filePath}`);
    }
    const { metaLen, compressedLen, codeLen, mapLen } = header;
    const expectedSize = FUSE_HEADER_SIZE + metaLen + compressedLen;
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
    const info: FuseMetadataResult = { metadata: parsed, configHash, bundleSize, moduleCount, loadResult: null };

    // Metadata-only mode.
    if (onMetadata === true) {
      return info;
    }

    // Lazy payload reader — inflates compressed code+map on demand.
    const fhRef = fh;
    const payloadOffset = FUSE_HEADER_SIZE + metaLen;
    const mapIsObject = (flags & 1) !== 0;
    const readPayload = async (): Promise<LoadBundleResult> => {
      const uncompressedLen = codeLen + mapLen;
      if (uncompressedLen === 0) {
        return { code: "", map: null };
      }
      const compressed = Buffer.allocUnsafe(compressedLen);
      const { bytesRead } = await fhRef.read(compressed, 0, compressedLen, payloadOffset);
      if (bytesRead < compressedLen) {
        throw new Error(`Short payload read in ${filePath}`);
      }
      const inflated = await decompressAsync(compressed, uncompressedLen);
      const code = inflated.toString("utf8", 0, codeLen);
      const mapRaw = mapLen > 0 ? inflated.toString("utf8", codeLen, uncompressedLen) : null;
      const map = mapRaw ? (mapIsObject ? JSON.parse(mapRaw) : mapRaw) : null;
      return { code, map };
    };

    // Callback mode.
    if (typeof onMetadata === "function") {
      return await onMetadata(info, readPayload);
    }

    // Default: read everything.
    const loadResult = await readPayload();
    return { ...info, loadResult } satisfies FuseFileContents;
  } finally {
    await fh?.close();
  }
}

/**
 * Writes a `.fuse` file atomically (temp file + rename).
 *
 * Code and map are concatenated and gzip-compressed (level 1) as a single
 * blob.  The gzip CRC32 ensures payload integrity on read.
 * Metadata is stored uncompressed for fast header+metadata-only reads.
 *
 * Creates parent directories if they don't exist.
 *
 * @param filePath      Absolute path for the `.fuse` output file.
 * @param metadata      Cache metadata object (will be JSON-serialised).
 * @param loadResult    The bundle load result containing code and optional sourcemap.
 *                      When the map is an object it is JSON-stringified for storage
 *                      and a flag is set in the header so readers can parse it back.
 * @param configHash    Config hash as 32-char hex MD5 string.
 * @param moduleCount   Number of source modules in the bundle.
 */
export async function writeFuseFile(
  filePath: string,
  metadata: FuseCacheMetadata,
  loadResult: LoadBundleResult,
  configHash: string,
  moduleCount: number
): Promise<void> {
  const metaBuf = Buffer.from(JSON.stringify(metadata), "utf8");
  const metaLen = metaBuf.length;

  // Determine whether the map is an object (needs JSON.parse on read).
  const { code, map: rawMap } = loadResult;
  const mapIsObject = rawMap !== null && typeof rawMap !== "string";
  const mapStr = rawMap ? (mapIsObject ? JSON.stringify(rawMap) : rawMap) : null;

  // Encode code + map into a single buffer, then gzip.
  const codeBuf = Buffer.from(code, "utf8");
  const codeLen = codeBuf.length;
  const mapBuf = mapStr ? Buffer.from(mapStr, "utf8") : null;
  const mapLen = mapBuf ? mapBuf.length : 0;

  let compressed: Buffer;
  const uncompressedLen = codeLen + mapLen;
  if (uncompressedLen === 0) {
    compressed = Buffer.alloc(0);
  } else if (mapBuf) {
    compressed = await compressAsync(Buffer.concat([codeBuf, mapBuf], uncompressedLen));
  } else {
    compressed = await compressAsync(codeBuf);
  }

  const compressedLen = compressed.length;
  const totalLen = FUSE_HEADER_SIZE + metaLen + compressedLen;
  const buf = Buffer.allocUnsafe(totalLen);

  // Header (64 bytes, cache-line aligned)
  buf.writeUInt32LE(FUSE_MAGIC, 0);
  buf.writeUInt32LE(FUSE_FORMAT_VERSION, 4);
  buf.writeUInt32LE(metaLen, 8);
  buf.writeUInt32LE(compressedLen, 12);
  buf.writeUInt32LE(codeLen, 16);
  buf.writeUInt32LE(mapLen, 20);
  buf.write(configHash, 24, 16, "hex"); // [24..39] config hash
  buf.writeUInt32LE(moduleCount, 40); // [40..43] module count
  buf.writeUInt8(mapIsObject ? 1 : 0, 44); // [44] flags
  buf.fill(0, 45, 64); // [45..63] reserved

  // Body
  metaBuf.copy(buf, FUSE_HEADER_SIZE);
  compressed.copy(buf, FUSE_HEADER_SIZE + metaLen);

  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  await writeFile(tmpPath, buf);
  await rename(tmpPath, filePath);
}
