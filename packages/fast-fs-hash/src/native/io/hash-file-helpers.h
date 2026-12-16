/**
 * hash-file-helpers.h — Shared file hashing helpers for PathResolver.
 *
 * Shared by FfshFilePosix.h / FfshFileWin32.h. Templated on the file type so this
 * header compiles before either platform's FfshFile is defined. A content hash is stored in the canonical
 * (big-endian, `xxh128sum`) byte order, as every digest API returns it.
 */

#ifndef _FAST_FS_HASH_HASH_FILE_HELPERS_H
#define _FAST_FS_HASH_HASH_FILE_HELPERS_H

#include "../includes.h"
#include "../core/Hash128.h"
#include "../core/ThreadPool.h"

namespace fast_fs_hash {

  /** Large-file streaming hash — cold path, kept out-of-line to avoid
   *  putting the 576-byte XXH3_state_t on every caller's stack frame. */
  template <typename File>
  static FSH_NO_INLINE void hash_large_file(
    File & file, Hash128 & dest, unsigned char * rbuf, size_t initial_bytes, size_t rbs
  ) noexcept {
    // Readahead is issued by the caller (stat_and_hash_file) with the exact size
    // before the first read — don't re-issue a blind to-EOF hint here.
    ThreadPool::long_task();
    XXH3_state_t state;
    XXH3_128bits_reset(&state);
    XXH3_128bits_update(&state, rbuf, initial_bytes);
    for (;;) {
      const int64_t readLen = file.read(rbuf, rbs);
      if (readLen <= 0) [[unlikely]] {
        if (readLen == 0) [[likely]] {
          dest.from_xxh128_canonical(XXH3_128bits_digest(&state));
        } else {
          dest.set_zero();
        }
        return;
      }
      XXH3_128bits_update(&state, rbuf, static_cast<size_t>(readLen));
    }
  }

  /** Hash an already-open file. Small files (< rbs) are hashed in one shot;
   *  large files fall through to the out-of-line streaming path. */
  template <typename File>
  static FSH_FORCE_INLINE void hash_open_file(File & file, Hash128 & dest, unsigned char * rbuf, size_t rbs) noexcept {
    const int64_t n = file.read_at_most(rbuf, rbs);
    if (n < 0) [[unlikely]] {
      dest.set_zero();
      return;
    }
    const auto bytes = static_cast<size_t>(n);
    if (bytes < rbs) [[likely]] {
      dest.from_xxh128_canonical(XXH3_128bits(rbuf, bytes));
      return;
    }
    hash_large_file(file, dest, rbuf, rbs, rbs);
  }

  /** Like hash_open_file but the file size is already known (e.g. from a preceding
   *  fstat). Reading exactly `size` when it fits the buffer avoids the extra
   *  EOF-confirming read() that a to-`rbs` read of a smaller file would issue. */
  template <typename File>
  static FSH_FORCE_INLINE void hash_open_file_sized(
    File & file, Hash128 & dest, unsigned char * rbuf, size_t rbs, uint64_t size
  ) noexcept {
    if (size <= rbs) {
      const int64_t n = file.read_at_most(rbuf, static_cast<size_t>(size));
      if (n < 0) [[unlikely]] {
        dest.set_zero();
        return;
      }
      dest.from_xxh128_canonical(XXH3_128bits(rbuf, static_cast<size_t>(n)));
      return;
    }
    hash_open_file(file, dest, rbuf, rbs);
  }

}  // namespace fast_fs_hash

#endif
