#ifndef _FAST_FS_HASH_FFSH_FILE_POSIX_H
#define _FAST_FS_HASH_FFSH_FILE_POSIX_H

#ifndef _WIN32

#  include "core/ThreadPool.h"
#  include "core/includes.h"
#  include "io/CacheEntry.h"
#  include "io/hash-file-helpers.h"

#  include <sys/file.h>  // IWYU pragma: keep (flock: macOS declares it in fcntl.h, Linux only here)
#  include <sys/uio.h>
#  include <time.h>

#  ifdef __APPLE__
#    include <sys/attr.h>
#    include <sys/vnode.h>
#  endif

#  include <algorithm>

namespace fast_fs_hash {

  /** Scatter-gather buffer descriptor — alias of POSIX `struct iovec` so we
   *  can pass it directly to `::writev`. The Win32 build defines a struct
   *  with the same field shape; call sites use FfshIoVec on both platforms. */
  using FfshIoVec = ::iovec;

  /** Opaque file handle token — the fd itself. -1 = invalid. */
  using FfshFileHandle = int32_t;
  static constexpr FfshFileHandle FFSH_FILE_HANDLE_INVALID = -1;

  /** Below this, the DirFd open()+close() costs more than the path resolutions it saves. */
  static constexpr size_t MIN_DIR_FD_FILES = 4;

  /**
   * RAII file handle — POSIX implementation.
   *
   * Read-only constructors (hashing hot path):
   *   O_RDONLY | O_CLOEXEC (+ O_NOATIME on Linux).
   *   Supports openat() for dir-fd-relative access.
   *
   * Read/write factories (cache files):
   *   open_locked().
   *
   * Locking:
   *   open_locked() opens/creates the file and acquires an exclusive
   *   flock(2) lock. flock locks are per-open-file-description (per-OFD),
   *   so two open() calls in the same process — including from different
   *   worker_threads — get independent locks and serialize correctly.
   *   (POSIX fcntl byte-range locks are per-PROCESS and would silently
   *   collapse cross-thread serialization, so we cannot use them here.)
   *   The lock is released when close() is called or the fd is closed.
   *   Supports blocking, non-blocking, and timeout.
   *
   * On destruction: closes fd.
   */
  // NOLINTBEGIN(readability-make-member-function-const): a method reading or writing the file the handle names is not
  // const, though it leaves the handle itself as it was (as on Windows)
  class FfshFile : NonCopyable {
   public:
    int fd = -1;

    /** The most one positional read asks of the kernel, to bound its commitment. */
    static constexpr size_t PREAD_CHUNK = size_t{512} << 10;
    /** The most one read or write asks: macOS fails both past INT_MAX. Far above PREAD_CHUNK, so a whole file read at
     * once still takes one call per GiB. */
    static constexpr size_t IO_CHUNK = size_t{1} << 30;

   private:
    /** True once open_locked() acquired an flock(LOCK_EX) on `fd`. On macOS this
     *  drives an explicit LOCK_UN before close (release-on-close can lag a
     *  concurrent flock() probe); Linux/BSD release synchronously in close(). */
    bool locked_ = false;

   public:
    /** Open by absolute path (UTF-8) for sequential reading. */
    explicit FfshFile(const char * path) noexcept : fd(open_rd(path)) {}

    /** Open relative to a directory fd via openat().
     *  Avoids a second full path resolution when the file has already been
     *  located relative to an open directory (e.g. from fstatat). */
    FfshFile(int dir_fd, const char * rel_path) noexcept : fd(open_rd_at_(dir_fd, rel_path)) {}

    FfshFile() noexcept = default;

    /** `path` opened for reading only where it is a regular file: a FIFO, a socket or a device put in its place is
     *  never waited on. */
    static FfshFile open_regular(const char * path) noexcept {
      FfshFile file;
      const int fd = open_rd(path, O_NONBLOCK);
      struct stat st;
      if (fd >= 0 && ::fstat(fd, &st) == 0 && S_ISREG(st.st_mode)) {
        file.fd = fd;
      } else if (fd >= 0) {
        ::close(fd);
      }
      return file;
    }

    ~FfshFile() noexcept { this->close_locked_(); }

    FfshFile(FfshFile && other) noexcept : fd(other.fd), locked_(other.locked_) {
      other.fd = -1;
      other.locked_ = false;
    }

    FfshFile & operator=(FfshFile && other) noexcept {
      if (this != &other) {
        this->close_locked_();
        this->fd = other.fd;
        this->locked_ = other.locked_;
        other.fd = -1;
        other.locked_ = false;
      }
      return *this;
    }

    /** Returns true if the file was opened successfully. */
    FSH_FORCE_INLINE explicit operator bool() const noexcept { return this->fd >= 0; }

    /** Close the fd. A held flock is dropped explicitly first (see locked_). Safe to call multiple times.
     *  False where the system tells only now that a write failed, as a network volume or a quota may. */
    bool close() noexcept {
      const bool whole = this->close_locked_();
      this->fd = -1;
      return whole;
    }

    /** Alias of close(): the lock release is now handled by the close
     *  chokepoint. Kept so lock-holding call sites read as intentional. */
    void unlock_close() noexcept { this->close(); }

    /** Release ownership of the fd without closing. Caller is responsible for closing. */
    int release() noexcept {
      const int oldFd = this->fd;
      this->fd = -1;
      return oldFd;
    }

    /**
     * Lock cancellation token — POSIX implementation.
     *
     * All cancellable lock paths use poll_lock_ (non-blocking flock(LOCK_NB)
     * with exponential backoff). fire() sets fired_=true; poll_lock_ checks
     * is_fired() between attempts and exits promptly.
     *
     * Why not close the fd to wake a blocked flock?
     * POSIX doesn't guarantee that closing an fd from thread B wakes a
     * blocked flock() on that fd in thread A. Polling with non-blocking
     * flock(LOCK_NB) is the only portable approach.
     */
    struct LockCancelList;

