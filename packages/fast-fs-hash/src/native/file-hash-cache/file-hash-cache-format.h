#ifndef _FAST_FS_HASH_FILE_HASH_CACHE_FORMAT_H
#define _FAST_FS_HASH_FILE_HASH_CACHE_FORMAT_H

/**
 * Binary format structs and constants for the file-hash-cache subsystem (C++).
 *
 * ### On-disk file format
 *
 * ```
 * [header:80 bytes, uncompressed]
 * [uncompressed payloads section, uncompressed]
 * [body: LZ4 compressed, or plain (BodyFormat in the magic)]
 * [trailer:24 — statsSinceNs, writtenAtNs, XXH3-64 checksum of every byte before it]
 * ```
 *
 * The header is always uncompressed — magic, version, fingerprint, and file count
 * can be validated without decompression. The uncompressed payloads section sits
 * directly after the header and is also stored raw on disk:
 * ```
 * [uncompressedPayloadDir: uncompressedPayloadItemCount × 4][uncompressed payload bytes]
 * ```
 * The body, decompressed, contains:
 * ```
 * [entries:n×48][compressedPayloadDir:m×4][pathEnds:n×4][paths:pathsLen][compressedPayloads]
 * ```
 *
 * In-memory dataBuf is the disk layout with the body decompressed and no trailer, and up to 7 padding bytes that
 * align the body's entries (CacheHeader::bodyOffset):
 * [header:80][uncompressed section][padding][body].
 * No trailing data — rootPath/cachePath are passed separately.
 * Per-file state lives in the top 3 bits of CacheEntry::ino (see cache-constants.h).
 *
 * Header (80 bytes, all little-endian, naturally aligned):
 *
 *   Offset  Size  Field
 *   ------  ----  ------------------------------------------------
 *     0      4    Magic: 0x00325346 — bytes 'F','S','2', 0x00
 *     4      4    User version (u32)
 *     8      4    File count (u32)
 *    12      4    compressedPayloadItemCount (u32)
 *    16     16    Fingerprint (16-byte xxHash3-128, or all-zero)
 *    32      8    payloadValue0 (f64 LE, user-defined payload)
 *    40      8    payloadValue1 (f64 LE, user-defined payload)
 *    48      8    payloadValue2 (f64 LE, user-defined payload)
 *    56      8    payloadValue3 (f64 LE, user-defined payload)
 *    64      4    Paths section byte length (u32)
 *    68      4    compressedPayloadsLen (u32, total byte length of compressed payloads)
 *    72      4    uncompressedPayloadItemCount (u32)
 *    76      4    uncompressedPayloadsLen (u32, total byte length of uncompressed payloads)
 *
 * ### CacheStateBuf (shared JS ↔ C++ per-instance communication buffer)
 *
 * Allocated per operation, 112 bytes. JS writes config fields before each C++ call; C++ writes result fields in OnOK
 * (JS thread). cachePath and rootPath are passed as separate arguments.
 *
 *   Offset  Size  Field
 *   ------  ----  ------------------------------------------------
 *     0     16    fingerprint (JS→C++, zeroed = none)
 *    16      4    version (u32, JS→C++)
 *    20      4    lockTimeoutMs (i32, JS→C++)
 *    24      4    status (u32, C++→JS)
 *    28      4    fileHandle (i32, C++↔JS, -1 = invalid)
 *    32      8    cacheFileStat0 (f64, C++→JS)
 *    40      8    cacheFileStat1 (f64, C++→JS)
 *    48      8    payloadValue0 (f64, JS→C++)
 *    56      8    payloadValue1 (f64, JS→C++)
 *    64      8    payloadValue2 (f64, JS→C++)
 *    72      8    payloadValue3 (f64, JS→C++)
 *    80      4    cancelFlag (u32, JS↔C++, volatile)
 *    84      4    fileCount (u32, JS→C++)
 *    88      4    racyTickMs (i32, JS→C++, -1 = the default ticks)
 *    92      4    flags (u32, JS→C++, bit 0 = resolveOnly, bit 1 = reuse the disk's file list)
 *    96      8    racySinceNs (u64, written by cacheOpen from the trailer, read by cacheWrite)
 *   104      8    racyWrittenNs (u64, likewise)
 */

#include "file-hash-cache/cache-constants.h"
#include "core/Hash128.h"
#include "io/PathIndex.h"

namespace fast_fs_hash {

