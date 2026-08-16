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

  /**
   * `path\0size\0mtime` — the cache key for anything keyed on a file's CONTENT rather than its location,
   * so a rebuilt file is never served stale. Content hashing would be airtight and costs a full read,
   * which is the thing these caches exist to avoid.
   *
   * False when the path is missing or not a regular file. NUL separates because it is the one byte a
   * POSIX path cannot contain, so no size/mtime pair can be read as part of a path and collide.
   */
  inline bool fsh_file_stamp_key(const char * path, std::string & out) noexcept {
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA st;
    if (!::GetFileAttributesExA(path, GetFileExInfoStandard, &st) || (st.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      return false;
    }
    const uint64_t bytes = (static_cast<uint64_t>(st.nFileSizeHigh) << 32) | st.nFileSizeLow;
    const uint64_t stamp =
      (static_cast<uint64_t>(st.ftLastWriteTime.dwHighDateTime) << 32) | st.ftLastWriteTime.dwLowDateTime;
#else
    struct stat st;
    if (::stat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
      return false;
    }
    const uint64_t bytes = static_cast<uint64_t>(st.st_size);
#  ifdef __APPLE__
    const uint64_t stamp =
      static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ull + static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
    const uint64_t stamp =
      static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ull + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
#endif
    out.assign(path);
    detail::fsh_append_uint(out, bytes);
    detail::fsh_append_uint(out, stamp);
    return true;
  }

}  // namespace fast_fs_hash

#endif
