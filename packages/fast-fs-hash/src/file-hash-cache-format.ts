/**
 * Binary format constants for the file-hash-cache on-disk and in-memory layout.
 *
 * ### On-disk layout
 *
 * ```
 * [header: 80 bytes, uncompressed]
 * [uncompressed payloads section, uncompressed]
 * [body: LZ4 compressed, or plain (BodyFormat in the magic)]
 * [trailer: 24 bytes — statsSinceNs, writtenAtNs, XXH3-64 checksum of every byte before it]
 * ```
 *
 * The header is 80 bytes (pure on-disk format, no in-memory-only fields).
 * The header is always readable without decompression. The uncompressed
 * payloads section sits directly after the header and is stored raw:
 * ```
 * [uncompressedPayloadDir: uncompressedPayloadItemCount × 4][uncompressed payload bytes]
 * ```
 * The body, decompressed, contains:
 * ```
 * [entries: fileCount × 48 bytes]
 * [compressedPayloadDir: compressedPayloadItemCount × 4 bytes]
 * [pathEnds: fileCount × 4 bytes]
 * [paths: pathsLen bytes]
 * [compressed payload bytes]
 * ```
 *
 * In-memory dataBuf is the disk layout with the body decompressed, starting at the next multiple of 8, and no trailer.
 *
 * ### CacheStateBuf
 *
 * Shared JS ↔ C++ per-instance communication buffer. Fixed 96-byte header
 * followed by the null-terminated UTF-8 cache path.
 *
 * @module
 * @internal
 */

/** Binary format magic ID — low 3 bytes are 'F','S','2'. The high byte is
 *  the body encoding (see {@link BodyFormat}). Mask the on-disk u32 with
 *  {@link MAGIC_ID_MASK} before comparing identity. */
export const MAGIC_ID = 0x00325346;

/** Mask for extracting the format ID (low 3 bytes) from the on-disk magic. */
export const MAGIC_ID_MASK = 0x00ffffff;

/** @deprecated Use {@link MAGIC_ID} with {@link MAGIC_ID_MASK} — the on-disk
 *  magic now carries a {@link BodyFormat} byte in its high 8 bits, so a raw
 *  equality compare against this value misses non-LZ4 bodies. */
export const MAGIC = MAGIC_ID;

/** Body encoding stored in the high byte of the magic word.
 *  Keep in sync with `BodyFormat` in
 *  `packages/fast-fs-hash/src/native/file-hash-cache/file-hash-cache-format.h`. */
export enum BodyFormat {
  /** LZ4-frame compressed body (default; matches pre-v0.0.3 layout). */
  LZ4 = 0,
  /** Body stored uncompressed (writer chose this when LZ4 didn't help). */
  PLAIN = 1,
}

/** Fixed on-disk header size in bytes. */
export const HEADER_SIZE = 80;

/** Header byte 4: User cache version (u32). */
export const H_VERSION = 4;

/** Header byte 8: Number of file entries (u32). */
export const H_FILE_COUNT = 8;

/** Header byte 12: Number of compressed payload items (u32). */
export const H_COMPRESSED_PAYLOAD_ITEM_COUNT = 12;

/** Header byte 16: Fingerprint (16 bytes xxHash3-128, or all-zero). */
export const H_FINGERPRINT_BYTE = 16;

/** Header byte 32: payloadValue0 (f64 LE). */
export const H_PAYLOAD0_BYTE = 32;

/** Header byte 40: payloadValue1 (f64 LE). */
export const H_PAYLOAD1_BYTE = 40;

/** Header byte 48: payloadValue2 (f64 LE). */
export const H_PAYLOAD2_BYTE = 48;

/** Header byte 56: payloadValue3 (f64 LE). */
export const H_PAYLOAD3_BYTE = 56;

/** Header byte 64: Byte length of the packed paths section (u32). */
export const H_PATHS_LEN = 64;

/** Header byte 68: Total byte length of compressed payloads (u32). */
export const H_COMPRESSED_PAYLOADS_LEN = 68;

/** Header byte 72: Number of uncompressed payload items (u32). */
export const H_UNCOMPRESSED_PAYLOAD_ITEM_COUNT = 72;

/** Header byte 76: Total byte length of uncompressed payloads (u32). */
export const H_UNCOMPRESSED_PAYLOADS_LEN = 76;

/** Fixed byte size of each file entry (48 bytes, 16-byte aligned). */
export const ENTRY_STRIDE = 48;

/** Maximum total compressed payload size (128 MiB, matches C++ CACHE_MAX_COMPRESSED_PAYLOADS). */
export const CACHE_MAX_COMPRESSED_PAYLOADS_SIZE = 128 * 1024 * 1024;

/** Maximum total uncompressed payload size (128 MiB, matches C++ CACHE_MAX_UNCOMPRESSED_PAYLOADS). */
export const CACHE_MAX_UNCOMPRESSED_PAYLOADS_SIZE = 128 * 1024 * 1024;

// - CacheStateBuf offsets

/** Size of the state buffer. */
export const STATE_HEADER_SIZE = 112;

/** Must match the native `CACHE_ABI_VERSION`; asserted at load so a stale binary
 *  can't silently misread the layout. Bump alongside any layout change here. */
export const CACHE_ABI_VERSION = 5;

/** State byte 0: fingerprint (16 bytes, JS→C++). */
export const S_FINGERPRINT = 0;

/** State byte 16: version (u32, JS→C++). */
export const S_VERSION = 16;

/** State byte 20: lockTimeoutMs (i32, JS→C++). */
export const S_LOCK_TIMEOUT = 20;

/** State byte 24: status (u32, C++→JS). */
export const S_STATUS = 24;

/** State byte 28: fileHandle (i32, C++↔JS, -1 = invalid). */
export const S_FILE_HANDLE = 28;

/** State byte 32: cacheFileStat0 (f64, C++→JS). */
export const S_CACHE_STAT0 = 32;

/** State byte 40: cacheFileStat1 (f64, C++→JS). */
export const S_CACHE_STAT1 = 40;

/** State byte 48: payloadValue0 (f64, JS→C++). */
export const S_PAYLOAD0 = 48;

/** State byte 56: payloadValue1 (f64, JS→C++). */
export const S_PAYLOAD1 = 56;

/** State byte 64: payloadValue2 (f64, JS→C++). */
export const S_PAYLOAD2 = 64;

/** State byte 72: payloadValue3 (f64, JS→C++). */
export const S_PAYLOAD3 = 72;

/** State byte 80: cancelFlag (u32, JS↔C++). */
export const S_CANCEL_FLAG = 80;

/** State byte 84: fileCount (u32, JS→C++). */
export const S_FILE_COUNT = 84;

/** State byte 88: racyTickMs (i32, JS→C++): FAST_FS_HASH_RACY_TICK_MS for the operation, -1 the default ticks. */
export const S_RACY_TICK_MS = 88;

/** State byte 92: flags (u32, JS→C++): {@link FLAG_RESOLVE_ONLY}, {@link FLAG_REUSE_LIST}. */
export const S_FLAGS = 92;

/** {@link S_FLAGS} bit for a cache write: resolve the entries, write nothing. */
export const FLAG_RESOLVE_ONLY = 1;

/** {@link S_FLAGS} bit for a cache open: the cache has no file list of its own, the disk's is taken. */
export const FLAG_REUSE_LIST = 2;
