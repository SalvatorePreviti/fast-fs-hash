/**
 * cache-build.h — Build a new dataBuf from encoded paths.
 * Pure buffer construction, no disk I/O, no stat-match, no threading.
 */

#ifndef _FAST_FS_HASH_CACHE_BUILD_H
#define _FAST_FS_HASH_CACHE_BUILD_H

#include "file-hash-cache-format.h"
#include "OwnedBuf.h"

namespace fast_fs_hash {

  /**
   * Check if encoded paths match the pathEnds+paths in a dataBuf.
   *
   * Two representations of the same file list:
   *   - `encoded`: NUL-separated flat buffer ("a.ts\0b.ts\0c.ts\0")
   *   - `dataBuf`: header + uncompressed section + body (entries + pathEnds[] + packed paths)
   *
   * Single pass using pathEnds offsets for O(1) per-segment length,
   * then memcmp + NUL-position verification. This double-checks that
   * the encoded input is well-formed (correct NUL placement).
   *
   * @param encoded     NUL-separated file paths from JS.
   * @param encodedLen  Total byte length of encoded (paths + NULs).
   * @param fileCount   Expected number of files.
   * @param dataBuf     Existing in-memory cache buffer.
   * @return true if the file lists are identical.
   */
  inline bool pathsMatch(
    const uint8_t * encoded, size_t encodedLen, uint32_t fileCount, const uint8_t * dataBuf
  ) noexcept {
    if (fileCount == 0 || fileCount > CACHE_MAX_FILE_COUNT) {
      return false;
    }

    const auto * hdr = headerOf(dataBuf);
    if (hdr->fileCount != fileCount) {
      return false;
    }

    const uint32_t pathsLen = hdr->pathsLen;
    // encodedLen must equal pathBytes + one NUL per file
    if (encodedLen != static_cast<size_t>(pathsLen) + fileCount) {
      return false;
    }

    const size_t cic = hdr->compressedPayloadItemCount;
    const size_t uic = hdr->uncompressedPayloadItemCount;
    const size_t uplen = hdr->uncompressedPayloadsLen;
    const uint32_t * pathEnds = pathEndsOf(dataBuf, fileCount, cic, uic, uplen);
    const uint8_t * paths = pathsOf(dataBuf, fileCount, cic, uic, uplen);
    const uint8_t * cursor = encoded;
    uint32_t prevEnd = 0;

    for (uint32_t i = 0; i < fileCount; ++i) {
      const uint32_t end = pathEnds[i];
      if (end < prevEnd || end > pathsLen) [[unlikely]] {
        return false;
      }
      const uint32_t segLen = end - prevEnd;
      if (cursor[segLen] != 0) {
        return false;
      }
      if (segLen > 0 && memcmp(cursor, paths + prevEnd, segLen) != 0) {
        return false;
      }
      cursor += segLen + 1;
      prevEnd = end;
    }

    return true;
  }

