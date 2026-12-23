#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_H

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstring>

#include "io/file-stamp.h"
#include "io/FfshFile.h"

#ifdef _WIN32
#  include <process.h>
#else
#  include <climits>
#  include <cstdlib>
#  include <sys/stat.h>
#  include <unistd.h>
#endif

#include <utility>

namespace fast_fs_hash {

  /**
   * What a write did, as the numbers `writeFileAtomic` resolves to. Negative is the only failure, so a
   * caller tests `< 0` rather than remembering which of the three successes it got.
   */
  enum class FshWriteFileResult : int8_t {
    FAILED = -1,
    UNCHANGED = 0,
    WRITTEN = 1,
    RACED = 2,
  };

  /** This process, for the temp name — two runs share a cache directory and must not share temps. */
  inline unsigned long fsh_current_pid() noexcept {
#ifdef _WIN32
    return static_cast<unsigned long>(_getpid());
#else
    return static_cast<unsigned long>(::getpid());
#endif
  }

  /** A fresh id for a temp name: the pid, a counter and the clock, hashed, as two PID namespaces may share a folder. */
  inline uint64_t fsh_temp_id() noexcept {
    static std::atomic<uint64_t> seq{0};
    const uint64_t parts[3] = {
      static_cast<uint64_t>(fsh_current_pid()),
      seq.fetch_add(1, std::memory_order_relaxed),
      fsh_clock_ns(),
    };
    return XXH3_64bits(parts, sizeof(parts));
  }

  /**
   * Does `path` already hold exactly these bytes? A writer that leaves an unchanged file alone keeps
   * its mtime — which is what everything watching it keys on, from a test runner deciding to rerun to a
   * reader gating its own reload.
   *
   * Compared here rather than in the caller so the old bytes never cross into a JS string, and so the
   * read and the write that may follow it are one trip to the pool.
   */
  inline bool fsh_file_content_equals(const char * path, const char * data, size_t len) noexcept {
    FfshFile file(path);
    if (!file) {
      return false;
    }
    const int64_t size = file.fsize();
    if (size < 0 || std::cmp_not_equal(size, len)) {
      return false;
    }
    char buf[8192];
    size_t pos = 0;
    while (pos < len) {
      const size_t want = len - pos < sizeof(buf) ? len - pos : sizeof(buf);
      const int64_t n = file.read_at_most(buf, want);
      if (n <= 0 || std::cmp_not_equal(n, want)) {
        return false;
      }
      if (memcmp(buf, data + pos, want) != 0) {
        return false;
      }
      pos += want;
    }
    return true;
  }

#ifndef _WIN32
  /** Where a write to `path` lands: a symlink's target when it is a regular file (`resolved`; the link stays), else
   *  `path` (a link to anything else, or to nothing, is replaced); with the mode for the new file to keep (-1: none).
   */
  inline const char * fsh_write_target_(const char * path, char (&resolved)[PATH_MAX], int & mode) noexcept {
    mode = -1;
    struct stat st;
    if (::lstat(path, &st) != 0) {
      return path;
    }
    if (!S_ISLNK(st.st_mode)) {
      // mode_t is 16 bits on macOS, unsigned int on Linux
      // NOLINTNEXTLINE(readability-redundant-casting)
      mode = static_cast<int>(st.st_mode & 07777);
      return path;
    }
    if (::realpath(path, resolved) == nullptr || ::stat(resolved, &st) != 0 || !S_ISREG(st.st_mode)) {
      return path;
    }
    // mode_t is 16 bits on macOS, unsigned int on Linux
    // NOLINTNEXTLINE(readability-redundant-casting)
    mode = static_cast<int>(st.st_mode & 07777);
    return resolved;
  }
#endif

  /** Whether the failed exclusive create found the name taken, the one failure a fresh name can cure. */
  inline bool fsh_create_collided_() noexcept {
#ifdef _WIN32
    const DWORD error = ::GetLastError();
    return error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS;
#else
    return errno == EEXIST;
#endif
  }

  /**
   * Write `len` bytes to `path` so a concurrent reader sees either the old file or the new one, never a
   * partial write: the bytes go to a temp file beside the target, which is then renamed over it. On POSIX a
   * symlink to a regular file is written through (its target replaced, the link kept), and the file keeps its mode.
   *
   * Beside it, because a rename is only atomic within a filesystem and a sibling always is — which is
   * also why the parent directory is created for the temp rather than for the target. The temp is created
   * exclusively under a fresh name (pid, a counter and the clock, hashed to 8 hex digits: a name taken is
   * retried), so no two writers, in one process or across PID namespaces sharing a folder, ever share one.
   *
   * Any failure removes the temp file: an interrupted write would otherwise leave a partial file that
   * matches no retention glob, so nothing would ever collect it.
   *
   * Returns `nullptr` on success, or a static message. Deliberately does NOT fsync: this exists for
   * caches and generated artifacts, where a machine that dies mid-write rebuilds them, and the barrier
   * costs more than the whole write.
   */
  inline const char * fsh_write_file_atomic(const char * path, const void * data, size_t len) noexcept {
    if ((path == nullptr) || path[0] == '\0') [[unlikely]] {
      return "writeFileAtomic: path must not be empty";
    }
#ifndef _WIN32
    char resolved[PATH_MAX];
    int mode = -1;
    const char * const target = fsh_write_target_(path, resolved, mode);
#else
    const char * const target = path;
#endif
    char tmp[FSH_MAX_PATH];
    FfshFile file;
    for (int attempt = 0; !file; ++attempt) {
      if (attempt == 8) [[unlikely]] {
        return "writeFileAtomic: cannot create temp file";
      }
      const int n = snprintf(tmp, sizeof(tmp), "%s.%08x.tmp", target, static_cast<unsigned>(fsh_temp_id()));
      if (n <= 0 || static_cast<size_t>(n) >= sizeof(tmp)) [[unlikely]] {
        return "writeFileAtomic: path too long";
      }
      file = FfshFile::create_new(tmp);  // creates parent directories
      if (!file && !fsh_create_collided_()) [[unlikely]] {
        return "writeFileAtomic: cannot create temp file";
      }
    }

    {
#ifndef _WIN32
      if (mode >= 0) {
        ::fchmod(file.fd, static_cast<mode_t>(mode));  // best-effort: a mode this user cannot set keeps the default
      }
#endif
      const bool written = file.write_all(static_cast<const uint8_t *>(data), len);
      if (!file.close() || !written) [[unlikely]] {  // closed first: Windows cannot rename or delete an open file
        FfshFile::unlink_file(tmp);
        return "writeFileAtomic: write failed";
      }
    }

    if (!FfshFile::rename_file(tmp, target)) [[unlikely]] {
      FfshFile::unlink_file(tmp);
      return "writeFileAtomic: rename failed";
    }
    return nullptr;
  }

}  // namespace fast_fs_hash

#endif