  // On-disk file entry (48 bytes, 8-byte aligned)
  //
  // High 2 bits of `ino` encode per-file state in memory (see cache-constants.h).
  // stat_into() always clears these bits, so on-disk data is clean.

  struct CacheEntry {
    uint64_t ino;  //  0: inode number (high 2 bits = state in memory)
    uint64_t mtimeNs;  //  8: modification time (nanoseconds since epoch)
    uint64_t ctimeNs;  // 16: change time (nanoseconds since epoch)
    uint64_t size;  // 24: file size (full u64)
    Hash128 contentHash;  // 32: xxHash3-128 of file contents

    static constexpr size_t STRIDE = 48;
    static constexpr size_t PATH_END_SIZE = 4;

    static_assert((sizeof(uint64_t) * 4) + sizeof(Hash128) == STRIDE);

    FSH_FORCE_INLINE void clearStat() noexcept {
      this->ino = 0;
      this->mtimeNs = 0;
      this->ctimeNs = 0;
      this->size = 0;
    }

    FSH_FORCE_INLINE void writeStat(uint64_t pIno, uint64_t pMtimeNs, uint64_t pCtimeNs, uint64_t pSize) noexcept {
      this->ino = pIno;
      this->mtimeNs = pMtimeNs;
      this->ctimeNs = pCtimeNs;
      this->size = pSize;
    }
  };

  static_assert(sizeof(CacheEntry) == CacheEntry::STRIDE, "CacheEntry must be exactly 48 bytes");
  static_assert(offsetof(CacheEntry, ino) == 0);
  static_assert(offsetof(CacheEntry, mtimeNs) == 8);
  static_assert(offsetof(CacheEntry, ctimeNs) == 16);
  static_assert(offsetof(CacheEntry, size) == 24);
  static_assert(offsetof(CacheEntry, contentHash) == 32);

  /**
   * Body encoding flag, stored in the high byte of `CacheHeader::magic`.
   *
   * Format ID is the *low* 3 bytes of magic: 'F','S','2'. The high byte
   * encodes the body encoding so a reader can tell at a glance whether the
   * body section is LZ4-compressed or stored plain. Future encodings (zstd,
   * etc.) just append new values — also bump `CacheHeader::MAX_BODY_FORMAT`.
   *
   * Byte 3 = 0 is LZ4, the original body encoding.
   *
   * Keep in sync with `BodyFormat` in
   * `packages/fast-fs-hash/src/file-hash-cache-format.ts`.
   */
  enum class BodyFormat : uint8_t {
    LZ4 = 0,  // body is LZ4-frame compressed (default; matches pre-v0.0.3 layout)
    PLAIN = 1,  // body is stored uncompressed (writer chose this when LZ4 didn't help)
  };

  struct CacheHeader {
    uint32_t magic;  //  0: 'F','S','2',<BodyFormat> = 0x?? '2' 'S' 'F' LE
    uint32_t version;  //  4: user cache version
    uint32_t fileCount;  //  8: number of entries
    uint32_t compressedPayloadItemCount;  // 12: number of compressed payload items
    Hash128 fingerprint;  // 16: 16-byte xxHash3-128 (or all-zero)
    double userValue0;  // 32: f64 LE, user-defined
    double userValue1;  // 40: f64 LE, user-defined
    double userValue2;  // 48: f64 LE, user-defined
    double userValue3;  // 56: f64 LE, user-defined
    uint32_t pathsLen;  // 64: byte length of packed paths section
    uint32_t compressedPayloadsLen;  // 68: total byte length of compressed payloads
    uint32_t uncompressedPayloadItemCount;  // 72: number of uncompressed payload items
    uint32_t uncompressedPayloadsLen;  // 76: total byte length of uncompressed payloads

    static constexpr size_t SIZE = 80;

    /** Low 3 bytes of magic — the format ID. Body encoding lives in byte 3. */
    static constexpr uint32_t MAGIC_ID_MASK = 0x00FFFFFFU;
    // 'F','S','2' (low 3 bytes; high byte = BodyFormat). 'F','S','H' held content hashes in native byte order: such a
    // file reads as foreign, so it is rewritten rather than mixing two orders.
    static constexpr uint32_t MAGIC_ID = 0x00325346U;

    /** Highest BodyFormat value the current build recognizes. Tied to the
     *  enum below — adding a new BodyFormat that isn't reflected here will
     *  fail the static_assert at the end of this file. */
    static constexpr uint8_t MAX_BODY_FORMAT = static_cast<uint8_t>(BodyFormat::PLAIN);

