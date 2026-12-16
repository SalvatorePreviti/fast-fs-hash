#ifndef _FAST_FS_HASH_FILE_STAMP_H
#define _FAST_FS_HASH_FILE_STAMP_H

#include "core/includes.h"

namespace fast_fs_hash {

  /** Wall clock in the units file times use: nanoseconds on POSIX, FILETIME ticks on Windows. */
  inline uint64_t fsh_now_stamp() noexcept {
#ifdef _WIN32
    FILETIME ft;
    ::GetSystemTimeAsFileTime(&ft);
    return (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
#else
    struct timespec spec;
    if (::clock_gettime(CLOCK_REALTIME, &spec) != 0) {
      return 0;
    }
    return (static_cast<uint64_t>(spec.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(spec.tv_nsec);
#endif
  }

}  // namespace fast_fs_hash

#endif