  /**
   * Build a new dataBuf from encoded paths. Allocates:
   *   [header:80]
   *   [uncompressedDir:uic×4][uncompressed bytes:uplen]
   *   [entries:n×48][compressedDir:cic×4][pathEnds:n×4][paths][compressed bytes:cplen]
   *
   * Space is pre-allocated for both payload sections. Only fills header fields
   * and path data. Entries, dirs, and payload bytes are zeroed.
   * On failure, returns an empty OwnedBuf.
   */
  inline OwnedBuf<> buildCacheDataBuf(
    const uint8_t * encoded_paths,
    size_t encoded_len,
    uint32_t fileCount,
    uint32_t compressedItemCount = 0,
    uint32_t compressedPayloadsLen = 0,
    uint32_t uncompressedItemCount = 0,
    uint32_t uncompressedPayloadsLen = 0
  ) noexcept {
    if (fileCount == 0) {
      // Even with zero files the payload sections need their space, so that the header slots match.
      const size_t extras = (static_cast<size_t>(uncompressedItemCount) * 4) + uncompressedPayloadsLen +
        (static_cast<size_t>(compressedItemCount) * 4) + compressedPayloadsLen;
      auto buf = OwnedBuf<>::calloc(CacheHeader::SIZE + extras);
      if (!buf) [[unlikely]] {
        return {};
      }
      auto * hdr = headerOf(buf.ptr);
      hdr->magic = CacheHeader::makeMagic(BodyFormat::LZ4);
      hdr->compressedPayloadItemCount = compressedItemCount;
      hdr->compressedPayloadsLen = compressedPayloadsLen;
      hdr->uncompressedPayloadItemCount = uncompressedItemCount;
      hdr->uncompressedPayloadsLen = uncompressedPayloadsLen;
      return buf;
    }

    if (fileCount > CACHE_MAX_FILE_COUNT) {
      return {};
    }

    const PathIndex<true> idx(encoded_paths, encoded_len, fileCount);
    if (idx.oom() || idx.has_unsafe() || idx.count != fileCount) {
      return {};
    }

    const size_t totalPathBytes = encoded_len - fileCount;
    if (totalPathBytes > CACHE_MAX_PATHS_LEN) {
      return {};
    }

    const size_t total = CacheHeader::SIZE + (static_cast<size_t>(uncompressedItemCount) * 4) +
      uncompressedPayloadsLen + (static_cast<size_t>(fileCount) * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) +
      (static_cast<size_t>(compressedItemCount) * 4) + totalPathBytes + compressedPayloadsLen;
    auto * raw = static_cast<uint8_t *>(calloc(1, total));
    if (raw == nullptr) [[unlikely]] {
      return {};
    }

    auto * hdr = headerOf(raw);
    uint32_t * pathEnds =
      pathEndsOf(raw, fileCount, compressedItemCount, uncompressedItemCount, uncompressedPayloadsLen);
    uint8_t * pathsDst = pathsOf(raw, fileCount, compressedItemCount, uncompressedItemCount, uncompressedPayloadsLen);
    uint32_t cumulativeOffset = 0;

    const uint8_t * const encodedEnd = encoded_paths + encoded_len;
    for (size_t i = 0; i < fileCount; ++i) {
      const auto * seg = reinterpret_cast<const uint8_t *>(idx.segments[i]);
      const auto * next = (i + 1 < fileCount) ? reinterpret_cast<const uint8_t *>(idx.segments[i + 1]) : encodedEnd;
      const size_t segLen = static_cast<size_t>(next - seg) - 1;

      memcpy(pathsDst + cumulativeOffset, seg, segLen);
      cumulativeOffset += static_cast<uint32_t>(segLen);
      pathEnds[i] = cumulativeOffset;
    }

    hdr->magic = CacheHeader::makeMagic(BodyFormat::LZ4);
    hdr->fileCount = fileCount;
    hdr->pathsLen = static_cast<uint32_t>(totalPathBytes);
    hdr->compressedPayloadItemCount = compressedItemCount;
    hdr->compressedPayloadsLen = compressedPayloadsLen;
    hdr->uncompressedPayloadItemCount = uncompressedItemCount;
    hdr->uncompressedPayloadsLen = uncompressedPayloadsLen;

    return OwnedBuf<>::take(raw, total);
  }

  /** Copy each entry whose path both sorted lists hold from `oldData` into `newData`: a NOT_CHECKED one (the disk's,
   *  or a path new to the session) marked HAS_OLD, re-stated before its hash is trusted; a HAS_OLD, STAT_DONE or DONE
   *  one as it is. The other new entries stay zeroed. */
  inline void remapEntries(
    const uint8_t * FSH_RESTRICT oldData, uint32_t oldFc, uint8_t * FSH_RESTRICT newData, uint32_t newFc
  ) noexcept {
    const CacheHeader * oldHdr = headerOf(oldData);
    const uint32_t oldCompCount = oldHdr->compressedPayloadItemCount;
    const uint32_t oldUncCount = oldHdr->uncompressedPayloadItemCount;
    const uint32_t oldUncLen = oldHdr->uncompressedPayloadsLen;
    const CacheEntry * FSH_RESTRICT oldEntries = entriesOf(oldData, oldUncCount, oldUncLen);
    const uint32_t * FSH_RESTRICT oldPe = pathEndsOf(oldData, oldFc, oldCompCount, oldUncCount, oldUncLen);
    const uint8_t * FSH_RESTRICT oldPaths = pathsOf(oldData, oldFc, oldCompCount, oldUncCount, oldUncLen);
    const size_t oldPathsLen = oldHdr->pathsLen;

    const CacheHeader * newHdr = headerOf(newData);
    const uint32_t newCompCount = newHdr->compressedPayloadItemCount;
    const uint32_t newUncCount = newHdr->uncompressedPayloadItemCount;
    const uint32_t newUncLen = newHdr->uncompressedPayloadsLen;
    CacheEntry * FSH_RESTRICT newEntries = entriesOf(newData, newUncCount, newUncLen);
    const uint32_t * FSH_RESTRICT newPe = pathEndsOf(newData, newFc, newCompCount, newUncCount, newUncLen);
    const uint8_t * FSH_RESTRICT newPaths = pathsOf(newData, newFc, newCompCount, newUncCount, newUncLen);
    const size_t newPathsLen = newHdr->pathsLen;

    uint32_t oldOff = 0, newOff = 0;
    size_t oldIdx = 0, newIdx = 0;

    while (oldIdx < oldFc && newIdx < newFc) {
      const uint32_t oldEnd = oldPe[oldIdx];
      const uint32_t newEnd = newPe[newIdx];
      if (oldEnd < oldOff || oldEnd > oldPathsLen || newEnd < newOff || newEnd > newPathsLen) [[unlikely]] {
        return;
      }

      const uint32_t oldSegLen = oldEnd - oldOff;
      const uint32_t newSegLen = newEnd - newOff;
      const uint32_t minLen = oldSegLen < newSegLen ? oldSegLen : newSegLen;

      int cmp = minLen > 0 ? memcmp(oldPaths + oldOff, newPaths + newOff, minLen) : 0;
      if (cmp == 0 && oldSegLen != newSegLen) {
        cmp = oldSegLen < newSegLen ? -1 : 1;
      }

      if (cmp == 0) {
        newEntries[newIdx] = oldEntries[oldIdx];
        if ((newEntries[newIdx].ino & INO_STATE_MASK) == CACHE_S_NOT_CHECKED) [[likely]] {
          newEntries[newIdx].ino |= CACHE_S_HAS_OLD;
        }
        oldOff = oldEnd;
        newOff = newEnd;
        ++oldIdx;
        ++newIdx;
      } else if (cmp < 0) {
        oldOff = oldEnd;
        ++oldIdx;
      } else {
        newOff = newEnd;
        ++newIdx;
      }
    }
  }

