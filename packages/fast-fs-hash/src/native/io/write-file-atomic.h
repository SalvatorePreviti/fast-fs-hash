#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_H

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstring>

#include "core/napi-helpers.h"
#include "core/ThreadPool.h"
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

#include <string>
#include <utility>

namespace fast_fs_hash {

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

  /** Whether `path` is a file, or a link to one, that holds exactly these bytes, with the mode `mode` (-1: any), which
   *  is set when it differs; false too where it cannot be: a file put in its place can have it. */
  inline bool fsh_file_holds(const char * path, const char * data, size_t len, [[maybe_unused]] int mode) noexcept {
    FfshFile file = FfshFile::open_regular(path);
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
      if (n <= 0 || std::cmp_not_equal(n, want) || memcmp(buf, data + pos, want) != 0) {
        return false;
      }
      pos += want;
    }
#ifndef _WIN32
    if (mode >= 0) {
      struct stat st;
      return ::fstat(file.fd, &st) == 0 &&
        (std::cmp_equal(st.st_mode & 07777, mode) || ::fchmod(file.fd, static_cast<mode_t>(mode)) == 0);
    }
#endif
    return true;
  }

#ifndef _WIN32
  /** Where a write to `path` lands: a symlink's target when it is a regular file (`resolved`; the link stays), else
   *  `path` (a link to anything else, or to nothing, is replaced); with the stat of the file it replaces, its mode 0
   *  where there is none.
   */
  inline const char * fsh_write_target_(
    const char * path, char (&resolved)[PATH_MAX], struct stat & replaced
  ) noexcept {
    replaced.st_mode = 0;
    struct stat st{};
    const bool link = ::lstat(path, &st) == 0 && S_ISLNK(st.st_mode);
    if (link && ::realpath(path, resolved) != nullptr) {
      ::stat(resolved, &st);  // failing, it leaves the link's
    }
    if (!S_ISREG(st.st_mode)) {
      return path;
    }
    replaced = st;
    return link ? resolved : path;
  }

  /** Gives a new file the mode of the one it replaces, but for its set-ID bits where the owner or the group is another:
   *  they would let others act for someone. Where the system refuses, as a set-group-ID bit of a group not the user's,
   *  without them. */
  inline void fsh_keep_mode_(int fd, const struct stat & replaced) noexcept {
    mode_t mode = replaced.st_mode & 07777;
    struct stat st;
    if (
      (mode & (S_ISUID | S_ISGID)) != 0 &&
      (::fstat(fd, &st) != 0 || st.st_uid != replaced.st_uid || st.st_gid != replaced.st_gid)
    ) [[unlikely]] {
      mode &= 01777;
    }
    if (::fchmod(fd, mode) != 0) [[unlikely]] {
      ::fchmod(fd, mode & 0777);
    }
  }
