#ifndef _FAST_FS_HASH_FILE_STAMP_H
#define _FAST_FS_HASH_FILE_STAMP_H

#include <string>

#include "includes.h"

namespace fast_fs_hash {

  namespace detail {
    inline void fsh_append_uint(std::string & out, uint64_t value) {
      char buf[24];
      const int n = snprintf(buf, sizeof(buf), "%llu", static_cast<unsigned long long>(value));
      out.push_back('\0');
      out.append(buf, n < 0 ? 0 : static_cast<size_t>(n));
    }
  }  // namespace detail

  /** Size, modification time and (POSIX) inode and change time, from one stat — what a content-keyed cache
   *  decides on. A file replaced by one of the same size and mtime (npm's fixed 1985 stamp, `tar -x`, `cp -p`)
   *  still gets a new inode or ctime: `utimes` cannot set ctime. Windows' attribute call gives neither (0). */
  struct FshFileStamp {
    uint64_t bytes = 0;
    /** Comparable with {@link fsh_now_stamp}: nanoseconds on POSIX, FILETIME ticks on Windows. */
    uint64_t mtime = 0;
    uint64_t ino = 0;
    uint64_t ctime = 0;
  };

  /** False when the path is missing or is not a regular file. */
  inline bool fsh_file_stamp(const char * path, FshFileStamp & out) noexcept {
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA st;
    if (
      !::GetFileAttributesExA(path, GetFileExInfoStandard, &st) || (st.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
    ) {
      return false;
    }
    out.bytes = (static_cast<uint64_t>(st.nFileSizeHigh) << 32) | st.nFileSizeLow;
    out.mtime = (static_cast<uint64_t>(st.ftLastWriteTime.dwHighDateTime) << 32) | st.ftLastWriteTime.dwLowDateTime;
#else
    struct stat st;
    if (::stat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
      return false;
    }
    out.bytes = static_cast<uint64_t>(st.st_size);
    out.ino = static_cast<uint64_t>(st.st_ino);
#  ifdef __APPLE__
    out.mtime =
      (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
    out.ctime =
      (static_cast<uint64_t>(st.st_ctimespec.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_ctimespec.tv_nsec);
#  else
    out.mtime = (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtim.tv_nsec);
    out.ctime = (static_cast<uint64_t>(st.st_ctim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_ctim.tv_nsec);
#  endif
#endif
    return true;
  }

  /**
   * Wall clock in {@link FshFileStamp::mtime}'s units, so "how long ago was this written" is a
   * subtraction. Both sides come from the same clock the filesystem stamps with.
   */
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

  /** One tick of {@link fsh_now_stamp} per second — 100ns units on Windows, nanoseconds elsewhere. */
#ifdef _WIN32
  inline constexpr uint64_t FSH_STAMP_TICKS_PER_SEC = 10000000ull;
#else
  inline constexpr uint64_t FSH_STAMP_TICKS_PER_SEC = 1000000000ULL;
#endif

  /**
   * `path\0size\0mtime\0ino\0ctime` — the cache key for anything keyed on a file's CONTENT rather than its location,
   * so a rebuilt file is never served stale. Content hashing would be airtight and costs a full read,
   * which is the thing these caches exist to avoid.
   *
   * NUL separates because it is the one byte a POSIX path cannot contain, so no size/mtime pair can be
   * read as part of a path and collide.
   */
  inline void fsh_file_stamp_key(const char * path, const FshFileStamp & st, std::string & out) noexcept {
    out.assign(path);
    detail::fsh_append_uint(out, st.bytes);
    detail::fsh_append_uint(out, st.mtime);
    detail::fsh_append_uint(out, st.ino);
    detail::fsh_append_uint(out, st.ctime);
  }

  /** {@link fsh_file_stamp_key} for a caller with no use for the stamp itself. */
  inline bool fsh_file_stamp_key(const char * path, std::string & out) noexcept {
    FshFileStamp st;
    if (!fsh_file_stamp(path, st)) {
      return false;
    }
    fsh_file_stamp_key(path, st, out);
    return true;
  }

}  // namespace fast_fs_hash

#endif
