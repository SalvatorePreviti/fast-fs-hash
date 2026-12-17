#ifndef _FAST_FS_HASH_CACHE_HELPERS_H
#define _FAST_FS_HASH_CACHE_HELPERS_H

#include "file-hash-cache/file-hash-cache-format.h"
#include "core/OwnedBuf.h"
#include "file-hash-cache/ParsedPayloads.h"
#include "file-hash-cache/cache-constants.h"
#include "io/FfshFile.h"

#include <algorithm>
#include <chrono>
#include <lz4.h>

namespace fast_fs_hash {

  /** XXH3-128 of a cache file's stat fields, packed into two f64 slots. Identity: matching pair ⇒ file bytes are
   *  bit-identical to last write (under the flock held by every writer). One exponent bit of each is clear: all set
   *  make a NaN, which never equals itself. */
  FSH_FORCE_INLINE void hashCacheFileStat(const CacheEntry & st, double * statOut) noexcept {
    const uint64_t fields[4] = {st.ino & INO_VALUE_MASK, st.ctimeNs, st.mtimeNs, st.size};
    Hash128 hash;
    hash.from_xxh128(XXH3_128bits(fields, sizeof(fields)));
    uint64_t bits[2];
    memcpy(bits, hash.bytes, sizeof(bits));
    bits[0] &= ~(1ULL << 62);
    bits[1] &= ~(1ULL << 62);
    memcpy(statOut, bits, sizeof(bits));
  }

  /** fstat + hash. Writes [0, 0] on stat failure. */
  inline void stampCacheFileStat(double * statOut, int fd) noexcept {
    CacheEntry tmp{};
    if (FfshFile::fstat_into(fd, tmp)) {
      hashCacheFileStat(tmp, statOut);
    } else {
      statOut[0] = 0;
      statOut[1] = 0;
    }
  }