#endif

  /** How much of `target` its temp name begins with: all of it, or less where a name of 255 bytes has no room for the
   *  ending, cut between two letters. */
  inline int fsh_temp_stem_(const char * target) noexcept {
    constexpr size_t MOST = 255 - sizeof(".12345678.tmp") + 1;
    const size_t len = strlen(target);
    size_t name = len;
    while (name > 0 && target[name - 1] != '/') {
#ifdef _WIN32
      if (target[name - 1] == '\\') {
        break;
      }
#endif
      --name;
    }
    size_t end = len;
    if (len - name > MOST) [[unlikely]] {
      end = name + MOST;
      while (end > name + 1 && (static_cast<unsigned char>(target[end]) & 0xC0) == 0x80) {
        --end;
      }
    }
    return static_cast<int>(end);
  }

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
   * Write `len` bytes to `path` so a concurrent reader, and the machine after a power cut, sees either the old file or
   * the new one, never a partial one: the bytes go to a temp file beside the target, are ordered on the disk before
   * what follows (not without `flush`: then a power cut may leave it cut), and the temp is renamed over it. On POSIX a
   * link to a regular file is written through (its target replaced, the link kept), and the file has the mode `mode`,
   * with -1 the one it had (fsh_keep_mode_), or where none was `newMode`.
   *
   * Beside it, because a rename is only atomic within a filesystem and a sibling always is. The missing parent
   * `folders` are made with the temp; without `folders` one missing fails it. The temp is created
   * exclusively under a fresh name (pid, a counter and the clock, hashed to 8 hex digits: a name taken is
   * retried), so no two writers, in one process or across PID namespaces sharing a folder, ever share one.
   *
   * Any failure removes the temp file. Returns 0, or libuv's code of the system's error.
   */
  inline int fsh_write_file_atomic(
    const char * path,
    const char * data,
    size_t len,
    [[maybe_unused]] int mode,
    [[maybe_unused]] int newMode,
    bool flush,
    bool folders
  ) noexcept {
    if (path[0] == '\0') [[unlikely]] {
      return UV_ENOENT;
    }
#ifndef _WIN32
    char resolved[PATH_MAX];
    struct stat replaced;
    const char * const target = fsh_write_target_(path, resolved, replaced);
    const bool keeps = mode < 0 && replaced.st_mode != 0;
    const int asked = mode >= 0 || keeps ? mode : newMode;
    const int tempMode = keeps || asked >= 0 ? 0600 : 0666;  // never open wider than the file is to be
#else
    const char * const target = path;
    const int tempMode = 0666;
#endif
    char tmp[FSH_MAX_PATH];
    const int stem = fsh_temp_stem_(target);
    FfshFile file;
    for (int attempt = 0; !file; ++attempt) {
      const int n = snprintf(tmp, sizeof(tmp), "%.*s.%08x.tmp", stem, target, static_cast<unsigned>(fsh_temp_id()));
      if (n <= 0 || static_cast<size_t>(n) >= sizeof(tmp)) [[unlikely]] {
        return UV_ENAMETOOLONG;
      }
      file = FfshFile::create_new(tmp, tempMode, folders);
      if (!file && (attempt == 7 || !fsh_create_collided_())) [[unlikely]] {
        return fsh_last_system_error();
      }
    }

    int error = file.write_all(reinterpret_cast<const uint8_t *>(data), len) ? 0 : fsh_last_system_error();
#ifndef _WIN32
    // After the bytes, as a write clears the set-user-ID bit
    if (error == 0 && keeps) {
      fsh_keep_mode_(file.fd, replaced);
    } else if (error == 0 && asked >= 0 && ::fchmod(file.fd, static_cast<mode_t>(asked)) != 0) [[unlikely]] {
      error = fsh_last_system_error();
    }
#endif
    if (error == 0 && flush) {
      ThreadPool::long_task();  // it waits for the disk
      if (!file.barrier()) [[unlikely]] {
        error = fsh_last_system_error();
      }
    }
    if (!file.close() && error == 0) [[unlikely]] {  // closed first: Windows cannot rename or delete an open file
      error = fsh_last_system_error();
    }
    if (error == 0 && !FfshFile::rename_file(tmp, target)) [[unlikely]] {
      error = fsh_last_system_error();
    }
    if (error != 0) [[unlikely]] {
      FfshFile::unlink_file(tmp);
    }
    return error;
  }

  /** One writeFileAtomic, on whichever thread runs it. */
  struct FshAtomicWrite {
    std::string path;
    int mode = -1;  // -1: the one the file has
    int newMode = -1;  // where no file was and `mode` is -1; -1: 0666 less the umask
    bool onlyIfChanged = true;
    bool flush = true;
    bool folders = true;  // the missing parent ones are made

    /** 1 when it wrote, 0 when the file held the bytes already, else libuv's code of the system's error. */
    int run(const char * data, size_t len) const noexcept {
      const char * const at = this->path.c_str();
      if (this->onlyIfChanged && fsh_file_holds(at, data, len, this->mode)) {
        return 0;
      }
      const int error = fsh_write_file_atomic(at, data, len, this->mode, this->newMode, this->flush, this->folders);
      if (error == 0) [[likely]] {
        return 1;
      }
      // Another writer of the same bytes, in between, leaves the caller with what it wanted.
      return this->onlyIfChanged && fsh_file_holds(at, data, len, this->mode) ? 0 : error;
    }
  };

}  // namespace fast_fs_hash

#endif
