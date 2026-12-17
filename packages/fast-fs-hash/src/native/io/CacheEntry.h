/** CacheEntry.h — one file's stat fields and content hash, as the cache file stores them. */

#ifndef _FAST_FS_HASH_CACHE_ENTRY_H
#define _FAST_FS_HASH_CACHE_ENTRY_H

#include "core/Hash128.h"
#include "core/includes.h"

#include <cstddef>
#include <cstdint>

namespace fast_fs_hash {

  /**
   * Top 3 ino bits are ours: 63-62 = state, 61 = changed. The inode keeps the low
   * 61 (no filesystem exceeds that). stat_into clears them, so disk data is clean,
   * and ino == 0 falls out as NOT_CHECKED for a calloc'd entry.
   */
  static constexpr unsigned INO_STATE_SHIFT = 62;
  static constexpr uint64_t INO_STATE_MASK = 3ULL << INO_STATE_SHIFT;
  static constexpr uint64_t INO_CHANGED_BIT = 1ULL << 61;  // content changed from cached version
  static constexpr uint64_t INO_VALUE_MASK = ~(INO_STATE_MASK | INO_CHANGED_BIT);

  // On-disk file entry (48 bytes, 8-byte aligned)
  //
  // High 2 bits of `ino` encode per-file state in memory (INO_STATE_MASK).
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

}  // namespace fast_fs_hash

#endif