  /** The wall clock in unix nanoseconds, the unit of every CacheEntry time. */
  inline uint64_t cacheNowNs() noexcept {
    return static_cast<uint64_t>(
      std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::system_clock::now().time_since_epoch()).count()
    );
  }

  /**
   * Git's racily-clean rule: an entry whose stored mtime or ctime falls within one timestamp tick of the window its
   * write's stats were taken in ([statsSinceNs - tick, writtenAtNs + tick]) could have been rewritten after its hash
   * inside that tick, keeping size, times and inode, so a matching stat does not vouch for it: whoever compares the
   * stat (the open, or the write for an entry the open left) re-hashes it.
   * `tickNs`: 0 turns the rule off, negative is the default, 20 ms (Linux jiffies, Windows' clock), or 2 s for an
   * entry whose times are whole seconds (HFS+ keeps 1 s, FAT 2 s).
   */
  FSH_FORCE_INLINE bool cacheEntryRacy(
    uint64_t mtimeNs, uint64_t ctimeNs, uint64_t statsSinceNs, uint64_t writtenAtNs, int64_t tickNs
  ) noexcept {
    constexpr uint64_t WIDE = 2000000000ULL;
    const uint64_t maxTick = tickNs > 0 ? static_cast<uint64_t>(tickNs) : WIDE;
    const uint64_t low = statsSinceNs > maxTick ? statsSinceNs - maxTick : 0;
    const uint64_t high = writtenAtNs + maxTick;
    const bool mIn = mtimeNs >= low && mtimeNs <= high;
    const bool cIn = ctimeNs >= low && ctimeNs <= high;
    if ((!mIn && !cIn) || tickNs == 0) [[likely]] {  // an old file: two compares
      return false;
    }
    if (tickNs > 0 || (mtimeNs % 1000000000ULL == 0 && ctimeNs % 1000000000ULL == 0)) {
      return true;
    }
    constexpr uint64_t TICK = 20000000ULL;
    const uint64_t lo20 = statsSinceNs > TICK ? statsSinceNs - TICK : 0;
    const uint64_t hi20 = writtenAtNs + TICK;
    return (mtimeNs >= lo20 && mtimeNs <= hi20) || (ctimeNs >= lo20 && ctimeNs <= hi20);
  }

  FSH_FORCE_INLINE bool CacheStateBuf::racy(uint64_t mtimeNs, uint64_t ctimeNs) const noexcept {
    const int64_t tickNs = this->racyTickMs < 0 ? -1 : static_cast<int64_t>(this->racyTickMs) * 1000000;
    return cacheEntryRacy(mtimeNs, ctimeNs, this->racySinceNs, this->racyWrittenNs, tickNs);
  }

  /** Initial threads for CacheOpen stat-match (stat-only is kernel-bound, 4 is optimal). */
  static constexpr int MAX_OPEN_THREADS = 4;

  /** Max threads for cache I/O (stat + read + hash). Used by CacheWriter/CacheWriteNew,
   *  and as the expand ceiling for CacheOpen when it detects files needing hash. */
  static constexpr int MAX_CACHE_IO_THREADS = 8;

  /** Minimum bytes LZ4 must shrink the body by for the writer to prefer it
   *  over the PLAIN encoding. Below this threshold the decompression CPU
   *  cost on every open isn't worth the few-byte disk savings. */
  static constexpr size_t LZ4_WIN_MARGIN_BYTES = 16;

  /** Compute batch size for work-stealing and clamp threadCount to useful range. */
  inline size_t computeBatchSize(int & threadCount, size_t fileCount) {
    const size_t batch = std::clamp(fileCount / static_cast<size_t>(threadCount * 8), size_t{4}, size_t{64});

    const int maxUseful = static_cast<int>((fileCount + batch - 1) / batch);
    threadCount = std::min(threadCount, maxUseful);
    if (threadCount < 1) [[unlikely]] {
      threadCount = 1;
    }

    return batch;
  }

  /**
   * Write [header][uncompressed section][body][trailer] to a locked fd. The trailer (CacheTrailer) records
   * `statsSinceNs` and this write's time for the racily-clean rule, and a checksum of every byte before it, how a
   * reader tells a whole write from one torn by a crash or a failed `writev` (the file is rewritten in place: a rename
   * would break the flock held on its inode).
   *
   * The body is tried with LZ4. If LZ4 fails to shrink it (incompressible
   * payload, very small body), the body is written plain. Either way the
   * chosen encoding is stamped into the magic byte (see BodyFormat) so the
   * reader knows whether to decompress.
   *
   * Closes the fd when done (or on error). On success, writes cache file
   * stat hash to statOut[0..1].
   *
   * @param hdr          Header (magic stamped here in place).
   * @param uncompressed Pointer to the uncompressed payloads section (may be null if uncSize==0).
   * @param uncSize      Byte length of the uncompressed section (dir + payload bytes).
   * @param body         Pointer to the body to encode (may be empty).
   * @param bodyLen      Byte length of the body.
   * @param file         Locked fd — closed by this function.
   * @param statOut      Output: cache file stat hash [stat0, stat1].
   * @param statsSinceNs No stat or hash this write's session took is older (the trailer's racily-clean bound).
   */
  inline bool compressAndWriteCache(
    CacheHeader * hdr,
    const uint8_t * uncompressed,
    size_t uncSize,
    const uint8_t * body,
    size_t bodyLen,
    FfshFile & file,
    double * statOut,
    uint64_t statsSinceNs
  ) noexcept {
    if (bodyLen > CACHE_MAX_BODY_SIZE) [[unlikely]] {
      file.unlock_close();
      return false;
    }

    const int srcSize = static_cast<int>(bodyLen);

    // Choose body encoding. LZ4 is only attempted when the body is large
    // enough that it can plausibly beat plain by LZ4_WIN_MARGIN_BYTES — for
    // smaller bodies the compressBound alloc + LZ4 call is pure waste.
    OwnedBuf<> lz4Scratch;
    BodyFormat fmt = BodyFormat::PLAIN;
    size_t bodyOutLen = bodyLen;
    const uint8_t * bodyOutPtr = body;
    // Cap the LZ4 output at the accept threshold (must beat plain by the margin):
    // LZ4 then returns 0 the moment it can't fit — exactly the "use PLAIN" outcome —
    // and the scratch allocates below srcSize instead of the worst-case compressBound.
    const int lz4DstCap = srcSize - static_cast<int>(LZ4_WIN_MARGIN_BYTES) - 1;
    if (lz4DstCap > 0) {
      lz4Scratch = OwnedBuf<>::alloc(static_cast<size_t>(lz4DstCap));
      if (!lz4Scratch) [[unlikely]] {
        file.unlock_close();
        return false;
      }
      const int compressedSize = LZ4_compress_fast(
        reinterpret_cast<const char *>(body), reinterpret_cast<char *>(lz4Scratch.ptr), srcSize, lz4DstCap, 2
      );

      if (compressedSize > 0) {
        fmt = BodyFormat::LZ4;
        bodyOutLen = static_cast<size_t>(compressedSize);
        bodyOutPtr = lz4Scratch.ptr;
      } else {
        lz4Scratch.reset();  // LZ4 lost — release before writev
      }
    }

    hdr->magic = CacheHeader::makeMagic(fmt);
    const bool hasUnc = uncSize > 0 && (uncompressed != nullptr);
    const size_t actualFileSize = CacheHeader::SIZE + (hasUnc ? uncSize : 0) + bodyOutLen + CACHE_TRAILER_SIZE;
    CacheTrailer trailer{.statsSinceNs = statsSinceNs, .writtenAtNs = cacheNowNs(), .checksum = 0};
    XXH3_state_t checksumState;
    XXH3_64bits_reset(&checksumState);
    XXH3_64bits_update(&checksumState, hdr, CacheHeader::SIZE);
    if (hasUnc) {
      XXH3_64bits_update(&checksumState, uncompressed, uncSize);
    }
    XXH3_64bits_update(&checksumState, bodyOutPtr, bodyOutLen);
    XXH3_64bits_update(&checksumState, &trailer, offsetof(CacheTrailer, checksum));
    trailer.checksum = XXH3_64bits_digest(&checksumState);

    if (!file) [[unlikely]] {
      return false;
    }

    file.preallocate(actualFileSize);

    // POSIX writev gathers the three segments in one syscall straight from
    // the source pointers — no staged outBuf, no memcpys. Win32 has no
    // kernel gather for regular files; its write_all_vec stages internally.
    FfshIoVec iov[4];
    int n = 0;
    iov[n++] = {.iov_base = hdr, .iov_len = CacheHeader::SIZE};
    if (hasUnc) {
      // iovec.iov_base is void * by POSIX; writev only reads it
      // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
      iov[n++] = {.iov_base = const_cast<uint8_t *>(uncompressed), .iov_len = uncSize};
    }
    if (bodyOutLen > 0) {
      // iovec.iov_base is void * by POSIX; writev only reads it
      // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
      iov[n++] = {.iov_base = const_cast<uint8_t *>(bodyOutPtr), .iov_len = bodyOutLen};
    }
    iov[n++] = {.iov_base = &trailer, .iov_len = CACHE_TRAILER_SIZE};
    bool ok = file.seek(0) && file.write_all_vec(iov, n);
    ok = ok && file.truncate(actualFileSize);

    if (ok && (statOut != nullptr)) {
      stampCacheFileStat(statOut, file.fd);
    }

    file.unlock_close();
    return ok;
  }

  /**
   * Assemble the uncompressed section and compressed body from the in-memory
   * dataBuf, then write them to the locked fd.
   *
   * The in-memory dataBuf layout depends on how many uncompressed/compressed
   * items were present when it was built (this affects where the body starts
   * and where pathEnds/paths live inside the body). When writing, the new
   * counts may differ — so this function reads the body using the OLD layout
   * offsets and assembles a fresh uncompressed section + fresh body using the
   * NEW counts.
   *
   * @param buf          In-memory dataBuf.
   * @param hdr          Header within buf. Updated in-place.
   * @param fc           File count.
   * @param prevCompCount     Previous compressed item count (for reading current body).
   * @param prevUncCount      Previous uncompressed item count (for reading current body).
   * @param prevUncBytesLen   Previous uncompressed payload bytes length (for reading current body).
   * @param compressed   New compressed payloads to embed (may differ from previous).
   * @param uncompressed New uncompressed payloads to embed (may differ from previous).
   * @param file         Locked fd — closed by this function.
   * @param statOut      Output: cache file stat hash [stat0, stat1]. Written on success.
   * @param statsSinceNs No stat or hash this write's session took is older (the trailer's racily-clean bound).
   */
  inline bool assembleAndWriteCache(
    uint8_t * buf,
    CacheHeader * hdr,
    uint32_t fileCount,
    uint32_t prevCompCount,
    uint32_t prevUncCount,
    uint32_t prevUncBytesLen,
    const ParsedPayloads & compressed,
    const ParsedPayloads & uncompressed,
    FfshFile & file,
    double * statOut,
    uint64_t statsSinceNs
  ) noexcept {
    // - Compute new compressed section sizes
    const size_t newCompCount = compressed.count();
    const auto * compItems = compressed.data();
    const bool hasComp = newCompCount > 0 && newCompCount <= CACHE_MAX_FILE_COUNT && (compItems != nullptr);

    size_t compDirSize = 0;
    size_t compBytesLen = 0;
    if (hasComp) {
      compDirSize = newCompCount * 4;
      uint64_t cumulative = 0;
      for (size_t i = 0; i < newCompCount; ++i) {
        cumulative += compItems[i].len;
      }
      if (cumulative > CACHE_MAX_COMPRESSED_PAYLOADS) [[unlikely]] {
        file.unlock_close();
        return false;
      }
      compBytesLen = static_cast<size_t>(cumulative);
    }

    // - Compute new uncompressed section sizes
    const size_t newUncCount = uncompressed.count();
    const auto * uncItems = uncompressed.data();
    const bool hasUnc = newUncCount > 0 && newUncCount <= CACHE_MAX_FILE_COUNT && (uncItems != nullptr);

    size_t uncDirSize = 0;
    size_t uncBytesLen = 0;
    if (hasUnc) {
      uncDirSize = newUncCount * 4;
      uint64_t cumulative = 0;
      for (size_t i = 0; i < newUncCount; ++i) {
        cumulative += uncItems[i].len;
      }
      if (cumulative > CACHE_MAX_UNCOMPRESSED_PAYLOADS) [[unlikely]] {
        file.unlock_close();
        return false;
      }
      uncBytesLen = static_cast<size_t>(cumulative);
    }

    const size_t uncSectionSize = uncDirSize + uncBytesLen;

    // - Update header
    hdr->compressedPayloadItemCount = static_cast<uint32_t>(newCompCount);
    hdr->compressedPayloadsLen = static_cast<uint32_t>(compBytesLen);
    hdr->uncompressedPayloadItemCount = static_cast<uint32_t>(newUncCount);
    hdr->uncompressedPayloadsLen = static_cast<uint32_t>(uncBytesLen);

    // - Read source path data using PREVIOUS in-memory layout
    const uint32_t * inMemPe = pathEndsOf(buf, fileCount, prevCompCount, prevUncCount, prevUncBytesLen);
    const uint8_t * inMemPaths = pathsOf(buf, fileCount, prevCompCount, prevUncCount, prevUncBytesLen);
    const CacheEntry * inMemEntries = entriesOf(buf, prevUncCount, prevUncBytesLen);
    const uint32_t inMemPathsLen = hdr->pathsLen;
    const size_t entriesLen = static_cast<size_t>(fileCount) * CacheEntry::STRIDE;
    const size_t peSize = static_cast<size_t>(fileCount) * 4;

    const size_t bodyTotal = entriesLen + compDirSize + peSize + inMemPathsLen + compBytesLen;

    OwnedBuf<> uncBuf;
    uint8_t * uncPtr = nullptr;
    if (uncSectionSize > 0) {
      uncBuf = OwnedBuf<>::alloc(uncSectionSize);
      if (!uncBuf) [[unlikely]] {
        file.unlock_close();
        return false;
      }
      uncPtr = uncBuf.ptr;
      if (hasUnc) {
        auto * dir = reinterpret_cast<uint32_t *>(uncPtr);
        uint8_t * bytesDst = uncPtr + uncDirSize;
        uint32_t cumulative = 0;
        for (size_t i = 0; i < newUncCount; ++i) {
          const size_t itemLen = uncItems[i].len;
          if (itemLen > 0) {
            memcpy(bytesDst + cumulative, uncItems[i].ptr, itemLen);
          }
          cumulative += static_cast<uint32_t>(itemLen);
          dir[i] = cumulative;
        }
      }
    }

    // - Assemble the new body
    if (bodyTotal == 0) {
      return compressAndWriteCache(hdr, uncPtr, uncSectionSize, nullptr, 0, file, statOut, statsSinceNs);
    }
    const OwnedBuf<> body = OwnedBuf<>::alloc(bodyTotal);
    if (!body) [[unlikely]] {
      file.unlock_close();
      return false;
    }

    uint8_t * dst = body.ptr;
    memcpy(dst, inMemEntries, entriesLen);
    auto * diskEntries = reinterpret_cast<CacheEntry *>(dst);
    for (uint32_t i = 0; i < fileCount; ++i) {
      diskEntries[i].ino &= INO_VALUE_MASK;
    }
    dst += entriesLen;

    if (hasComp) {
      auto * dir = reinterpret_cast<uint32_t *>(dst);
      uint32_t cumulative = 0;
      for (size_t i = 0; i < newCompCount; ++i) {
        cumulative += static_cast<uint32_t>(compItems[i].len);
        dir[i] = cumulative;
      }
      dst += compDirSize;
    }

    memcpy(dst, inMemPe, peSize);
    dst += peSize;
    memcpy(dst, inMemPaths, inMemPathsLen);
    dst += inMemPathsLen;

    for (size_t i = 0; i < newCompCount; ++i) {
      const size_t itemLen = compItems[i].len;
      if (itemLen > 0) {
        memcpy(dst, compItems[i].ptr, itemLen);
        dst += itemLen;
      }
    }

    return compressAndWriteCache(hdr, uncPtr, uncSectionSize, body.ptr, bodyTotal, file, statOut, statsSinceNs);
  }

}  // namespace fast_fs_hash

#endif
