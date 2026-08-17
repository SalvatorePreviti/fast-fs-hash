#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_H

#include <atomic>
#include <cstdio>
#include <cstring>

#include "FfshFile.h"

#ifdef _WIN32
#  include <process.h>
#else
#  include <unistd.h>
#endif

namespace fast_fs_hash {

  /**
   * What a write did, as the numbers `writeFileAtomic` resolves to. Negative is the only failure, so a
   * caller tests `< 0` rather than remembering which of the three successes it got.
   */
  enum FshWriteFileResult : int32_t {
    FSH_WRITE_FILE_FAILED = -1,
    FSH_WRITE_FILE_UNCHANGED = 0,
    FSH_WRITE_FILE_WRITTEN = 1,
    FSH_WRITE_FILE_RACED = 2,
  };

  /** This process, for the temp name — two runs share a cache directory and must not share temps. */
  inline unsigned long fsh_current_pid() noexcept {
#ifdef _WIN32
    return static_cast<unsigned long>(_getpid());
#else
    return static_cast<unsigned long>(::getpid());
#endif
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
    FfshFile fh(path);
    if (!fh) {
      return false;
    }
    const int64_t size = fh.fsize();
    if (size < 0 || static_cast<uint64_t>(size) != len) {
      return false;
    }
    char buf[8192];
    size_t at = 0;
    while (at < len) {
      const size_t want = len - at < sizeof(buf) ? len - at : sizeof(buf);
      const int64_t n = fh.read_at_most(buf, want);
      if (n <= 0 || static_cast<size_t>(n) != want) {
        return false;
      }
      if (memcmp(buf, data + at, want) != 0) {
        return false;
      }
      at += want;
    }
    return true;
  }

  /**
   * Write `len` bytes to `path` so a concurrent reader sees either the old file or the new one, never a
   * partial write: the bytes go to a temp file beside the target, which is then renamed over it.
   *
   * Beside it, because a rename is only atomic within a filesystem and a sibling always is — which is
   * also why the parent directory is created for the temp rather than for the target. The temp name
   * carries the pid and a counter, so neither two processes sharing a cache directory nor two writes in
   * flight in one process can pick the same one.
   *
   * Any failure removes the temp file: an interrupted write would otherwise leave a partial file that
   * matches no retention glob, so nothing would ever collect it.
   *
   * Returns `nullptr` on success, or a static message. Deliberately does NOT fsync: this exists for
   * caches and generated artifacts, where a machine that dies mid-write rebuilds them, and the barrier
   * costs more than the whole write.
   */
  inline const char * fsh_write_file_atomic(const char * path, const void * data, size_t len) noexcept {
    if (!path || path[0] == '\0') [[unlikely]] {
      return "writeFileAtomic: path must not be empty";
    }
    static std::atomic<uint64_t> seq{0};
    char tmp[FSH_MAX_PATH];
    const int n = snprintf(
      tmp,
      sizeof(tmp),
      "%s.%lx.%llx.tmp",
      path,
      fsh_current_pid(),
      static_cast<unsigned long long>(seq.fetch_add(1, std::memory_order_relaxed))
    );
    if (n <= 0 || static_cast<size_t>(n) >= sizeof(tmp)) [[unlikely]] {
      return "writeFileAtomic: path too long";
    }

    {
      FfshFile f = FfshFile::open_rw(tmp);  // creates parent directories
      if (!f) [[unlikely]] {
        return "writeFileAtomic: cannot create temp file";
      }
      // Truncate as well as write: the name is unique per process and counter, but a crashed run with
      // this pid can have left one behind, and its tail would survive a shorter write.
      if (!f.write_all(static_cast<const uint8_t *>(data), len) || !f.truncate(len)) [[unlikely]] {
        f.close();
        FfshFile::unlink_file(tmp);
        return "writeFileAtomic: write failed";
      }
    }  // closed here: Windows cannot rename a file that is still open

    if (!FfshFile::rename_file(tmp, path)) [[unlikely]] {
      FfshFile::unlink_file(tmp);
      return "writeFileAtomic: rename failed";
    }
    return nullptr;
  }

}  // namespace fast_fs_hash

#endif
