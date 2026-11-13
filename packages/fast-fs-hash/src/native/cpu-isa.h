/**
 * cpu-isa.h — which x86-64 microarchitecture level this CPU and OS can run: the `_avx2` build is compiled for
 * x86-64-v3, the `_avx512` one for v4, so each needs every feature of its level and the OS saving its registers. A CPU
 * reporting AVX2 alone (some hypervisor CPU models mask BMI or FMA) or an OS that has not enabled YMM/ZMM state would
 * otherwise load a binary that dies with SIGILL.
 */

#ifndef _FAST_FS_HASH_CPU_ISA_H
#define _FAST_FS_HASH_CPU_ISA_H

#include <cstdint>

#if defined(__x86_64__) || defined(_M_X64)
#  if defined(_MSC_VER)
#    include <immintrin.h>
#    include <intrin.h>
#  else
#    include <cpuid.h>
#  endif
#endif

namespace fast_fs_hash {

  /** The CPUID words the level decision reads, and XCR0 (0 without OSXSAVE). */
  struct CpuIdWords {
    uint32_t maxLeaf;  // leaf 0 EAX
    uint32_t leaf1Ecx;
    uint32_t leaf7Ebx;  // 0 when maxLeaf < 7
    uint32_t ext1Ecx;  // leaf 0x80000001 ECX, 0 when absent
    uint64_t xcr0;
  };

  /** 3 for x86-64-v3, 4 for v4, else 0 (what the baseline build needs is always there). */
  constexpr int fsh_x86_level(const CpuIdWords & w) noexcept {
    // v2: SSE3 SSSE3 CX16 SSE4.1 SSE4.2 POPCNT; v3: FMA MOVBE OSXSAVE AVX F16C.
    constexpr uint32_t L1_V3 = (1u << 0) | (1u << 9) | (1u << 13) | (1u << 19) | (1u << 20) | (1u << 23) | (1u << 12) |
      (1u << 22) | (1u << 27) | (1u << 28) | (1u << 29);
    constexpr uint32_t L7_V3 = (1u << 3) | (1u << 5) | (1u << 8);  // BMI1 AVX2 BMI2
    constexpr uint32_t EXT_V3 = (1u << 0) | (1u << 5);  // LAHF-SAHF, LZCNT
    constexpr uint64_t XCR0_V3 = 0x6;  // SSE and AVX state
    constexpr uint32_t L7_V4 = (1u << 16) | (1u << 17) | (1u << 28) | (1u << 30) | (1u << 31);  // AVX-512 F DQ CD BW VL
    constexpr uint64_t XCR0_V4 = 0xe6;  // and opmask, ZMM0-15 upper halves, ZMM16-31
    if (
      w.maxLeaf < 7 || (w.leaf1Ecx & L1_V3) != L1_V3 || (w.leaf7Ebx & L7_V3) != L7_V3 ||
      (w.ext1Ecx & EXT_V3) != EXT_V3 || (w.xcr0 & XCR0_V3) != XCR0_V3
    ) {
      return 0;
    }
    return (w.leaf7Ebx & L7_V4) == L7_V4 && (w.xcr0 & XCR0_V4) == XCR0_V4 ? 4 : 3;
  }

#if defined(__x86_64__) || defined(_M_X64)
  /** This CPU's {@link CpuIdWords}. */
  inline CpuIdWords fsh_read_cpuid() noexcept {
    CpuIdWords w{};
#  if defined(_MSC_VER)
    int r[4] = {};
    __cpuid(r, 0);
    w.maxLeaf = static_cast<uint32_t>(r[0]);
    __cpuid(r, 1);
    w.leaf1Ecx = static_cast<uint32_t>(r[2]);
    if (w.maxLeaf >= 7) {
      __cpuidex(r, 7, 0);
      w.leaf7Ebx = static_cast<uint32_t>(r[1]);
    }
    __cpuid(r, static_cast<int>(0x80000000u));
    if (static_cast<uint32_t>(r[0]) >= 0x80000001u) {
      __cpuid(r, static_cast<int>(0x80000001u));
      w.ext1Ecx = static_cast<uint32_t>(r[2]);
    }
    if (w.leaf1Ecx & (1u << 27)) {
      w.xcr0 = _xgetbv(0);
    }
#  else
    unsigned a = 0, b = 0, c = 0, d = 0;
    w.maxLeaf = __get_cpuid_max(0, nullptr);
    __cpuid(1, a, b, c, d);
    w.leaf1Ecx = c;
    if (w.maxLeaf >= 7) {
      __cpuid_count(7, 0, a, b, c, d);
      w.leaf7Ebx = b;
    }
    if (__get_cpuid_max(0x80000000u, nullptr) >= 0x80000001u) {
      __cpuid(0x80000001u, a, b, c, d);
      w.ext1Ecx = c;
    }
    if (w.leaf1Ecx & (1u << 27)) {
      uint32_t lo = 0, hi = 0;
      __asm__ volatile("xgetbv" : "=a"(lo), "=d"(hi) : "c"(0));
      w.xcr0 = (static_cast<uint64_t>(hi) << 32) | lo;
    }
#  endif
    return w;
  }
#endif

}  // namespace fast_fs_hash

#endif