    /** Build a magic word combining the format ID and a body encoding. */
    static constexpr uint32_t makeMagic(BodyFormat fmt) noexcept {
      return MAGIC_ID | (static_cast<uint32_t>(fmt) << 24);
    }

    /** Extract the body encoding from the magic. Returns the raw byte;
     *  caller compares against BodyFormat values. */
    FSH_FORCE_INLINE uint8_t bodyFormatByte() const noexcept { return static_cast<uint8_t>(this->magic >> 24); }

    /** Byte length of the uncompressed payloads section (dir + bytes).
     *  Sits between the header and the body section on disk and in memory. */
    FSH_FORCE_INLINE size_t uncompressedSectionSize() const noexcept {
      return (static_cast<size_t>(this->uncompressedPayloadItemCount) * 4) + this->uncompressedPayloadsLen;
    }

    /** Byte length of the decompressed body
     *  (entries + compressedPayloadDir + pathEnds + paths + compressedPayloads). */
    FSH_FORCE_INLINE size_t bodySize() const noexcept {
      return (static_cast<size_t>(this->fileCount) * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) +
        (static_cast<size_t>(this->compressedPayloadItemCount) * 4) + this->pathsLen + this->compressedPayloadsLen;
    }

    /** Offset of the decompressed body in the in-memory dataBuf: past the header and the uncompressed payloads
     *  section, whose length is any, rounded up to what the entries' u64 fields need. Mirrored by TS `bodyStart`. */
    static constexpr size_t bodyOffset(size_t uncompressedItemCount, size_t uncompressedPayloadsLen) noexcept {
      constexpr size_t MASK = alignof(CacheEntry) - 1;
      return (SIZE + (uncompressedItemCount * 4) + uncompressedPayloadsLen + MASK) & ~MASK;
    }

    /** Full dataBuf length: header + uncompressed section + padding + body. */
    FSH_FORCE_INLINE size_t totalSize() const noexcept {
      return bodyOffset(this->uncompressedPayloadItemCount, this->uncompressedPayloadsLen) + this->bodySize();
    }

    /** Validate header fields are within safe limits. Accepts any known
     *  BodyFormat; unknown formats are rejected (future-compat: a v0.0.3
     *  reader sees a v0.0.4 file with BodyFormat::ZSTD and treats it as
     *  corrupt/missing → caller rewrites in the current format). */
    FSH_FORCE_INLINE bool validateLimits() const noexcept {
      return (this->magic & MAGIC_ID_MASK) == MAGIC_ID && this->bodyFormatByte() <= MAX_BODY_FORMAT &&
        this->fileCount <= CACHE_MAX_FILE_COUNT && this->pathsLen <= CACHE_MAX_PATHS_LEN &&
        this->compressedPayloadItemCount <= CACHE_MAX_FILE_COUNT &&
        this->compressedPayloadsLen <= CACHE_MAX_COMPRESSED_PAYLOADS &&
        this->uncompressedPayloadItemCount <= CACHE_MAX_FILE_COUNT &&
        this->uncompressedPayloadsLen <= CACHE_MAX_UNCOMPRESSED_PAYLOADS && this->bodySize() <= CACHE_MAX_BODY_SIZE;
    }

    /** Validate packed-paths: monotonically increasing offsets, within bounds, no traversal. */
    inline bool packedPathsValid(const uint8_t * buf) const noexcept;
  };

  static_assert(sizeof(CacheHeader) == CacheHeader::SIZE, "CacheHeader must be exactly 80 bytes");

