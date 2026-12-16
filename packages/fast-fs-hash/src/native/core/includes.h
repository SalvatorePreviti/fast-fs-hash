#ifndef _FAST_FS_HASH_INCLUDES_H
#define _FAST_FS_HASH_INCLUDES_H

// The prelude every native header includes first, its includes exported: its defines precede any system header.
// IWYU pragma: always_keep
// IWYU pragma: begin_exports
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <atomic>
#include <memory>
#ifdef _WIN32
#  include <string>
#  include <string_view>
#endif

#ifdef _MSC_VER
#  include <malloc.h>
#endif

#include <napi.h>

#ifndef _WIN32
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#  include <climits>
#else
#  ifndef NOMINMAX
#    define NOMINMAX  // prevent windows.h from defining min/max macros
#  endif
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#  include <windows.h>
#endif

// Inline all xxHash code directly into this TU for full compiler visibility.
// On x86_64, separate binaries are built per ISA level (SSE2/AVX2/AVX-512)
// with the appropriate -march flag, so the compiler auto-vectorizes xxHash
// using the target's SIMD instructions. No runtime dispatch needed.
#define XXH_INLINE_ALL
#include "xxhash.h"
// IWYU pragma: end_exports

#if defined(__GNUC__) || defined(__clang__)
#  define FSH_PREFETCH(ptr) __builtin_prefetch(ptr, 0, 3)
#  define FSH_PREFETCH_W(ptr) __builtin_prefetch(ptr, 1, 1)
#elif defined(_MSC_VER) && (defined(_M_X64) || defined(_M_IX86))
#  include <intrin.h>
#  define FSH_PREFETCH(ptr) _mm_prefetch(reinterpret_cast<const char *>(ptr), _MM_HINT_T0)
#  define FSH_PREFETCH_W(ptr) _mm_prefetch(reinterpret_cast<const char *>(ptr), _MM_HINT_T0)
#else
#  define FSH_PREFETCH(ptr) ((void)0)
#  define FSH_PREFETCH_W(ptr) ((void)0)
#endif

// Note: branch prediction hints use C++20 [[likely]]/[[unlikely]] attributes
// directly at call sites instead of macros. All target compilers (GCC 9+,
// Clang 12+, MSVC 19.26+) support them and produce identical codegen
// to the old __builtin_expect approach, with the benefit of also working
// on MSVC where __builtin_expect is not available.

/** Keep a large body out of its caller's frame without claiming it is rare. */
#if defined(__GNUC__) || defined(__clang__)
#  define FSH_NO_INLINE __attribute__((noinline))
#elif defined(_MSC_VER)
#  define FSH_NO_INLINE __declspec(noinline)
#else
#  define FSH_NO_INLINE
#endif

/** Rare paths only: `cold` also means optimize-for-size and unlikely at every call
 *  site, so applying it to hot code costs unrolling and vectorization. */
#if defined(__GNUC__) || defined(__clang__)
#  define FSH_COLD __attribute__((noinline, cold))
#elif defined(_MSC_VER)
#  define FSH_COLD __declspec(noinline)
#else
#  define FSH_COLD
#endif

/** Force inline — use for small hot-path helpers. */
#if defined(__GNUC__) || defined(__clang__)
#  define FSH_FORCE_INLINE __attribute__((always_inline)) inline
#elif defined(_MSC_VER)
#  define FSH_FORCE_INLINE __forceinline
#else
#  define FSH_FORCE_INLINE inline
#endif

/** Pointer does not alias any other pointer in scope. */
#if defined(__GNUC__) || defined(__clang__) || defined(_MSC_VER)
#  define FSH_RESTRICT __restrict
#else
#  define FSH_RESTRICT
#endif

/** Hint to the compiler that a pointer is aligned to N bytes.
 *  Enables vectorized loads/stores without alignment checks on the hot path. */
