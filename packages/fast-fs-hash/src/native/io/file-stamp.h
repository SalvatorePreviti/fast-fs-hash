#ifndef _FAST_FS_HASH_FILE_STAMP_H
#define _FAST_FS_HASH_FILE_STAMP_H

#include "core/includes.h"

#include <atomic>
#include <cstdint>

#ifndef _WIN32
#  include <ctime>
#endif

namespace fast_fs_hash {

  /** The wall clock in a file time's epoch: nanoseconds since 1970, on Windows since 1601 (FILETIME's, times 100). */
  inline uint64_t fsh_clock_ns() noexcept {
#ifdef _WIN32
    FILETIME ft;
    ::GetSystemTimePreciseAsFileTime(&ft);
    return ((static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime) * 100ULL;
#else
    struct timespec spec{};
    ::clock_gettime(CLOCK_REALTIME, &spec);
    return (static_cast<uint64_t>(spec.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(spec.tv_nsec);
#endif
  }

  /** How close to the clock a file time makes a read racy: a whole-second one's volume (FAT 2 s, HFS+ 1 s) ... */
  static constexpr uint64_t FSH_RACY_COARSE_NS = 3000000000ULL;
  /** ... and any other's (NTFS's 15.6 ms timer, ext4's jiffies, exFAT's 10 ms), each with room for the moment between
   *  the stat and the clock read. */
  static constexpr uint64_t FSH_RACY_FINE_NS = 50000000ULL;

  /** The tick a write keeping the file time `timeNs` lands within (fsh_racy). */
  inline uint64_t fsh_racy_tick(uint64_t timeNs) noexcept {
    return timeNs % 1000000000ULL == 0 ? FSH_RACY_COARSE_NS : FSH_RACY_FINE_NS;
  }

  /** Whether a file read now whose last change is told by `timeNs` is racy (git's racy-clean): a write in the same
   *  volume tick keeps that time. Not when further from the clock than a tick, where a write lands. The clock is read
   *  only near its last read. */
  inline bool fsh_racy(uint64_t timeNs) noexcept {
    // The latest clock read, by any thread. A clock stepped back leaves it ahead: until the clock catches up, a write
    // in the step is not racy, as before racy records.
    static std::atomic<uint64_t> lastClock{0};
    if (timeNs + FSH_RACY_COARSE_NS <= lastClock.load(std::memory_order_relaxed)) [[likely]] {
      return false;
    }
#ifdef __APPLE__
    if (timeNs % 1000000ULL != 0) {
      return false;  // APFS stamps from a nanosecond clock: no two writes share it (probes/mtime-grain.mjs)
    }
#endif
    const uint64_t now = fsh_clock_ns();
    lastClock.store(now, std::memory_order_relaxed);
    const uint64_t tick = fsh_racy_tick(timeNs);
    return timeNs + tick > now && timeNs < now + tick;
  }

}  // namespace fast_fs_hash

#endif