  /**
   * What closes a cache file on disk (not in dataBuf), little-endian: the start of the window the write's session took
   * its stats and hashes in (its open), when it was written, then XXH3-64 of every byte before `checksum`. An entry a
   * watcher vouched for keeps an earlier session's stat, whose own write already bounded it. The two times
   * bound the racily-clean entries (cacheEntryRacy); the checksum tells a whole write from a torn one.
   */
  struct CacheTrailer {
    uint64_t statsSinceNs;
    uint64_t writtenAtNs;
    uint64_t checksum;
  };
  static constexpr size_t CACHE_TRAILER_SIZE = 24;
  static_assert(sizeof(CacheTrailer) == CACHE_TRAILER_SIZE);
  static_assert(alignof(CacheHeader) <= 8 && alignof(CacheEntry) == 8, "TS bodyStart aligns the entries to 8 bytes");
  static_assert(offsetof(CacheHeader, magic) == 0);
  static_assert(offsetof(CacheHeader, version) == 4);
  static_assert(offsetof(CacheHeader, fileCount) == 8);
  static_assert(offsetof(CacheHeader, compressedPayloadItemCount) == 12);
  static_assert(offsetof(CacheHeader, fingerprint) == 16);
  static_assert(offsetof(CacheHeader, userValue0) == 32);
  static_assert(offsetof(CacheHeader, userValue1) == 40);
  static_assert(offsetof(CacheHeader, userValue2) == 48);
  static_assert(offsetof(CacheHeader, userValue3) == 56);
  static_assert(offsetof(CacheHeader, pathsLen) == 64);
  static_assert(offsetof(CacheHeader, compressedPayloadsLen) == 68);
  static_assert(offsetof(CacheHeader, uncompressedPayloadItemCount) == 72);
  static_assert(offsetof(CacheHeader, uncompressedPayloadsLen) == 76);

  /** Shared JS ↔ C++ per-instance communication buffer. */
  struct CacheStateBuf {
    Hash128 fingerprint;  //  0: 16-byte fingerprint (JS→C++, zeroed = none)
    uint32_t version;  // 16: user cache version (JS→C++)
    int32_t lockTimeoutMs;  // 20: lock timeout in ms (JS→C++, -1 = infinite)
    uint32_t status;  // 24: CacheStatus (C++→JS)
    int32_t fileHandle;  // 28: FfshFileHandle (C++↔JS, -1 = invalid)
    double cacheFileStat0;  // 32: xxHash128 of cache file stat (C++→JS)
    double cacheFileStat1;  // 40: (C++→JS)
    double userValue0;  // 48: f64 (JS→C++)
    double userValue1;  // 56: f64 (JS→C++)
    double userValue2;  // 64: f64 (JS→C++)
    double userValue3;  // 72: f64 (JS→C++)
    uint32_t cancelFlag;  // 80: 0=running, 1=cancelled (JS↔C++, volatile read)
    uint32_t fileCount;  // 84: number of file entries (JS→C++)
    int32_t racyTickMs;  // 88: FAST_FS_HASH_RACY_TICK_MS for this session (JS→C++), -1 the default ticks
    uint32_t flags;  // 92: CACHE_FLAG_RESOLVE_ONLY, CACHE_FLAG_REUSE_LIST
    uint64_t racySinceNs;  // 96: the opened file's trailer stat window (open→write), for cacheEntryRacy
    uint64_t racyWrittenNs;  // 104

    static constexpr size_t HEADER_SIZE = 112;

    /** Whether an entry whose stored stat still matches is racily clean, so its hash must be checked anyway. */
    FSH_FORCE_INLINE bool racy(uint64_t mtimeNs, uint64_t ctimeNs) const noexcept;

    /** Cancel byte pointer for LockCancel (volatile read from pool thread). */
    FSH_FORCE_INLINE const volatile uint8_t * cancelByte() const noexcept {
      return reinterpret_cast<const volatile uint8_t *>(&this->cancelFlag);
    }

    /** Whether fingerprint is set (non-zero). */
    FSH_FORCE_INLINE bool hasFingerprint() const noexcept { return !this->fingerprint.is_zero(); }
  };

  static_assert(offsetof(CacheStateBuf, fingerprint) == 0);
  static_assert(offsetof(CacheStateBuf, version) == 16);
  static_assert(offsetof(CacheStateBuf, lockTimeoutMs) == 20);
  static_assert(offsetof(CacheStateBuf, status) == 24);
  static_assert(offsetof(CacheStateBuf, fileHandle) == 28);
  static_assert(offsetof(CacheStateBuf, cacheFileStat0) == 32);
  static_assert(offsetof(CacheStateBuf, cacheFileStat1) == 40);
  static_assert(offsetof(CacheStateBuf, userValue0) == 48);
  static_assert(offsetof(CacheStateBuf, userValue1) == 56);
  static_assert(offsetof(CacheStateBuf, userValue2) == 64);
  static_assert(offsetof(CacheStateBuf, userValue3) == 72);
  static_assert(offsetof(CacheStateBuf, cancelFlag) == 80);
  static_assert(offsetof(CacheStateBuf, fileCount) == 84);
  static_assert(offsetof(CacheStateBuf, racyTickMs) == 88);
  static_assert(offsetof(CacheStateBuf, flags) == 92);
  static_assert(offsetof(CacheStateBuf, racySinceNs) == 96);
  static_assert(offsetof(CacheStateBuf, racyWrittenNs) == 104);
  static_assert(CacheStateBuf::HEADER_SIZE == 112);
  static_assert(alignof(CacheStateBuf) <= 8, "JS allocates it in Node's Buffer pool, whose slices are 8-byte aligned");