template <size_t N, typename T>
FSH_FORCE_INLINE constexpr T * assume_aligned(T * ptr) noexcept {
#ifdef __cpp_lib_assume_aligned
  return std::assume_aligned<N>(ptr);
#elif defined(__GNUC__) || defined(__clang__)
  return static_cast<T *>(__builtin_assume_aligned(ptr, N));
#else
  return ptr;
#endif
}

/** Portable aligned allocation (posix_memalign / _aligned_malloc). */
FSH_FORCE_INLINE void * aligned_malloc(size_t alignment, size_t size) noexcept {
  void * ptr;
#ifdef _MSC_VER
  ptr = _aligned_malloc(size, alignment);
#else
  if (posix_memalign(&ptr, alignment, size) != 0) [[unlikely]] {
    return nullptr;
  }
#endif
  return ptr;
}

/** Portable free for memory allocated with aligned_malloc. */
FSH_FORCE_INLINE void aligned_free(void * ptr) noexcept {
#ifdef _MSC_VER
  _aligned_free(ptr);
#else
  free(ptr);
#endif
}

#include "core/NonCopyable.h"  // IWYU pragma: export

/** Maximum file path length.  Uses the OS-defined PATH_MAX when available,
 *  otherwise falls back to a safe 4096-byte default (covers all major platforms). */
#ifdef PATH_MAX
static constexpr size_t FSH_MAX_PATH = PATH_MAX;
#else
static constexpr size_t FSH_MAX_PATH = 4096;
#endif

namespace fast_fs_hash {
  /**
   * Per-thread read buffer size.
   * Covers the vast majority of source files in a single read.
   */
  static constexpr size_t READ_BUFFER_SIZE = 128 * 1024;

  /**
   * Offset of the magic/busy tag within the tagged streaming state allocation.
   * Layout: [XXH3_state_t][tag:uint64_t]
   * MAGIC_IDLE when available, MAGIC_BUSY while an async worker owns it.
   */
  static constexpr size_t STREAM_STATE_TAG_OFFSET = sizeof(XXH3_state_t);
  static constexpr uint64_t STREAM_STATE_MAGIC_IDLE = 0x5858'4833'7374'6174ULL;  // "XXH3stat"

  /** Restore the tag to MAGIC_IDLE after an async operation completes (JS-thread only). */
  static FSH_FORCE_INLINE void clearStreamBusy(uint8_t * state_ptr) noexcept {
    *reinterpret_cast<uint64_t *>(state_ptr + STREAM_STATE_TAG_OFFSET) = STREAM_STATE_MAGIC_IDLE;
  }

#ifdef _WIN32
#  ifndef IO_REPARSE_TAG_APPEXECLINK
#    define IO_REPARSE_TAG_APPEXECLINK (0x8000001BL)
#  endif
#  ifndef IO_REPARSE_TAG_LX_SYMLINK
#    define IO_REPARSE_TAG_LX_SYMLINK (0xA000001DL)
#  endif

  /** The reparse tag of `w` (NUL-ended), a reparse point: 0 when it cannot be read. */
  inline DWORD fsh_win_reparse_tag(const wchar_t * w) noexcept {
    WIN32_FIND_DATAW fd;
    const HANDLE h = ::FindFirstFileW(w, &fd);
    if (h == INVALID_HANDLE_VALUE) [[unlikely]] {
      return 0;
    }
    ::FindClose(h);
    return fd.dwReserved0;
  }

  /** Whether a reparse point with `tag` is a link: the tags Node's lstat can read as one (a symlink, a WSL symlink, a
   *  junction or mount point, an app execution alias), by the tag alone, so a folder a volume is mounted in is a link
   *  here. Any other (a cloud-file placeholder, a deduplicated file) is the file or folder its attributes say. */
  FSH_FORCE_INLINE bool fsh_win_link_tag(DWORD tag) noexcept {
    return tag == IO_REPARSE_TAG_SYMLINK || tag == IO_REPARSE_TAG_MOUNT_POINT || tag == IO_REPARSE_TAG_APPEXECLINK ||
      tag == IO_REPARSE_TAG_LX_SYMLINK;
  }

