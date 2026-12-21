/**
 * sha-hardware.h — SHA-1 and SHA-256 block functions on the CPU's own SHA instructions (ARMv8 SHA2, x86 SHA-NI), and
 * whether this CPU has them. No ISA level of a build implies them (x86-64-v3 CPUs exist without SHA-NI), so it is
 * asked.
 */

#ifndef _FAST_FS_HASH_SHA_HARDWARE_H
#define _FAST_FS_HASH_SHA_HARDWARE_H

#include "core/includes.h"

#include <utility>

// clang before 16 declares the ARM intrinsics only where the whole build targets them.
#if (defined(__aarch64__) || defined(_M_ARM64)) && \
  (defined(__ARM_FEATURE_SHA2) || !defined(__clang__) || __clang_major__ >= 16)
#  define FSH_SHA_ARM 1
#  include <arm_neon.h>
#  if !defined(__ARM_FEATURE_SHA2) && (defined(__linux__) || defined(__FreeBSD__))
#    include <sys/auxv.h>
#  endif
#  if defined(__ARM_FEATURE_SHA2) || defined(_MSC_VER)
#    define FSH_SHA_TARGET
#  elif defined(__clang__)
#    define FSH_SHA_TARGET __attribute__((target("sha2")))
#  else
#    define FSH_SHA_TARGET __attribute__((target("+crypto")))
#  endif
#elif defined(__x86_64__) || defined(_M_X64)
#  define FSH_SHA_X86 1
#  include "core/cpu-isa.h"
#  include <immintrin.h>
#  ifdef _MSC_VER
#    define FSH_SHA_TARGET
#  else
#    define FSH_SHA_TARGET __attribute__((target("sha,ssse3,sse4.1")))
#  endif
#endif

namespace fast_fs_hash {

  inline constexpr uint32_t SHA1_K[4] = {0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xCA62C1D6};

  alignas(16) inline constexpr uint32_t SHA256_K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  };

#if defined(FSH_SHA_ARM) || defined(FSH_SHA_X86)

  /** Whether this CPU runs the functions below. */
  inline bool sha_hardware() noexcept {
#  if defined(FSH_SHA_X86)
    static const bool has = [] {
      constexpr uint32_t L1 = (1u << 9) | (1u << 19);  // SSSE3, SSE4.1
      const CpuIdWords w = fsh_read_cpuid();
      return (w.leaf1Ecx & L1) == L1 && (w.leaf7Ebx & (1u << 29)) != 0;
    }();
    return has;
#  elif defined(__ARM_FEATURE_SHA2)
    return true;
#  elif defined(_WIN32)
    static const bool has = ::IsProcessorFeaturePresent(PF_ARM_V8_CRYPTO_INSTRUCTIONS_AVAILABLE) != 0;
    return has;
#  elif defined(__linux__) || defined(__FreeBSD__)
    static const bool has = [] {
      constexpr unsigned long SHA = (1ul << 5) | (1ul << 6);  // HWCAP_SHA1, HWCAP_SHA2
#    ifdef __linux__
      const unsigned long caps = ::getauxval(AT_HWCAP);
#    else
      unsigned long caps = 0;
      ::elf_aux_info(AT_HWCAP, &caps, sizeof(caps));
#    endif
      return (caps & SHA) == SHA;
    }();
    return has;
#  else
    return false;
#  endif
  }

  // NOLINTBEGIN(readability-identifier-length): FIPS 180-4's names for the words and working variables
  // Each step is four rounds; `m` is a ring of the last 16 words of the message schedule.