    struct LockCancel : NonCopyable {
      std::atomic<bool> fired_{false};
      const volatile uint8_t * cancelByte_ = nullptr;
      LockCancel * prev_ = nullptr;
      LockCancel * next_ = nullptr;
      LockCancelList * list_ = nullptr;

      bool is_fired() const noexcept {
        return this->fired_.load(std::memory_order_acquire) ||
          ((this->cancelByte_ != nullptr) && *this->cancelByte_ != 0);
      }

      /** Signal cancellation. Safe to call from any thread, multiple times. */
      void fire() noexcept { this->fired_.store(true, std::memory_order_release); }
    };

    /** JS-thread-only doubly-linked list of active LockCancel tokens.
     *  Workers register on construction, unregister on destruction.
     *  fire_all() before pool.shutdown() ensures poll_lock_ threads see
     *  is_fired()==true and exit within one sleep interval. */
    struct LockCancelList {
      LockCancel * head_ = nullptr;

      void add(LockCancel * cancel) noexcept {
        cancel->list_ = this;
        cancel->prev_ = nullptr;
        cancel->next_ = this->head_;
        if (this->head_ != nullptr) {
          this->head_->prev_ = cancel;
        }
        this->head_ = cancel;
      }

      void remove(LockCancel * cancel) noexcept {
        if (cancel->list_ != this) {
          return;
        }
        if (cancel->prev_ != nullptr) {
          cancel->prev_->next_ = cancel->next_;
        } else {
          this->head_ = cancel->next_;
        }
        if (cancel->next_ != nullptr) {
          cancel->next_->prev_ = cancel->prev_;
        }
        cancel->list_ = nullptr;
      }

      void fire_all() noexcept {
        for (LockCancel * cancel = this->head_; cancel != nullptr; cancel = cancel->next_) {
          cancel->fire();
        }
      }

      /** Find the LockCancel whose cancelByte_ matches the given pointer and fire it.
       *  Called from JS thread when AbortSignal fires (via cacheFireCancel). */
      bool fire_by_cancel_byte(const volatile uint8_t * cancelByte) noexcept {
        if (cancelByte == nullptr) {
          return false;
        }
        for (LockCancel * cancel = this->head_; cancel != nullptr; cancel = cancel->next_) {
          if (cancel->cancelByte_ == cancelByte) {
            cancel->fire();
            return true;
          }
        }
        return false;
      }
    };

    /**
     * Open-or-create a cache file and acquire an exclusive flock(2) lock.
     *
     * Returns an invalid FfshFile on failure (lock contention, timeout, cancel, I/O error).
     * Callers check `if (!file)` — lock failure is a normal status, not an exception.
     *
     * @param path      Cache file path.
     * @param timeoutMs -1 = block forever, 0 = non-blocking try, >0 = timeout in ms.
     * @param cancel    Optional LockCancel — fire() sets fired_ flag; poll_lock_ exits within one sleep.
     * @return FfshFile with the locked fd, or invalid on failure.
     */
    static FSH_NO_INLINE FfshFile
    open_locked(const char * path, int timeoutMs, LockCancel * cancel = nullptr) noexcept {
      FfshFile file;

      if ((path == nullptr) || path[0] == '\0') [[unlikely]] {
        return file;
      }
      if (strlen(path) >= FSH_MAX_PATH) [[unlikely]] {
        return file;
      }

      file.fd = open_rw_mkdir_fd_(path);
      if (file.fd < 0) [[unlikely]] {
        return file;
      }

      if (timeoutMs == 0) {
        if (flock_op_(file.fd, LOCK_EX | LOCK_NB) != 0) [[unlikely]] {
          file.close();
          return file;
        }
      } else {
        // Poll with non-blocking flock + exponential backoff.
        // cacheFireCancel (called from JS) sets fired_ flag; poll_lock_ checks
        // is_fired() between attempts and exits within one sleep interval (≤25ms).
        if (poll_lock_(file.fd, LOCK_EX, timeoutMs < 0 ? INT_MAX : timeoutMs, cancel) != 0) [[unlikely]] {
          file.close();
          return file;
        }
      }

      file.locked_ = true;
      return file;
    }

    /** Open-or-create a file for read/write with mkdir-p. No locking. */
    static FSH_NO_INLINE FfshFile open_rw(const char * path) noexcept {
      FfshFile file;
      if ((path == nullptr) || path[0] == '\0') [[unlikely]] {
        return file;
      }
      file.fd = open_rw_mkdir_fd_(path);
      return file;
    }

    /** Create `path` for read/write, its missing parent `folders` too, failing when it exists: a name no other writer
     *  holds. Its mode is `mode` less the umask. */
    static FSH_NO_INLINE FfshFile create_new(const char * path, int mode = 0666, bool folders = true) noexcept {
      FfshFile file;
      if ((path == nullptr) || path[0] == '\0') [[unlikely]] {
        return file;
      }
      file.fd = folders ? open_rw_mkdir_fd_(path, O_EXCL, mode) : open_rw_fd_(path, O_EXCL, mode);
      return file;
    }

