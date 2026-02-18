/**
 * Binary `.fuse` file format reader and writer.
 *
 * A `.fuse` file packs cache metadata, bundle code, and sourcemap into a
 * single binary file with a fixed 32-byte header:
 *
 * ```
 * ┌────────────────────────────────────┐
 * │ Header (32 bytes, fixed)           │
 * │  [0..3]   Magic  0x45535546 "FUSE" │
 * │  [4..7]   Metadata length (u32 LE) │
 * │  [8..11]  Code length     (u32 LE) │
 * │  [12..15] Map length      (u32 LE) │
 * │  [16..31] Reserved (zeroed)        │
 * ├────────────────────────────────────┤
 * │ Metadata  (UTF-8 JSON)             │
 * ├────────────────────────────────────┤
 * │ Code      (UTF-8)                  │
 * ├────────────────────────────────────┤
 * │ Map       (UTF-8, may be empty)    │
 * └────────────────────────────────────┘
 * ```
 *
 * Use {@link readFuseFile} to extract all three sections, or
 * {@link readFuseMetadata} to read only the small header + metadata
 * without loading the potentially multi-MB code and map sections.
 *
 * @module
 */

import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

/** Magic bytes: `"FUSE"` as uint32 LE (`0x45535546`). */
export const FUSE_MAGIC = 0x45535546;

/** Fixed binary header size in bytes. */
export const FUSE_HEADER_SIZE = 32;

/** The three sections stored inside a `.fuse` binary cache file. */
export interface FuseFileContents {
  /** Raw metadata JSON string (caller is responsible for parsing). */
  metadata: string;
  /** Bundle source code (UTF-8). */
  code: string;
  /** Sourcemap string (UTF-8), or `null` when the map section is empty. */
  map: string | null;
}

/**
 * Reads a `.fuse` file and returns its three sections: metadata, code, and map.
 *
 * Validates the magic bytes and that the file is large enough for the
 * declared section lengths. Throws on missing, corrupt, or truncated files.
 *
 * @param filePath Absolute path to the `.fuse` file.
 * @throws If the file cannot be read, has bad magic bytes, or is truncated.
 */
export function readFuseFile(filePath: string): FuseFileContents {
  const buf = readFileSync(filePath);
  if (buf.length < FUSE_HEADER_SIZE) {
    throw new Error(`Invalid .fuse file: too small (${buf.length} bytes)`);
  }
  if (buf.readUInt32LE(0) !== FUSE_MAGIC) {
    throw new Error("Invalid .fuse file: bad magic bytes");
  }
  const metaLen = buf.readUInt32LE(4);
  const codeLen = buf.readUInt32LE(8);
  const mapLen = buf.readUInt32LE(12);
  const expectedSize = FUSE_HEADER_SIZE + metaLen + codeLen + mapLen;
  if (buf.length < expectedSize) {
    throw new Error(`Invalid .fuse file: expected ${expectedSize} bytes, got ${buf.length}`);
  }
  const codeOffset = FUSE_HEADER_SIZE + metaLen;
  return {
    metadata: buf.toString("utf8", FUSE_HEADER_SIZE, FUSE_HEADER_SIZE + metaLen),
    code: buf.toString("utf8", codeOffset, codeOffset + codeLen),
    map: mapLen > 0 ? buf.toString("utf8", codeOffset + codeLen, codeOffset + codeLen + mapLen) : null,
  };
}

/**
 * Reads only the binary header and metadata section of a `.fuse` file.
 *
 * Uses low-level file-descriptor reads so that the potentially large
 * code and map sections are **never loaded into memory**. This is ideal
 * for cache validation where only metadata (~1-2 KB) is needed.
 *
 * @param filePath Absolute path to the `.fuse` file.
 * @throws If the file is missing, has bad magic bytes, or has a metadata
 *   section outside the 1 B – 4 MB sanity range.
 */
export function readFuseMetadata(filePath: string): { metadata: string; codeLength: number; mapLength: number } {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(FUSE_HEADER_SIZE);
    if (readSync(fd, header, 0, FUSE_HEADER_SIZE, 0) < FUSE_HEADER_SIZE) {
      throw new Error("Invalid .fuse file: incomplete header");
    }
    if (header.readUInt32LE(0) !== FUSE_MAGIC) {
      throw new Error("Invalid .fuse file: bad magic bytes");
    }
    const metaLen = header.readUInt32LE(4);
    if (metaLen === 0 || metaLen > 4 * 1024 * 1024) {
      throw new Error(`Invalid .fuse file: metadata length out of range (${metaLen})`);
    }
    const codeLength = header.readUInt32LE(8);
    const mapLength = header.readUInt32LE(12);
    const metaBuf = Buffer.alloc(metaLen);
    if (readSync(fd, metaBuf, 0, metaLen, FUSE_HEADER_SIZE) < metaLen) {
      throw new Error("Invalid .fuse file: incomplete metadata section");
    }
    return { metadata: metaBuf.toString("utf8"), codeLength, mapLength };
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * Writes a `.fuse` file atomically (temp file + rename).
 *
 * Creates parent directories if they don't exist. The write uses a
 * temporary file with a PID suffix that is renamed into place, so
 * readers never see a partially-written file.
 *
 * @param filePath Absolute path for the `.fuse` output file.
 * @param metadata Serialised JSON metadata string.
 * @param code Bundle source code (UTF-8).
 * @param map Sourcemap string, or `null` to omit the map section.
 */
export function writeFuseFile(filePath: string, metadata: string, code: string, map: string | null): void {
  const metaBuf = Buffer.from(metadata, "utf8");
  const codeBuf = Buffer.from(code, "utf8");
  const mapBuf = map ? Buffer.from(map, "utf8") : null;

  const totalSize = FUSE_HEADER_SIZE + metaBuf.length + codeBuf.length + (mapBuf?.length ?? 0);
  const buf = Buffer.alloc(totalSize);

  // Header
  buf.writeUInt32LE(FUSE_MAGIC, 0);
  buf.writeUInt32LE(metaBuf.length, 4);
  buf.writeUInt32LE(codeBuf.length, 8);
  buf.writeUInt32LE(mapBuf?.length ?? 0, 12);
  // [16..31] remain zeroed (reserved)

  // Body
  metaBuf.copy(buf, FUSE_HEADER_SIZE);
  codeBuf.copy(buf, FUSE_HEADER_SIZE + metaBuf.length);
  if (mapBuf) {
    mapBuf.copy(buf, FUSE_HEADER_SIZE + metaBuf.length + codeBuf.length);
  }

  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, buf);
  renameSync(tmpPath, filePath);
}