  /** MAX_PATH - 12: CreateDirectoryW's limit, the lowest of the Win32 file calls'. A path this long or longer fails
   *  in the plain form unless the system enables long paths. */
  static constexpr DWORD FSH_WIN_LONG_FROM = MAX_PATH - 12;

  /** `\\?\…` or `\\.\…`: a path Win32 passes on as given. */
  FSH_FORCE_INLINE bool fsh_win_namespaced(const wchar_t * w) noexcept {
    return w[0] == L'\\' && w[1] == L'\\' && (w[2] == L'?' || w[2] == L'.') && w[3] == L'\\';
  }

  /** The units fsh_win_long_path needs for `w` (NUL-ended), its NUL and prefix included: 0 when `w` goes as given
   *  (namespaced, resolving to under `from` units, or not resolving). */
  FSH_COLD inline DWORD fsh_win_long_cap(const wchar_t * w, DWORD from) noexcept {
    if (fsh_win_namespaced(w)) {
      return 0;
    }
    const DWORD need = ::GetFullPathNameW(w, 0, nullptr, nullptr);  // with its NUL
    return need == 0 || need - 1 < from ? 0 : need + 8;
  }

  /** `w` (NUL-ended) as a Win32 file call takes it past MAX_PATH whatever the system's long-path setting, as Node's
   *  fs does: `\\?\` + its full path (`\\?\UNC\` for a share) into `out` (`cap` units: fsh_win_long_cap's, or
   *  any), its length returned; 0 when `w` is namespaced, resolves to under `from` units, or does not resolve. */
  FSH_COLD inline DWORD fsh_win_long_path(const wchar_t * w, wchar_t * out, DWORD cap, DWORD from) noexcept {
    if (cap <= 8 || fsh_win_namespaced(w)) {
      return 0;
    }
    wchar_t * full = out + 8;  // room for the longest prefix, \\?\UNC\, written over the share's leading \\ below
    const DWORD n = ::GetFullPathNameW(w, cap - 8, full, nullptr);
    if (n == 0 || n >= cap - 8 || n < from) {
      return 0;
    }
    if (fsh_win_namespaced(full)) {
      wmemmove(out, full, n + 1);  // a device name (`nul`) resolves to `\\.\nul`
      return n;
    }
    const bool share = full[0] == L'\\' && full[1] == L'\\';
    const DWORD skip = share ? 2 : 0;
    const DWORD prefix = share ? 8 : 4;
    wmemmove(out + prefix, full + skip, n - skip + 1);
    wmemcpy(out, share ? L"\\\\?\\UNC\\" : L"\\\\?\\", prefix);
    return prefix + n - skip;
  }

  /** UTF-8 `s` as the UTF-16 a Win32 file call takes: fsh_win_long_path's form from `from` units on, else with its
   *  `/` turned `\\` and a drive spelled `X:` as its root `X:\\`; empty on failure. */
  inline std::wstring fsh_win_file_path(std::string_view s, DWORD from = FSH_WIN_LONG_FROM) noexcept {
    if (s.empty()) {
      return std::wstring();
    }
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) {
      return std::wstring();
    }
    std::wstring w(static_cast<size_t>(n), L'\0');
    ::MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), n);
    for (wchar_t & c : w) {
      if (c == L'/') {
        c = L'\\';
      }
    }
    if (n == 2 && w[1] == L':') [[unlikely]] {
      w += L'\\';  // a bare X: is drive X's current folder
    }
    if (w.size() >= from) [[unlikely]] {
      if (const DWORD cap = fsh_win_long_cap(w.c_str(), from)) {
        std::wstring out(cap, L'\0');
        const DWORD len = fsh_win_long_path(w.c_str(), out.data(), cap, from);
        if (len != 0) {
          out.resize(len);
          return out;
        }
      }
    }
    return w;
  }
#endif
}  // namespace fast_fs_hash

#endif