  // Bump on any state-buffer, on-disk or in-memory dataBuf layout change, so a stale native binary
  // paired with newer JS fails the load-time guard instead of misreading fields.
  static constexpr uint32_t CACHE_ABI_VERSION = 5;

  // STALE vs STALE_VERSION: both keep the on-disk buffer readable so callers
  // can migrate payloads. STALE = fingerprint differs (same version);
  // STALE_VERSION = version differs (caller may need version-aware migration).
  enum class CacheStatus : uint8_t {
    UP_TO_DATE = 0,
    CHANGED = 1,
    STALE = 2,
    MISSING = 3,
    STATS_DIRTY = 4,
    LOCK_FAILED = 5,
    STALE_VERSION = 6,
  };

  /** Generic slice of a JS buffer (ptr + len), used for both payload arrays. */
  struct PayloadSlice {
    const uint8_t * ptr = nullptr;
    size_t len = 0;
  };

  /** Cast a raw buffer pointer to CacheStateBuf. */
  FSH_FORCE_INLINE CacheStateBuf * stateOf(uint8_t * buf) { return reinterpret_cast<CacheStateBuf *>(buf); }
  FSH_FORCE_INLINE const CacheStateBuf * stateOf(const uint8_t * buf) {
    return reinterpret_cast<const CacheStateBuf *>(buf);
  }

  FSH_FORCE_INLINE CacheHeader * headerOf(uint8_t * buf) { return reinterpret_cast<CacheHeader *>(buf); }
  FSH_FORCE_INLINE const CacheHeader * headerOf(const uint8_t * buf) {
    return reinterpret_cast<const CacheHeader *>(buf);
  }

  // - Uncompressed payloads section (sits directly after the header)

  FSH_FORCE_INLINE uint32_t * uncompressedPayloadDirOf(uint8_t * buf) {
    return reinterpret_cast<uint32_t *>(buf + CacheHeader::SIZE);
  }
  FSH_FORCE_INLINE const uint32_t * uncompressedPayloadDirOf(const uint8_t * buf) {
    return reinterpret_cast<const uint32_t *>(buf + CacheHeader::SIZE);
  }

  FSH_FORCE_INLINE uint8_t * uncompressedPayloadBytesOf(uint8_t * buf, size_t uncompressedItemCount) {
    return buf + CacheHeader::SIZE + (uncompressedItemCount * 4);
  }
  FSH_FORCE_INLINE const uint8_t * uncompressedPayloadBytesOf(const uint8_t * buf, size_t uncompressedItemCount) {
    return buf + CacheHeader::SIZE + (uncompressedItemCount * 4);
  }

  // - Body accessors (inside the LZ4-decompressed body)

  FSH_FORCE_INLINE uint8_t * bodyOf(uint8_t * buf, size_t uncompressedItemCount, size_t uncompressedPayloadsLen) {
    return buf + CacheHeader::bodyOffset(uncompressedItemCount, uncompressedPayloadsLen);
  }
  FSH_FORCE_INLINE const uint8_t * bodyOf(
    const uint8_t * buf, size_t uncompressedItemCount, size_t uncompressedPayloadsLen
  ) {
    return buf + CacheHeader::bodyOffset(uncompressedItemCount, uncompressedPayloadsLen);
  }