#  if defined(FSH_SHA_ARM)

  template <size_t I>
  FSH_SHA_TARGET FSH_FORCE_INLINE void sha1_step_(uint32x4_t & abcd, uint32_t & e, uint32x4_t (&m)[4]) noexcept {
    const uint32x4_t wk = vaddq_u32(m[I & 3], vdupq_n_u32(SHA1_K[I / 5]));
    const uint32_t next = vsha1h_u32(vgetq_lane_u32(abcd, 0));
    if constexpr (I / 5 == 0) {
      abcd = vsha1cq_u32(abcd, e, wk);
    } else if constexpr (I / 5 == 2) {
      abcd = vsha1mq_u32(abcd, e, wk);
    } else {
      abcd = vsha1pq_u32(abcd, e, wk);
    }
    e = next;
    if constexpr (I < 16) {
      m[I & 3] = vsha1su1q_u32(vsha1su0q_u32(m[I & 3], m[(I + 1) & 3], m[(I + 2) & 3]), m[(I + 3) & 3]);
    }
  }

  template <size_t... I>
  FSH_SHA_TARGET inline void sha1_blocks_(
    uint32_t * state, const uint8_t * data, size_t count, std::index_sequence<I...> /*steps*/
  ) noexcept {
    uint32x4_t abcd = vld1q_u32(state);
    uint32_t e = state[4];
    for (; count != 0; --count, data += 64) {
      const uint32x4_t abcd0 = abcd;
      const uint32_t e0 = e;
      uint32x4_t m[4];
      for (int i = 0; i < 4; ++i) {
        m[i] = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(data + (i * 16))));
      }
      (sha1_step_<I>(abcd, e, m), ...);
      abcd = vaddq_u32(abcd, abcd0);
      e += e0;
    }
    vst1q_u32(state, abcd);
    state[4] = e;
  }

  template <size_t I>
  FSH_SHA_TARGET FSH_FORCE_INLINE void sha256_step_(uint32x4_t & abcd, uint32x4_t & efgh, uint32x4_t (&m)[4]) noexcept {
    const uint32x4_t wk = vaddq_u32(m[I & 3], vld1q_u32(SHA256_K + (I * 4)));
    const uint32x4_t before = abcd;
    abcd = vsha256hq_u32(abcd, efgh, wk);
    efgh = vsha256h2q_u32(efgh, before, wk);
    if constexpr (I < 12) {
      m[I & 3] = vsha256su1q_u32(vsha256su0q_u32(m[I & 3], m[(I + 1) & 3]), m[(I + 2) & 3], m[(I + 3) & 3]);
    }
  }

  template <size_t... I>
  FSH_SHA_TARGET inline void sha256_blocks_(
    uint32_t * state, const uint8_t * data, size_t count, std::index_sequence<I...> /*steps*/
  ) noexcept {
    uint32x4_t abcd = vld1q_u32(state);
    uint32x4_t efgh = vld1q_u32(state + 4);
    for (; count != 0; --count, data += 64) {
      const uint32x4_t abcd0 = abcd;
      const uint32x4_t efgh0 = efgh;
      uint32x4_t m[4];
      for (int i = 0; i < 4; ++i) {
        m[i] = vreinterpretq_u32_u8(vrev32q_u8(vld1q_u8(data + (i * 16))));
      }
      (sha256_step_<I>(abcd, efgh, m), ...);
      abcd = vaddq_u32(abcd, abcd0);
      efgh = vaddq_u32(efgh, efgh0);
    }
    vst1q_u32(state, abcd);
    vst1q_u32(state + 4, efgh);
  }

