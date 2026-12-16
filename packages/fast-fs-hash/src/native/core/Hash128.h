#ifndef _FAST_FS_HASH_HASH128_H
#define _FAST_FS_HASH_HASH128_H

#include "core/includes.h"

namespace fast_fs_hash {

  /** 128-bit hash value: 16 bytes read and written as words through memcpy (the same loads and stores a union gave,
   *  without reading an inactive member). Aligned as a u64, all that the JS buffers the cache structs embedding it are
   *  read from promise: a 16-byte claim lets x64 compilers emit aligned SSE loads, which fault on those. */
  struct alignas(alignof(uint64_t)) Hash128 {
    uint8_t bytes[16];

    FSH_FORCE_INLINE bool is_zero() const noexcept {
#ifdef __SIZEOF_INT128__
      return this->word_() == 0;
#else
      uint64_t lo;
      uint64_t hi;
      this->words_(lo, hi);
      return (lo | hi) == 0;
#endif
    }

    FSH_FORCE_INLINE void set_zero() noexcept { *this = Hash128{}; }

    FSH_FORCE_INLINE bool operator==(const Hash128 & other) const noexcept {
#ifdef __SIZEOF_INT128__
      return this->word_() == other.word_();
#else
      uint64_t lo;
      uint64_t hi;
      uint64_t otherLo;
      uint64_t otherHi;
      this->words_(lo, hi);
      other.words_(otherLo, otherHi);
      return lo == otherLo && hi == otherHi;
#endif
    }

    FSH_FORCE_INLINE bool operator!=(const Hash128 & other) const noexcept { return !(*this == other); }

    /** XXH128_hash_t {low64, high64} in memory order: the layout of a 128-bit word on little-endian (every target). */
    FSH_FORCE_INLINE void from_xxh128(XXH128_hash_t hash) noexcept {
      static_assert(sizeof(hash) == 16);
      memcpy(this->bytes, &hash, 16);
    }

    FSH_FORCE_INLINE void from_xxh128_canonical(XXH128_hash_t hash) noexcept {
      XXH128_canonical_t canonical;
      XXH128_canonicalFromHash(&canonical, hash);
      memcpy(this->bytes, canonical.digest, 16);
    }

   private:
#ifdef __SIZEOF_INT128__
    FSH_FORCE_INLINE __uint128_t word_() const noexcept {
      __uint128_t word;
      memcpy(&word, this->bytes, 16);
      return word;
    }
#else
    FSH_FORCE_INLINE void words_(uint64_t & lo, uint64_t & hi) const noexcept {
      memcpy(&lo, this->bytes, 8);
      memcpy(&hi, this->bytes + 8, 8);
    }
#endif
  };

  static_assert(sizeof(Hash128) == 16);
  static_assert(sizeof(XXH128_hash_t) == 16);

}  // namespace fast_fs_hash

#endif