  FSH_FORCE_INLINE CacheEntry * entriesOf(uint8_t * buf, size_t uncompressedItemCount, size_t uncompressedPayloadsLen) {
    return reinterpret_cast<CacheEntry *>(bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen));
  }
  FSH_FORCE_INLINE const CacheEntry * entriesOf(
    const uint8_t * buf, size_t uncompressedItemCount, size_t uncompressedPayloadsLen
  ) {
    return reinterpret_cast<const CacheEntry *>(bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen));
  }

  FSH_FORCE_INLINE uint8_t * compressedPayloadDirOf(
    uint8_t * buf, size_t fileCount, size_t uncompressedItemCount, size_t uncompressedPayloadsLen
  ) {
    return bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) + (fileCount * CacheEntry::STRIDE);
  }
  FSH_FORCE_INLINE const uint8_t * compressedPayloadDirOf(
    const uint8_t * buf, size_t fileCount, size_t uncompressedItemCount, size_t uncompressedPayloadsLen
  ) {
    return bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) + (fileCount * CacheEntry::STRIDE);
  }

  FSH_FORCE_INLINE uint32_t * pathEndsOf(
    uint8_t * buf,
    size_t fileCount,
    size_t compressedItemCount,
    size_t uncompressedItemCount,
    size_t uncompressedPayloadsLen
  ) {
    return reinterpret_cast<uint32_t *>(
      bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) + (fileCount * CacheEntry::STRIDE) +
      (compressedItemCount * 4)
    );
  }
  FSH_FORCE_INLINE const uint32_t * pathEndsOf(
    const uint8_t * buf,
    size_t fileCount,
    size_t compressedItemCount,
    size_t uncompressedItemCount,
    size_t uncompressedPayloadsLen
  ) {
    return reinterpret_cast<const uint32_t *>(
      bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) + (fileCount * CacheEntry::STRIDE) +
      (compressedItemCount * 4)
    );
  }

  FSH_FORCE_INLINE uint8_t * pathsOf(
    uint8_t * buf,
    size_t fileCount,
    size_t compressedItemCount,
    size_t uncompressedItemCount,
    size_t uncompressedPayloadsLen
  ) {
    return bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) +
      (fileCount * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) + (compressedItemCount * 4);
  }
  FSH_FORCE_INLINE const uint8_t * pathsOf(
    const uint8_t * buf,
    size_t fileCount,
    size_t compressedItemCount,
    size_t uncompressedItemCount,
    size_t uncompressedPayloadsLen
  ) {
    return bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) +
      (fileCount * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) + (compressedItemCount * 4);
  }

  FSH_FORCE_INLINE uint8_t * compressedPayloadBytesOf(
    uint8_t * buf,
    size_t fileCount,
    size_t compressedItemCount,
    size_t pathsLen,
    size_t uncompressedItemCount,
    size_t uncompressedPayloadsLen
  ) {
    return bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) +
      (fileCount * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) + (compressedItemCount * 4) + pathsLen;
  }
  FSH_FORCE_INLINE const uint8_t * compressedPayloadBytesOf(
    const uint8_t * buf,
    size_t fileCount,
    size_t compressedItemCount,
    size_t pathsLen,
    size_t uncompressedItemCount,
    size_t uncompressedPayloadsLen
  ) {
    return bodyOf(buf, uncompressedItemCount, uncompressedPayloadsLen) +
      (fileCount * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) + (compressedItemCount * 4) + pathsLen;
  }

  inline bool CacheHeader::packedPathsValid(const uint8_t * buf) const noexcept {
    const uint32_t files = this->fileCount;
    if (files == 0) {
      return true;
    }
    const uint32_t pLen = this->pathsLen;
    const size_t uic = this->uncompressedPayloadItemCount;
    const size_t uplen = this->uncompressedPayloadsLen;
    const uint32_t * pathEnds = pathEndsOf(buf, files, this->compressedPayloadItemCount, uic, uplen);
    const uint8_t * paths = pathsOf(buf, files, this->compressedPayloadItemCount, uic, uplen);
    // Bulk NUL check over the whole paths region (libc memchr is SIMD-accelerated);
    // per-segment validation below relies on this and skips the byte-level NUL scan.
    if (pLen > 0 && memchr(paths, '\0', pLen) != nullptr) {
      return false;
    }
    uint32_t prevEnd = 0;
    for (uint32_t i = 0; i < files; ++i) {
      const uint32_t endOff = pathEnds[i];
      if (endOff < prevEnd || endOff > pLen) {
        return false;
      }
      const uint32_t segLen = endOff - prevEnd;
      if (segLen == 0 || is_unsafe_relative_path(paths + prevEnd, segLen)) {
        return false;
      }
      prevEnd = endOff;
    }
    return true;
  }

  // Drift guard: bump MAX_BODY_FORMAT whenever you add a new BodyFormat value.
  // (Update the TS enum + MAX_BODY_FORMAT_BYTE alongside.)
  static_assert(
    CacheHeader::MAX_BODY_FORMAT == static_cast<uint8_t>(BodyFormat::PLAIN),
    "MAX_BODY_FORMAT must equal the highest declared BodyFormat value"
  );

}  // namespace fast_fs_hash

#endif