#  else

  template <size_t I>
  FSH_SHA_TARGET FSH_FORCE_INLINE void sha1_step_(__m128i & abcd, __m128i & e, __m128i (&m)[4]) noexcept {
    const __m128i before = abcd;
    // The first e is the state's own; each later one is the a of four rounds ago, which sha1nexte rotates.
    const __m128i we = I == 0 ? _mm_add_epi32(e, m[0]) : _mm_sha1nexte_epu32(e, m[I & 3]);
    abcd = _mm_sha1rnds4_epu32(abcd, we, I / 5);
    e = before;
    if constexpr (I < 16) {
      m[I & 3] =
        _mm_sha1msg2_epu32(_mm_xor_si128(_mm_sha1msg1_epu32(m[I & 3], m[(I + 1) & 3]), m[(I + 2) & 3]), m[(I + 3) & 3]);
    }
  }

  template <size_t... I>
  FSH_SHA_TARGET inline void sha1_blocks_(
    uint32_t * state, const uint8_t * data, size_t count, std::index_sequence<I...> /*steps*/
  ) noexcept {
    const __m128i swap = _mm_set_epi64x(0x0001020304050607, 0x08090a0b0c0d0e0f);
    __m128i abcd = _mm_shuffle_epi32(_mm_loadu_si128(reinterpret_cast<const __m128i *>(state)), 0x1B);
    __m128i e = _mm_set_epi32(static_cast<int>(state[4]), 0, 0, 0);
    for (; count != 0; --count, data += 64) {
      const __m128i abcd0 = abcd;
      const __m128i e0 = e;
      __m128i m[4];
      for (int i = 0; i < 4; ++i) {
        m[i] = _mm_shuffle_epi8(_mm_loadu_si128(reinterpret_cast<const __m128i *>(data + (i * 16))), swap);
      }
      (sha1_step_<I>(abcd, e, m), ...);
      e = _mm_sha1nexte_epu32(e, e0);
      abcd = _mm_add_epi32(abcd, abcd0);
    }
    _mm_storeu_si128(reinterpret_cast<__m128i *>(state), _mm_shuffle_epi32(abcd, 0x1B));
    state[4] = static_cast<uint32_t>(_mm_extract_epi32(e, 3));
  }

  template <size_t I>
  FSH_SHA_TARGET FSH_FORCE_INLINE void sha256_step_(__m128i & abef, __m128i & cdgh, __m128i (&m)[4]) noexcept {
    const __m128i wk = _mm_add_epi32(m[I & 3], _mm_load_si128(reinterpret_cast<const __m128i *>(SHA256_K + (I * 4))));
    cdgh = _mm_sha256rnds2_epu32(cdgh, abef, wk);
    abef = _mm_sha256rnds2_epu32(abef, cdgh, _mm_shuffle_epi32(wk, 0x0E));
    if constexpr (I < 12) {
      m[I & 3] = _mm_sha256msg2_epu32(
        _mm_add_epi32(
          _mm_sha256msg1_epu32(m[I & 3], m[(I + 1) & 3]), _mm_alignr_epi8(m[(I + 3) & 3], m[(I + 2) & 3], 4)
        ),
        m[(I + 3) & 3]
      );
    }
  }

  template <size_t... I>
  FSH_SHA_TARGET inline void sha256_blocks_(
    uint32_t * state, const uint8_t * data, size_t count, std::index_sequence<I...> /*steps*/
  ) noexcept {
    const __m128i swap = _mm_set_epi64x(0x0c0d0e0f08090a0b, 0x0405060700010203);
    auto * const low = reinterpret_cast<__m128i *>(state);
    auto * const high = reinterpret_cast<__m128i *>(state + 4);
    const __m128i cdab = _mm_shuffle_epi32(_mm_loadu_si128(low), 0xB1);
    const __m128i efgh = _mm_shuffle_epi32(_mm_loadu_si128(high), 0x1B);
    __m128i abef = _mm_alignr_epi8(cdab, efgh, 8);
    __m128i cdgh = _mm_blend_epi16(efgh, cdab, 0xF0);
    for (; count != 0; --count, data += 64) {
      const __m128i abef0 = abef;
      const __m128i cdgh0 = cdgh;
      __m128i m[4];
      for (int i = 0; i < 4; ++i) {
        m[i] = _mm_shuffle_epi8(_mm_loadu_si128(reinterpret_cast<const __m128i *>(data + (i * 16))), swap);
      }
      (sha256_step_<I>(abef, cdgh, m), ...);
      abef = _mm_add_epi32(abef, abef0);
      cdgh = _mm_add_epi32(cdgh, cdgh0);
    }
    const __m128i feba = _mm_shuffle_epi32(abef, 0x1B);
    const __m128i dchg = _mm_shuffle_epi32(cdgh, 0xB1);
    _mm_storeu_si128(low, _mm_blend_epi16(feba, dchg, 0xF0));
    _mm_storeu_si128(high, _mm_alignr_epi8(dchg, feba, 8));
  }

#  endif

  // NOLINTEND(readability-identifier-length)

  /** `count` 64-byte blocks of `data` into a SHA-1 state (5 words) or a SHA-256 one (8): only where sha_hardware(). */
  inline void sha_hardware_blocks(bool sha256, uint32_t * state, const uint8_t * data, size_t count) noexcept {
    if (sha256) {
      sha256_blocks_(state, data, count, std::make_index_sequence<16>{});
    } else {
      sha1_blocks_(state, data, count, std::make_index_sequence<20>{});
    }
  }

#endif

}  // namespace fast_fs_hash

#endif