    /** Creates `name` in the folder `dirFd` for writing, failing when anything is there, a link too: none is followed.
     *  Its mode is `mode` less the umask. */
    static FfshFile create_new_at(int dirFd, const char * name, int mode) noexcept {
      FfshFile file;
      do {
        file.fd = ::openat(dirFd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
      } while (file.fd < 0 && errno == EINTR);
      return file;
    }

    /** Non-blocking check: returns true if the file is currently locked by another holder.
     *  Opens a fresh fd (a new OFD) and tries flock(LOCK_EX|LOCK_NB). Since flock locks
     *  are per-OFD, this correctly competes with holders in this process *and* in others.
     *  Releases the trial lock immediately on success (or via close on failure). */
    static bool is_locked(const char * cachePath) noexcept {
      if ((cachePath == nullptr) || cachePath[0] == '\0') [[unlikely]] {
        return false;
      }
      const int fd = open_eintr_(cachePath, O_RDONLY | O_CLOEXEC);
      if (fd < 0) [[unlikely]] {
        return false;
      }
      const int rc = flock_op_(fd, LOCK_EX | LOCK_NB);
      if (rc == 0) {
        // Got the lock — file was unlocked. Release before closing for clarity.
        flock_op_(fd, LOCK_UN);
      }
      ::close(fd);
      return rc != 0;
    }

    /**
     * Wait until the file is no longer exclusively locked, or timeout/cancellation.
     *
     * poll_lock_: non-blocking flock(LOCK_SH | LOCK_NB) + exponential backoff.
     *
     * @param cachePath  File path.
     * @param timeoutMs  -1 = block forever, 0 = non-blocking, >0 = timeout in ms.
     * @param cancel     Optional LockCancel — fire() sets fired_ flag; poll exits within one sleep.
     * @return true if the file is (now) unlocked, false on timeout/cancel/error.
     */
    static FSH_COLD bool wait_unlocked(const char * cachePath, int timeoutMs, LockCancel * cancel = nullptr) noexcept {
      if ((cachePath == nullptr) || cachePath[0] == '\0') [[unlikely]] {
        return true;
      }
      const int fd = open_eintr_(cachePath, O_RDONLY | O_CLOEXEC);
      if (fd < 0) [[unlikely]] {
        return true;  // Can't open → not locked (or doesn't exist)
      }

      bool acquired = false;
      if (timeoutMs == 0) {
        acquired = flock_op_(fd, LOCK_SH | LOCK_NB) == 0;
      } else {
        acquired = poll_lock_(fd, LOCK_SH, timeoutMs < 0 ? INT_MAX : timeoutMs, cancel) == 0;
      }

      // close() releases the flock — no explicit LOCK_UN needed.
      ::close(fd);
      return acquired;
    }

    /**
     * Read up to len bytes into buf, at most IO_CHUNK at once (macOS read(2) fails past INT_MAX). Returns bytes read
     * (> 0), 0 on EOF, or -1 on error. Retries automatically on EINTR.
     */
    FSH_FORCE_INLINE int64_t read(void * buf, size_t len) noexcept {
      for (;;) {
        const ssize_t n = ::read(this->fd, buf, len < IO_CHUNK ? len : IO_CHUNK);
        if (n >= 0) [[likely]] {
          return static_cast<int64_t>(n);
        }
        if (errno == EINTR) [[likely]] {
          continue;
        }
        return -1;
      }
    }

    /**
     * Read up to len bytes into buf, retrying until len bytes are read,
     * EOF is reached, or an error occurs.
     */
    FSH_FORCE_INLINE int64_t read_at_most(void * buf, size_t len) noexcept {
      size_t total = 0;
      auto * bytes = static_cast<unsigned char *>(buf);
      while (total < len) {
        const int64_t n = this->read(bytes + total, len - total);
        if (n <= 0) [[unlikely]] {
          return total > 0 ? static_cast<int64_t>(total) : n;
        }
        total += static_cast<size_t>(n);
      }
      return static_cast<int64_t>(total);
    }

    /**
     * Positional read: like {@link read_at_most} but takes an explicit file
     * offset (does not touch the fd's seek position). Chunked at PREAD_CHUNK
     * to bound the kernel commitment per syscall; EINTR-safe.
     */
    FSH_FORCE_INLINE int64_t pread_at_most(void * buf, size_t len, size_t offset) noexcept {
      size_t total = 0;
      auto * bytes = static_cast<unsigned char *>(buf);
      while (total < len) {
        const size_t want = len - total < PREAD_CHUNK ? len - total : PREAD_CHUNK;
        // offset + total is computed in 64-bit size_t already
        // NOLINTNEXTLINE(bugprone-misplaced-widening-cast)
        const ssize_t n = ::pread(this->fd, bytes + total, want, static_cast<off_t>(offset + total));
        if (n > 0) [[likely]] {
          total += static_cast<size_t>(n);
          continue;
        }
        if (n == 0) [[unlikely]] {
          return static_cast<int64_t>(total);  // EOF
        }
        if (errno == EINTR) [[likely]] {
          continue;
        }
        return total > 0 ? static_cast<int64_t>(total) : -1;
      }
      return static_cast<int64_t>(total);
    }

    /** Return the file size in bytes, or -1 on error. */
    int64_t fsize() const noexcept {
      struct stat st{};
      if (fstat_eintr_(this->fd, st) != 0) {
        return -1;
      }
      return static_cast<int64_t>(st.st_size);
    }

    /** Write all bytes. Returns true on success.
     *  Retries on EINTR. Treats n <= 0 (other than EINTR) as fatal. */
    bool write_all(const uint8_t * data, size_t len) noexcept {
      size_t total = 0;
      while (total < len) {
        const ssize_t n = ::write(this->fd, data + total, len - total < IO_CHUNK ? len - total : IO_CHUNK);
        if (n > 0) [[likely]] {
          total += static_cast<size_t>(n);
          continue;
        }
        if (n == 0 || errno != EINTR) [[likely]] {
          return false;
        }
      }
      return true;
    }

    /** Vectored write — gather-write multiple buffers in one syscall.
     *  Avoids an intermediate memcpy when the caller already has the bytes
     *  laid out across separate buffers (e.g. [header][body]).
     *
     *  Mutates the `iov` array on partial writes (advances/shrinks entries).
     *  Caller must pass a local/scratch copy. Retries on EINTR.
     *  `iovcnt` must be > 0 and within IOV_MAX, all of it at most IO_CHUNK. */
    bool write_all_vec(FfshIoVec * iov, int iovcnt) noexcept {
      while (iovcnt > 0) {
        const ssize_t n = ::writev(this->fd, iov, iovcnt);
        if (n > 0) [[likely]] {
          auto adv = static_cast<size_t>(n);
          while (iovcnt > 0 && adv >= iov[0].iov_len) {
            adv -= iov[0].iov_len;
            ++iov;
            --iovcnt;
          }
          if (iovcnt > 0 && adv > 0) {
            iov[0].iov_base = static_cast<uint8_t *>(iov[0].iov_base) + adv;
            iov[0].iov_len -= adv;
          }
          continue;
        }
        if (n == 0 || errno != EINTR) [[likely]] {
          return false;
        }
      }
      return true;
    }

    /** Truncate the file to the given length. Returns true on success. */
    bool truncate(size_t len) noexcept { return ftruncate_eintr_(this->fd, static_cast<off_t>(len)) == 0; }

    /** Pre-allocate contiguous space. Best-effort, failure is ignored. */
    void preallocate(size_t len) noexcept {
#  if defined(__APPLE__) && defined(F_PREALLOCATE)
      fstore_t fst{};
      fst.fst_flags = F_ALLOCATECONTIG;  // try contiguous first
      fst.fst_posmode = F_PEOFPOSMODE;
      fst.fst_length = static_cast<off_t>(len);
      if (::fcntl(this->fd, F_PREALLOCATE, &fst) != 0) {
        fst.fst_flags = F_ALLOCATEALL;  // fall back to non-contiguous
        ::fcntl(this->fd, F_PREALLOCATE, &fst);
      }
#  elif defined(__linux__)
      ::posix_fallocate(this->fd, 0, static_cast<off_t>(len));
#  endif
    }

    /** Seek to a position from the beginning of the file. Returns true on success. */
    bool seek(size_t offset) noexcept { return ::lseek(this->fd, static_cast<off_t>(offset), SEEK_SET) >= 0; }

    /** Advisory hint: prefetch [offset, offset+len) for sequential reading.
     *  Best-effort — issued only on the large-file streaming path so it never
     *  adds a syscall to the small-file fast path. len<=0 means "to EOF".
     *  macOS: async F_RDADVISE. Linux/BSD: posix_fadvise(SEQUENTIAL). */
    FSH_FORCE_INLINE void advise_read(int64_t offset, int64_t len) const noexcept {
#  if defined(__APPLE__) && defined(F_RDADVISE)
      // An unbounded (INT_MAX) F_RDADVISE is a net-negative prefetch — measurably
      // slower than no hint. Cap the "to EOF" (len<=0) case to a sane window.
      static constexpr int64_t RDADVISE_MAX = 64 * 1024 * 1024;
      struct radvisory advisory;
      advisory.ra_offset = static_cast<off_t>(offset);
      advisory.ra_count = static_cast<int>(len > 0 && len < RDADVISE_MAX ? len : RDADVISE_MAX);
      ::fcntl(this->fd, F_RDADVISE, &advisory);
#  else
      ::posix_fadvise(
        this->fd, static_cast<off_t>(offset), static_cast<off_t>(len > 0 ? len : 0), POSIX_FADV_SEQUENTIAL
      );
#  endif
    }

    /** Orders the bytes written so far before what is written next, a rename of the file too: a machine that stops in
     *  between never keeps the second without the first. */
    bool barrier() noexcept {
#  ifdef __APPLE__
      // Refused by some volumes, as a network's. EIO is no refusal: the fsync after it could tell success.
      if (::fcntl(this->fd, F_BARRIERFSYNC) != -1) [[likely]] {
        return true;
      }
      if (errno == EIO) [[unlikely]] {
        return false;
      }
#  endif
      int rc;
      do {
#  ifdef __APPLE__
        rc = ::fsync(this->fd);
#  else
        rc = ::fdatasync(this->fd);
#  endif
      } while (rc != 0 && errno == EINTR);
      return rc == 0;
    }

    /** Waits until the bytes written so far are on the disk where `full`, else until the system handed them to it: a
     *  power cut may then still lose them. */
    bool sync(bool full) noexcept {
#  ifdef __APPLE__
      // Refused by some volumes, as barrier()'s
      if (full && ::fcntl(this->fd, F_FULLFSYNC) != -1) {
        return true;
      }
      if (full && errno == EIO) [[unlikely]] {
        return false;
      }
#  elif defined(__linux__)
      static constexpr unsigned ALL = SYNC_FILE_RANGE_WAIT_BEFORE | SYNC_FILE_RANGE_WRITE | SYNC_FILE_RANGE_WAIT_AFTER;
      if (!full && ::sync_file_range(this->fd, 0, 0, ALL) == 0) {
        return true;
      }
      if (!full && errno == EIO) [[unlikely]] {
        return false;  // the fsync below, for a file system without it, may not tell it again
      }
#  endif
      int rc;
      do {
        rc = ::fsync(this->fd);
      } while (rc != 0 && errno == EINTR);
      return rc == 0;
    }

    /** Close a raw fd. */
    static void close_fd(int fdToClose) noexcept { ::close(fdToClose); }

    /** Makes the folder `path` and its missing parents; one already there is the wanted state. */
    static bool make_dirs(const char * path, mode_t mode = 0777) noexcept {
      return mkdir_p(path, strlen(path), mode) == 0;
    }

    /** Atomic replace. Only atomic within a filesystem — a temp file beside its target always is. */
    static bool rename_file(const char * from, const char * toPath) noexcept { return ::rename(from, toPath) == 0; }

    /** Best-effort delete; a file that is already gone is the wanted state. */
    static void unlink_file(const char * path) noexcept { ::unlink(path); }

    /** fstatat: stat relative to a directory fd. Falls back to stat() when dir_fd < 0. */
    static FSH_FORCE_INLINE bool stat_into_at(int dir_fd, const char * path, CacheEntry & entry) noexcept {
      struct stat st;
      if (dir_fd >= 0) {
        if (fstatat_eintr_(dir_fd, path, st, 0) != 0) [[unlikely]] {
          entry.clearStat();
          return false;
        }
      } else {
        if (stat_eintr_(path, st) != 0) [[unlikely]] {
          entry.clearStat();
          return false;
        }
      }
      return stat_from_struct_(st, entry);
    }

    /** fstat: stat an already-open file descriptor. */
    static FSH_FORCE_INLINE bool fstat_into(int fd, CacheEntry & entry) noexcept {
      struct stat st;
      if (fstat_eintr_(fd, st) != 0) [[unlikely]] {
        entry.clearStat();
        return false;
      }
      return stat_from_struct_(st, entry);
    }

#  ifdef __APPLE__
    /** Minimum acceptable buffer size for `bulk_stat_dir`. 4 KiB is one
     *  filesystem block — below that, getattrlistbulk can fail to fit even
     *  one record on long-name directories. Callers must pass at least
     *  this much; the 32 KiB the hot path actually uses is well over. */
    static constexpr size_t BULK_BUF_MIN_SIZE = 4 * 1024;

    /**
     * Bulk-stat a directory in O(1) syscalls regardless of entry count.
     *
     * Opens `dir_path`, then loops getattrlistbulk until exhausted (or until
     * `maxRecords` records have been DECODED — counts all object types, not
     * just VREG, since the per-record decode cost is what we're bounding).
     * For every regular file decoded, invokes
     *   cb(name_ptr, name_len, ino, mtime_ns, ctime_ns, size)
     * The caller matches names against its expected set.
     *
     * `buf_ptr`/`buf_size` is the caller-owned iteration buffer. Must be
     * at least `BULK_BUF_MIN_SIZE`; 32 KiB is the sweet spot (~250 small
     * records per syscall). No heap allocations performed — the pool worker
     * passes a slice of its hash readBuf so this path is fully stack-resident.
     *
     * When `bloatLimit > 0`, a one-syscall `fgetattrlist(ATTR_DIR_ENTRYCOUNT)`
     * on the already-open dir fd rejects directories holding more than
     * `bloatLimit` total entries (returns -1 → caller runs fstatat fallback).
     * This folds the old separate path-based bloat probe into the same open —
     * one fewer path resolution per promoted directory. `0` disables it.
     *
     * Returns:
     *   >= 0: total regular-file callbacks invoked (may be partial if the
     *         record cap fired — caller treats this same as a partial-match
     *         success and runs the fstatat fallback for unhandled entries).
     *     -1: failure (could not open dir, dir too bloated, a record missing an
     *         attribute asked, or getattrlistbulk errored before any records).
     *         Caller falls back to per-file fstatat.
     *
     * Non-regular entries (subdirs, symlinks, etc.) are skipped silently —
     * they won't satisfy our use case (tracked-file stats) anyway.
     */
    template <typename Cb>
    static FSH_NO_INLINE int bulk_stat_dir(
      const char * dir_path,
      void * buf_ptr,
      size_t buf_size,
      size_t maxRecords,
      size_t bloatLimit,
      // called once per entry: forwarding would move it on the first call
      // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
      Cb && onRecord
    ) noexcept {
      if (!buf_ptr || buf_size < BULK_BUF_MIN_SIZE) [[unlikely]] {
        return -1;
      }
      const int dir_fd = ::open(dir_path, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
      if (dir_fd < 0) [[unlikely]] {
        return -1;
      }

      // Dir-bloat probe on the already-open fd (no second path resolution):
      // reject dirs with far more entries than we track — bulk would burn CPU
      // enumerating untracked siblings, so fstatat wins. Probe failure is
      // non-fatal: fall through to bulk.
      if (bloatLimit > 0) {
        struct attrlist dattrs{};
        dattrs.bitmapcount = ATTR_BIT_MAP_COUNT;
        dattrs.dirattr = ATTR_DIR_ENTRYCOUNT;
        struct __attribute__((packed)) {
          uint32_t length;
          uint32_t entrycount;
        } dreply;
        if (::fgetattrlist(dir_fd, &dattrs, &dreply, sizeof(dreply), 0) == 0 && dreply.entrycount > bloatLimit) {
          ::close(dir_fd);
          return -1;
        }
      }

      struct attrlist attrs{};
      attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
      attrs.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_FILEID |
        ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME;
      attrs.fileattr = ATTR_FILE_DATALENGTH;

      char * const buf = static_cast<char *>(buf_ptr);
      int total = 0;
      size_t recordsSeen = 0;

      while (recordsSeen < maxRecords) {
        const int n = ::getattrlistbulk(dir_fd, &attrs, buf, buf_size, 0);
        if (n < 0) [[unlikely]] {
          if (errno == EINTR) {
            continue;
          }
          ::close(dir_fd);
          return total > 0 ? total : -1;
        }
        if (n == 0) {
          break;
        }

        char * cursor = buf;
        for (int i = 0; i < n && recordsSeen < maxRecords; ++i) {
          ++recordsSeen;
          char * record = cursor;
          const uint32_t rec_len = *reinterpret_cast<uint32_t *>(record);
          cursor += rec_len;

          // The fixed offsets below hold only when every attribute asked came back; a volume returning fewer (FAT,
          // exFAT, SMB, NFS emulate the call) gets the per-file fstatat instead.
          const attribute_set_t returned = *reinterpret_cast<attribute_set_t *>(record + sizeof(uint32_t));
          constexpr attrgroup_t COMMON =
            ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_FILEID | ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME;
          constexpr size_t HEAD =
            sizeof(uint32_t) + sizeof(attribute_set_t) + sizeof(attrreference_t) + sizeof(fsobj_type_t);
          if ((returned.commonattr & COMMON) != COMMON || rec_len < HEAD || cursor > buf + buf_size) [[unlikely]] {
            ::close(dir_fd);
            return -1;
          }
          char * fieldCursor = record + sizeof(uint32_t) + sizeof(attribute_set_t);

          // ATTR_CMN_NAME: attrreference_t = { int32_t attr_dataoffset; uint32_t attr_length }.
          const attrreference_t name_ref = *reinterpret_cast<attrreference_t *>(fieldCursor);
          if (name_ref.attr_dataoffset < 0 || fieldCursor + name_ref.attr_dataoffset + name_ref.attr_length > cursor)
            [[unlikely]] {
            ::close(dir_fd);
            return -1;
          }
          const char * name = reinterpret_cast<const char *>(fieldCursor) + name_ref.attr_dataoffset;
          // attr_length INCLUDES the trailing NUL.
          const size_t name_len = name_ref.attr_length > 0 ? name_ref.attr_length - 1 : 0;
          fieldCursor += sizeof(attrreference_t);

          const fsobj_type_t obj_type = *reinterpret_cast<fsobj_type_t *>(fieldCursor);
          fieldCursor += sizeof(fsobj_type_t);

          // Filter early on object type — for non-regular files the file
          // attributes (ATTR_FILE_DATALENGTH) may not be present in the
          // record on older macOS, and we never invoke the callback for
          // them anyway. The next record was already located via `cursor +=
          // rec_len`, so skipping field decode here is safe.
          if (obj_type != VREG) {
            continue;
          }
          constexpr size_t FULL = HEAD + (2 * sizeof(struct timespec)) + sizeof(uint64_t) + sizeof(off_t);
          if ((returned.fileattr & ATTR_FILE_DATALENGTH) == 0 || rec_len < FULL) [[unlikely]] {
            ::close(dir_fd);
            return -1;
          }

          // Field order matches ATTR_CMN_* bit order — NAME (bit 0), OBJTYPE
          // (bit 3), MODTIME (bit 10), CHGTIME (bit 11), FILEID (bit 25),
          // then file-attrs (DATALENGTH). The kernel packs them tightly with
          // no inter-field padding on macOS (verified via raw record dumps),
          // so the 8-byte fields sit on 4-byte boundaries: memcpy, not a cast.
          struct timespec mtime;
          memcpy(&mtime, fieldCursor, sizeof(mtime));
          fieldCursor += sizeof(mtime);

          struct timespec ctime;
          memcpy(&ctime, fieldCursor, sizeof(ctime));
          fieldCursor += sizeof(ctime);

          uint64_t file_id;
          memcpy(&file_id, fieldCursor, sizeof(file_id));
          fieldCursor += sizeof(file_id);

          off_t data_length;
          memcpy(&data_length, fieldCursor, sizeof(data_length));

          const uint64_t mtime_ns =
            (static_cast<uint64_t>(mtime.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(mtime.tv_nsec);
          const uint64_t ctime_ns =
            (static_cast<uint64_t>(ctime.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(ctime.tv_nsec);
          onRecord(name, name_len, file_id, mtime_ns, ctime_ns, static_cast<uint64_t>(data_length));
          ++total;
        }
      }

      ::close(dir_fd);
      return total;
    }
#  endif  // __APPLE__

    /** Open a file for reading only (no lock). Returns raw fd, -1 on error. */
    /** openat for sequential reading; on Linux without updating the access time where the caller may (EPERM: not
     *  the file's owner). */
    static int open_rd_at_(int dir_fd, const char * rel_path) noexcept {
#  ifdef __linux__
      const int fd = openat_eintr_(dir_fd, rel_path, O_RDONLY | O_CLOEXEC | O_NOATIME);
      if (fd >= 0 || errno != EPERM) [[likely]] {
        return fd;
      }
#  endif
      return openat_eintr_(dir_fd, rel_path, O_RDONLY | O_CLOEXEC);
    }

    /** `extra`: flags beside O_RDONLY | O_CLOEXEC (and O_NOATIME where it is allowed). */
    static int open_rd(const char * path, int extra = 0) noexcept {
#  ifdef __linux__
      int fileFd = open_eintr_(path, O_RDONLY | O_CLOEXEC | O_NOATIME | extra);
      if (fileFd < 0 && errno == EPERM) [[unlikely]] {
        fileFd = open_eintr_(path, O_RDONLY | O_CLOEXEC | extra);
      }
      return fileFd;
#  else
      return open_eintr_(path, O_RDONLY | O_CLOEXEC | extra);
#  endif
    }

   private:
    /** Close `fd` (if open), dropping a held flock synchronously first.
     *  Leaves `fd` unchanged — callers reset it. */
    FSH_FORCE_INLINE bool close_locked_() noexcept {
      if (this->fd >= 0) {
        if (this->locked_) {
#  ifdef __APPLE__
          // macOS release-on-close can lag a concurrent flock() probe, so unlock
          // synchronously. Linux/BSD drop the OFD lock in close() — skip the syscall.
          flock_op_(this->fd, LOCK_UN);
#  endif
          this->locked_ = false;
        }
        return ::close(this->fd) == 0 || errno == EINTR;  // EINTR: closed all the same
      }
      return true;
    }

    /** Apply a flock(2) operation, retrying on EINTR.
     *  `operation` is one of LOCK_SH/LOCK_EX/LOCK_UN, optionally OR'd with LOCK_NB.
     *  Returns 0 on success, -1 on error (errno set). For LOCK_NB contention,
     *  errno is EWOULDBLOCK (== EAGAIN on every supported POSIX target). */
    static FSH_FORCE_INLINE int flock_op_(int fd, int operation) noexcept {
      for (;;) {
        const int rc = ::flock(fd, operation);
        if (rc == 0) [[likely]] {
          return 0;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    //
    // EINTR-safe syscall wrappers.
    //
    // Node.js uses libuv which installs signal handlers (SIGCHLD, SIGPIPE,
    // SIGWINCH, etc.), so any slow syscall we make can return -1/EINTR even
    // though the user didn't do anything. Retry all interruptible syscalls.
    //

    /** EINTR-safe fstat. */
    static FSH_FORCE_INLINE int fstat_eintr_(int fd, struct stat & st) noexcept {
      for (;;) {
        const int rc = ::fstat(fd, &st);
        if (rc == 0) [[likely]] {
          return 0;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** EINTR-safe stat. */
    static FSH_FORCE_INLINE int stat_eintr_(const char * path, struct stat & st) noexcept {
      for (;;) {
        const int rc = ::stat(path, &st);
        if (rc == 0) [[likely]] {
          return 0;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** EINTR-safe fstatat. */
    static FSH_FORCE_INLINE int fstatat_eintr_(int dir_fd, const char * path, struct stat & st, int flags) noexcept {
      for (;;) {
        const int rc = ::fstatat(dir_fd, path, &st, flags);
        if (rc == 0) [[likely]] {
          return 0;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** EINTR-safe open(path, flags). */
    static FSH_FORCE_INLINE int open_eintr_(const char * path, int flags) noexcept {
      for (;;) {
        const int rc = ::open(path, flags);
        if (rc >= 0) [[likely]] {
          return rc;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** EINTR-safe open(path, flags, mode). */
    static FSH_FORCE_INLINE int open_eintr_(const char * path, int flags, mode_t mode) noexcept {
      for (;;) {
        const int rc = ::open(path, flags, mode);
        if (rc >= 0) [[likely]] {
          return rc;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** EINTR-safe openat. */
    static FSH_FORCE_INLINE int openat_eintr_(int dir_fd, const char * rel_path, int flags) noexcept {
      for (;;) {
        const int rc = ::openat(dir_fd, rel_path, flags);
        if (rc >= 0) [[likely]] {
          return rc;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** EINTR-safe ftruncate. */
    static FSH_FORCE_INLINE int ftruncate_eintr_(int fd, off_t len) noexcept {
      for (;;) {
        const int rc = ::ftruncate(fd, len);
        if (rc == 0) [[likely]] {
          return 0;
        }
        if (errno == EINTR) [[unlikely]] {
          continue;
        }
        return -1;
      }
    }

    /** Sleep for the given number of milliseconds via nanosleep.
     *  EINTR-safe: nanosleep updates the remaining-time argument on EINTR,
     *  so we loop until the full duration has elapsed. Without this, a stray
     *  signal (libuv, SIGCHLD, etc.) would cut the backoff short and turn the
     *  poll loop into a busy spin. */
    static FSH_COLD void poll_sleep_(int millis) noexcept {
      struct timespec delay{};
      delay.tv_sec = millis / 1000;
      delay.tv_nsec = (millis % 1000) * 1000000L;
      while (::nanosleep(&delay, &delay) != 0) {
        if (errno != EINTR) {
          return;
        }
        // delay now holds the remaining time — loop and sleep the rest.
      }
    }

    /**
     * Polling lock acquisition with timeout and optional cancellation.
     * Non-blocking flock(LOCK_NB) with exponential backoff (1ms → 25ms cap).
     * @param fd        File descriptor to lock.
     * @param lock_type LOCK_EX or LOCK_SH (LOCK_NB is added internally).
     * @param timeoutMs Maximum wait in ms.
     * @param cancel    Optional cancellation token.
     * @return 0 on success, -1 on timeout/cancel/error.
     */
    static FSH_COLD int poll_lock_(int fd, int lock_type, int timeoutMs, LockCancel * cancel = nullptr) noexcept {
      if ((cancel != nullptr) && cancel->is_fired()) [[unlikely]] {
        return -1;
      }
      struct timespec start;
      clock_gettime(CLOCK_MONOTONIC, &start);
      int sleepMs = 1;
      // the OS or library flags are int macros
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      const int try_op = lock_type | LOCK_NB;
      for (;;) {
        if (::flock(fd, try_op) == 0) {
          return 0;
        }
        // EWOULDBLOCK is the contention case. EAGAIN == EWOULDBLOCK on Linux/macOS/FreeBSD,
        // but check both names defensively. Anything else is a real error.
        const int err = errno;
        if (err != EWOULDBLOCK && err != EAGAIN && err != EINTR) [[unlikely]] {
          return -1;
        }
        if ((cancel != nullptr) && cancel->is_fired()) [[unlikely]] {
          return -1;
        }
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        const int64_t elapsedMs = ((now.tv_sec - start.tv_sec) * 1000) + ((now.tv_nsec - start.tv_nsec) / 1000000);
        if (elapsedMs >= static_cast<int64_t>(timeoutMs)) [[unlikely]] {
          return -1;
        }
        // Clamp sleep to remaining timeout so we don't overshoot
        const int remainMs = static_cast<int>(static_cast<int64_t>(timeoutMs) - elapsedMs);
        int actualSleep = sleepMs < remainMs ? sleepMs : remainMs;
        actualSleep = std::max(actualSleep, 1);
        // The holder may be in this process, its write behind this wait in the pool's queue.
        ThreadPool::long_wait();
        poll_sleep_(actualSleep);
        // Advance the backoff interval (independent of clamping)
        if (sleepMs < 25) {
          sleepMs = sleepMs * 2;
          sleepMs = std::min(sleepMs, 25);
        }
      }
    }

    static int open_rw_fd_(const char * path, int extra, int mode) noexcept {
      return open_eintr_(path, O_RDWR | O_CREAT | O_CLOEXEC | extra, static_cast<mode_t>(mode));
    }

    static int mkdir_p(const char * path, size_t len, mode_t mode = 0777) noexcept {
      char buf[FSH_MAX_PATH];
      if (len >= sizeof(buf)) {
        return -1;
      }
      memcpy(buf, path, len);
      buf[len] = '\0';
      for (size_t i = 1; i < len; ++i) {
        if (buf[i] == '/') {
          buf[i] = '\0';
          if (::mkdir(buf, mode) != 0 && errno != EEXIST) {
            return -1;
          }
          buf[i] = '/';
        }
      }
      return (::mkdir(buf, mode) == 0 || errno == EEXIST) ? 0 : -1;
    }

    static int open_rw_mkdir_fd_(const char * path, int extra = 0, int mode = 0666) noexcept {
      int fileFd = open_rw_fd_(path, extra, mode);
      if (fileFd >= 0 || errno != ENOENT) [[likely]] {
        return fileFd;
      }
      const size_t len = strlen(path);
      size_t sep = len;
      while (sep > 0 && path[sep - 1] != '/')
        --sep;
      if (sep > 1 && mkdir_p(path, sep - 1) == 0) {
        fileFd = open_rw_fd_(path, extra, mode);
      }
      return fileFd;
    }

    static FSH_FORCE_INLINE bool stat_from_struct_(const struct stat & st, CacheEntry & entry) noexcept {
#  ifdef __APPLE__
      const uint64_t mtimeNs = (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL) +
        static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
      const uint64_t ctimeNs = (static_cast<uint64_t>(st.st_ctimespec.tv_sec) * 1000000000ULL) +
        static_cast<uint64_t>(st.st_ctimespec.tv_nsec);
#  else
      const uint64_t mtimeNs =
        (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtim.tv_nsec);
      const uint64_t ctimeNs =
        (static_cast<uint64_t>(st.st_ctim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_ctim.tv_nsec);
#  endif

      entry.writeStat(
        static_cast<uint64_t>(st.st_ino) & INO_VALUE_MASK, mtimeNs, ctimeNs, static_cast<uint64_t>(st.st_size)
      );
      return true;
    }
  };
  // NOLINTEND(readability-make-member-function-const)

  /** RAII directory fd for fstatat()/openat() — avoids repeated kernel path
   *  resolution of the root prefix. Skipped for small file counts where the
   *  open()+close() overhead dominates. Falls back gracefully (fd < 0). */
  struct DirFd : NonCopyable {
    int fd;

    /** Default-construct an invalid DirFd (fd = -1). Used when the actual open is deferred. */
    DirFd() noexcept : fd(-1) {}

    explicit DirFd(const char * root_path, size_t file_count) noexcept : fd(-1) {
      if (file_count < MIN_DIR_FD_FILES) {
        return;
      }
      // EINTR-safe open loop (libuv/Node may deliver signals mid-syscall).
      for (;;) {
        const int rc = ::open(root_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (rc >= 0) {
          this->fd = rc;
          return;
        }
        if (errno != EINTR) {
          return;
        }
      }
    }

    ~DirFd() noexcept {
      if (fd >= 0) {
        ::close(fd);
      }
    }

    /** Move constructor — transfers ownership of the fd. */
    DirFd(DirFd && other) noexcept : fd(other.fd) { other.fd = -1; }

    /** Move assignment — closes any owned fd, then transfers ownership. */
    DirFd & operator=(DirFd && other) noexcept {
      if (this != &other) {
        if (this->fd >= 0) {
          ::close(this->fd);
        }
        this->fd = other.fd;
        other.fd = -1;
      }
      return *this;
    }
  };

  /**
   * Per-thread path resolver for cache stat/hash workers.
   *
   * Concatenates a root prefix with relative packed paths into a fixed
   * path_buf: [rootPath/][relativePath\0]. On POSIX, optionally uses a
   * DirFd for fstatat()/openat() — avoids repeated kernel path resolution
   * of the root prefix when many files share the same directory.
   *
   * Lifecycle: init() once with root path, then resolve()+stat/hash per file.
   */
  struct PathResolver : NonCopyable {
    char path_buf[FSH_MAX_PATH];
    const DirFd * dir;
    size_t prefix_len;

    FSH_FORCE_INLINE void init(const DirFd & dir_fd, const char * root_path, size_t root_path_len) noexcept {
      this->dir = &dir_fd;
      size_t len = root_path_len;
      if (len > 0 && root_path[len - 1] == '/') [[likely]] {
        --len;
      }
      if (len >= FSH_MAX_PATH - 1) [[unlikely]] {
        len = FSH_MAX_PATH - 2;
      }
      memcpy(this->path_buf, root_path, len);
      this->path_buf[len] = '/';
      this->prefix_len = len + 1;
    }

    FSH_FORCE_INLINE void resolve(const uint8_t * packed_path, size_t path_len) noexcept {
      char * dst = this->path_buf + this->prefix_len;
      memcpy(dst, packed_path, path_len);
      dst[path_len] = '\0';
    }

    FSH_FORCE_INLINE bool stat_into(CacheEntry & entry) const noexcept {
      const char * path = this->dir->fd >= 0 ? this->path_buf + this->prefix_len : this->path_buf;
      return FfshFile::stat_into_at(this->dir->fd, path, entry);
    }

    FSH_FORCE_INLINE FfshFile open_file() const noexcept {
      if (this->dir->fd >= 0) {
        return {this->dir->fd, this->path_buf + this->prefix_len};
      }
      return FfshFile(this->path_buf);
    }

    FSH_FORCE_INLINE void hash_file(Hash128 & dest, unsigned char * rbuf, size_t rbs) const noexcept {
      FfshFile file = this->open_file();
      if (!file) [[unlikely]] {
        dest.set_zero();
        return;
      }
      hash_open_file(file, dest, rbuf, rbs);
    }

    /** hash_file when the size is already known (skips the EOF-confirming read). */
    FSH_FORCE_INLINE void hash_file(Hash128 & dest, unsigned char * rbuf, size_t rbs, uint64_t size) const noexcept {
      FfshFile file = this->open_file();
      if (!file) [[unlikely]] {
        dest.set_zero();
        return;
      }
      hash_open_file_sized(file, dest, rbuf, rbs, size);
    }

    /** Combined stat + hash: opens file once, fstats the fd, then reads and hashes.
     *  Saves one syscall vs separate stat_into() + hash_file(). */
    FSH_FORCE_INLINE bool stat_and_hash_file(
      CacheEntry & entry, Hash128 & dest, unsigned char * rbuf, size_t rbs
    ) const noexcept {
      FfshFile file = this->open_file();
      if (!file) [[unlikely]] {
        entry.clearStat();
        dest.set_zero();
        return false;
      }
      if (!FfshFile::fstat_into(file.fd, entry)) [[unlikely]] {
        dest.set_zero();
        return false;
      }
      // Exact readahead issued before the first read so prefetch overlaps hashing.
      // Gated on size so the small-file fast path pays no extra syscall.
      if (entry.size > rbs) {
        file.advise_read(0, static_cast<int64_t>(entry.size));
      }
      hash_open_file_sized(file, dest, rbuf, rbs, entry.size);
      return true;
    }
  };

}  // namespace fast_fs_hash

#endif  // !_WIN32

#endif