  /**
   * A dataBuf for another file list than `oldData`'s: its header values (version, fingerprint, payload values) and
   * payloads are `oldData`'s, the entries of paths both lists hold are carried over by {@link remapEntries}.
   * On failure, returns an empty OwnedBuf.
   */
  FSH_NO_INLINE inline OwnedBuf<> buildRemappedDataBuf(
    const uint8_t * oldData, uint32_t oldFc, const uint8_t * encodedPaths, size_t encodedLen, uint32_t newFc
  ) noexcept {
    const CacheHeader * prevHdr = headerOf(oldData);
    const uint32_t compCount = prevHdr->compressedPayloadItemCount;
    const uint32_t compLen = prevHdr->compressedPayloadsLen;
    const uint32_t uncCount = prevHdr->uncompressedPayloadItemCount;
    const uint32_t uncLen = prevHdr->uncompressedPayloadsLen;

    // each argument is the count its parameter names
    // NOLINTNEXTLINE(readability-suspicious-call-argument)
    OwnedBuf<> newBuf = buildCacheDataBuf(encodedPaths, encodedLen, newFc, compCount, compLen, uncCount, uncLen);
    if (!newBuf) [[unlikely]] {
      return newBuf;
    }

    uint8_t * newPtr = newBuf.ptr;
    CacheHeader * newHdr = headerOf(newPtr);
    newHdr->version = prevHdr->version;
    newHdr->fingerprint = prevHdr->fingerprint;
    newHdr->userValue0 = prevHdr->userValue0;
    newHdr->userValue1 = prevHdr->userValue1;
    newHdr->userValue2 = prevHdr->userValue2;
    newHdr->userValue3 = prevHdr->userValue3;

    if (oldFc > 0 && newFc > 0) {
      remapEntries(oldData, oldFc, newPtr, newFc);
    }

    // The uncompressed section sits right after the header in both, at the same size.
    const size_t uncSectionSize = (static_cast<size_t>(uncCount) * 4) + uncLen;
    if (uncSectionSize > 0) {
      memcpy(newPtr + CacheHeader::SIZE, oldData + CacheHeader::SIZE, uncSectionSize);
    }

    if (compCount > 0) {
      memcpy(
        // each argument is the count its parameter names
        // NOLINTNEXTLINE(readability-suspicious-call-argument)
        compressedPayloadDirOf(newPtr, newFc, uncCount, uncLen),
        // each argument is the count its parameter names
        // NOLINTNEXTLINE(readability-suspicious-call-argument)
        compressedPayloadDirOf(oldData, oldFc, uncCount, uncLen),
        static_cast<size_t>(compCount) * 4
      );
      if (compLen > 0) {
        memcpy(
          // each argument is the count its parameter names
          // NOLINTNEXTLINE(readability-suspicious-call-argument)
          compressedPayloadBytesOf(newPtr, newFc, compCount, newHdr->pathsLen, uncCount, uncLen),
          // each argument is the count its parameter names
          // NOLINTNEXTLINE(readability-suspicious-call-argument)
          compressedPayloadBytesOf(oldData, oldFc, compCount, prevHdr->pathsLen, uncCount, uncLen),
          compLen
        );
      }
    }

    return newBuf;
  }

}  // namespace fast_fs_hash

#endif
