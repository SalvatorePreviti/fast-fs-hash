/**
 * dir-stats-walk.h — the POSIX `dir_stats_run`: a walk its caller shares with threads of the pool.
 *
 * One folder is one piece of work: its listing, then its subfolders queued. On macOS the listing gives the sizes
 * (getattrlistbulk); elsewhere a regular file is stat'd for its size, and every entry for its disk space.
 */

#ifndef _FAST_FS_HASH_DIR_STATS_WALK_H
#define _FAST_FS_HASH_DIR_STATS_WALK_H

#include "count-files-core.h"  // IWYU pragma: export

#ifndef _WIN32

#  include <algorithm>
#  include <atomic>
#  include <cerrno>
#  include <condition_variable>
#  include <iterator>
#  include <memory>
#  include <mutex>
#  include <string>
#  include <utility>
#  include <vector>

#  include <dirent.h>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>

#  include "core/ThreadPool.h"
#  include "io/bulk-dir-scan.h"

namespace fast_fs_hash {

  /**
   * Folders to list, the last found first, so the open ones stay few. The caller lists until none is left, helpers
   * beside it from when several wait; a thread waits only on one that is listing, never on a helper not started.
   * Freed by the last of them.
   */
  class DirStatsWalk : NonCopyable {
   public:
    using FileId = std::pair<uint64_t, uint64_t>;  // device and inode

    /** `given`, sorted, each once: the roots whose own space the caller counts. */
    static void run(
      ThreadPool & pool,
      std::vector<CountQueued> roots,
      const std::vector<FileId> & given,
      const CountFilesOptions & opts,
      DirStatsResult & res
    ) noexcept {
      auto * walk = new DirStatsWalk(pool, std::move(roots), given, opts);
      walk->work_();
      {
        std::unique_lock lock(walk->mu_);
        while (walk->working_ != 0) {
          walk->changed_.wait(lock);
        }
        res.add(walk->res_);
      }
      walk->unref_();
    }

    static FileId idOf(const struct stat & st) noexcept {
      return {static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
    }

    /** An entry's hard links: 1 for a folder, whose count is of its subfolders. */
    static uint64_t linksOf(const struct stat & st) noexcept {
      return S_ISDIR(st.st_mode) ? 1 : static_cast<uint64_t>(st.st_nlink);
    }

    /** The bytes an entry takes: its blocks are of 512 bytes, whatever the volume's are. */
    static uint64_t spaceOf(const struct stat & st) noexcept { return static_cast<uint64_t>(st.st_blocks) * 512; }

   private:
    // Warm on an M4 Max, a tree of 207,000 entries in 20,000 folders: 692 ms on one thread, 440, 364 and 291 on two to
    // four, 264 on six, 360 on eight, which wait on each other in the kernel.
    static constexpr int MAX_HELPERS = 3;
    // A smaller walk ends before a thread woken for it starts, and waking one doubled its time.
    static constexpr size_t START_FOLDERS = 8;
    static constexpr uint64_t START_ENTRIES = 1000;

    struct Helper : AddonTask {
      DirStatsWalk * walk = nullptr;
      void run() noexcept override {
        this->walk->work_();
        this->walk->unref_();
      }
    };

    DirStatsWalk(
      ThreadPool & pool,
      std::vector<CountQueued> roots,
      const std::vector<FileId> & given,
      const CountFilesOptions & opts
    ) noexcept :
      pool_(pool),
      opts_(opts),
      given_(given),
      // Which entries `max` leaves out is the order's: one thread keeps it.
      maxHelpers_(
        opts.max != 0 ? 0 : std::min<int>(MAX_HELPERS, static_cast<int>(ThreadPool::hardware_concurrency()) - 1)
      ),
      stack_(std::move(roots)) {
      for (Helper & helper : this->helpers_) {
        helper.walk = this;
      }
    }

    void unref_() noexcept {
      if (this->refs_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        delete this;
      }
    }

    /** Lists folders until none is left nor being listed. `opts_` and `given_` are the caller's: read only with a
     * folder. */
    void work_() noexcept {
      DirStatsResult own;
      std::vector<CountQueued> found;
      std::unique_lock lock(this->mu_);
      ++this->working_;
      for (;;) {
        if (this->stack_.empty()) {
          if (this->listing_ == 0) {
            break;
          }
          ++this->waiting_;
          this->changed_.wait(lock);
          --this->waiting_;
          continue;
        }
        CountQueued folder = std::move(this->stack_.back());
        this->stack_.pop_back();
        ++this->listing_;
        lock.unlock();

        const bool more = this->list_(folder, own, found);

        lock.lock();
        --this->listing_;
        if (!more) [[unlikely]] {
          this->stack_.clear();
          found.clear();
        }
        std::ranges::move(found, std::back_inserter(this->stack_));
        // This thread takes one itself.
        for (int wake = std::min<int>(this->waiting_, static_cast<int>(found.size()) - 1); wake > 0; --wake) {
          this->changed_.notify_one();
        }
        found.clear();
        const size_t queued = this->stack_.size();
        if (
          this->started_ < this->maxHelpers_ && queued > static_cast<size_t>(this->started_) + 1 &&
          (queued >= START_FOLDERS || own.count >= START_ENTRIES)
        ) [[unlikely]] {
          this->startHelpers_(lock);
        }
      }
      this->res_.add(own);
      --this->working_;
      this->changed_.notify_all();
    }

    /** A helper for each folder waiting but the one this thread takes next; `lock` is released meanwhile. */
    void startHelpers_(std::unique_lock<std::mutex> & lock) noexcept {
      const int from = this->started_;
      this->started_ = static_cast<int>(std::min<size_t>(this->maxHelpers_, this->stack_.size() - 1));
      const int count = this->started_ - from;
      lock.unlock();
      if (!this->pool_.is_shutdown()) [[likely]] {
        AddonTask * tasks[MAX_HELPERS];
        for (int i = 0; i < count; ++i) {
          tasks[i] = &this->helpers_[from + i];
        }
        this->refs_.fetch_add(count, std::memory_order_relaxed);
        this->pool_.enqueue_beside(tasks, count);
      }
      lock.lock();
    }

    /** Lists `folder` into `res`, its subfolders to walk into `found`; false once `max` entries match. */
    bool list_(CountQueued & folder, DirStatsResult & res, std::vector<CountQueued> & found) const noexcept {
      bool measured = folder.measured;
      const bool isRoot = folder.parent == nullptr;
      std::shared_ptr<CountOpenDir> parent;
      if (measured && this->given_.size() > 1) [[unlikely]] {
        parent = folder.parent;
      }
      const int fd = count_open_queued_(folder);
      if (fd < 0) {
        res.unreadable += measured && this->firstUnread_(folder, isRoot, parent.get()) ? 1 : 0;
        return true;
      }
      parent.reset();
      uint64_t dev = 0;
      if (measured) {
        struct stat st;
        ::fstat(fd, &st);  // no error an open folder gives
        dev = static_cast<uint64_t>(st.st_dev);
        const FileId id = idOf(st);
        if (isRoot && this->givenAt_(id) == this->given_.size()) [[unlikely]] {
          ++res.unreadable;  // another folder or a link took its place since
          measured = false;
        } else {
          measured = this->claim_(id);
        }
      }
      DIR * dirStream = nullptr;
      bool more = true;
#  ifdef __APPLE__
      // Without sizes the names and types of readdir are enough, and cheaper.
      if (!(measured || this->opts_.bytes) || !this->listBulk_(fd, measured, dev, res, found, more))
#  endif
      {
        dirStream = ::fdopendir(fd);
        if (dirStream == nullptr) {
          ::close(fd);
          res.unreadable += measured ? 1 : 0;
          return true;
        }
        more = this->listEntries_(dirStream, measured, res, found);
      }
      const auto open = std::make_shared<CountOpenDir>(fd);  // closes it, with the last of `found` opened
      open->dir = dirStream;
      for (CountQueued & subfolder : found) {
        subfolder.parent = open;
      }
      return more;
    }

    /** Where `id` is in `given_`, its size when it is not there. */
    FSH_FORCE_INLINE size_t givenAt_(const FileId & id) const noexcept {
      const auto it = std::ranges::lower_bound(this->given_, id);
      return it != this->given_.end() && *it == id ? static_cast<size_t>(it - this->given_.begin())
                                                   : this->given_.size();
    }

    /** False for a folder given that another walk already measures: its own, or that of a root it lies in. */
    bool claim_(const FileId & id) const noexcept {
      const size_t at = this->givenAt_(id);
      return at == this->given_.size() || !this->walked_[at].exchange(true, std::memory_order_relaxed);
    }

    /** claim_ for a folder that did not open; `parent` holds its name, unless it is a root or no other one is given. */
    bool firstUnread_(const CountQueued & folder, bool isRoot, const CountOpenDir * parent) const noexcept {
      struct stat st;
      return (!isRoot && parent == nullptr) ||
        ::fstatat(isRoot ? AT_FDCWD : parent->fd, folder.name.c_str(), &st, AT_SYMLINK_NOFOLLOW) != 0 ||
        this->claim_(idOf(st));
    }

    /** Adds the space an entry takes, unless it is a root, which the caller counts. */
    FSH_FORCE_INLINE void addDisk_(
      DirStatsResult & res, uint64_t dev, uint64_t ino, uint64_t links, uint64_t space
    ) const noexcept {
      if (this->givenAt_(FileId(dev, ino)) == this->given_.size()) [[likely]] {
        res.addDisk(dev, ino, links, space);
      }
    }

    /** Whether an entry but "." and ".." is one to look at; a folder to walk goes into `found`. */
    FSH_FORCE_INLINE bool matches_(
      const char * name, size_t len, int kind, bool measured, std::vector<CountQueued> & found
    ) const noexcept {
      const CountFilesOptions & opts = this->opts_;
      if (kind == 1 && opts.recursive && !(this->hasExclude_ && count_name_excluded_(name, opts))) {
        found.push_back(CountQueued{.parent = nullptr, .name = std::string(name, len), .measured = measured});
      }
      return (!opts.onlyFiles || kind == 2) && (!this->hasFilter_ || count_name_matches_(name, len, opts));
    }

#  ifdef __APPLE__
    /** One shared syscall for many entries. False, with nothing added, where the volume has none. */
    bool listBulk_(
      int fd, bool measured, uint64_t dev, DirStatsResult & res, std::vector<CountQueued> & found, bool & more
    ) const noexcept {
      const uint64_t budget = this->opts_.max == 0 ? 0 : this->opts_.max - res.count;  // above 0 while the walk runs
      DirStatsResult own;
      const auto onEntry = [&](const BulkDirEntry & entry) -> bool {
        if (this->opts_.skipHidden && entry.name[0] == '.') {
          return true;
        }
        if (!this->matches_(entry.name, entry.nameLen, entry.kind, measured, found)) {
          return true;
        }
        if (entry.kind == 2) {
          ++own.files;
          own.bytes += entry.size;
        } else if (entry.kind == 1) {
          ++own.dirs;
        } else {
          ++own.others;
        }
        if (measured) {
          this->addDisk_(own, dev, entry.ino, entry.links, entry.diskBytes);
        }
        ++own.count;
        return budget == 0 || own.count < budget;
      };
      if (!(measured ? fsh_bulk_scan_fd<true>(fd, onEntry) : fsh_bulk_scan_fd(fd, onEntry))) {
        found.clear();
        ::lseek(fd, 0, SEEK_SET);  // the failed read moved the offset
        return false;
      }
      res.add(own);
      more = budget == 0 || own.count < budget;
      return true;
    }
#  endif

    /** By readdir, with an lstat where a size is asked; false once `max` entries match. */
    bool listEntries_(
      DIR * dirStream, bool measured, DirStatsResult & res, std::vector<CountQueued> & found
    ) const noexcept {
      const CountFilesOptions & opts = this->opts_;
      const int fd = ::dirfd(dirStream);
      for (;;) {
        if (measured) {
          errno = 0;  // how readdir tells an error from the end
        }
        const struct dirent * entry = ::readdir(dirStream);
        if (entry == nullptr) {
          res.unreadable += measured && errno != 0 ? 1 : 0;
          return true;
        }
        const char * name = entry->d_name;
        if (name[0] == '.') {
          if (name[1] == '\0' || (name[1] == '.' && name[2] == '\0')) {
            continue;  // "." / ".."
          }
          if (opts.skipHidden) {
            continue;
          }
        }

        int kind = 0;
#  ifdef DT_DIR
        switch (entry->d_type) {
          case DT_DIR: kind = 1; break;
          case DT_REG: kind = 2; break;
          case DT_UNKNOWN: kind = 0; break;
          default: kind = 3; break;
        }
#  endif
        struct stat st;
        bool haveStat = false;
        if (kind == 0) {
          if (::fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            res.unreadable += measured ? 1 : 0;
            continue;
          }
          haveStat = true;
          kind = S_ISDIR(st.st_mode) ? 1 : (S_ISREG(st.st_mode) ? 2 : 3);
        }

        const size_t queued = found.size();
        if (!this->matches_(name, count_dirent_namlen_(entry), kind, measured, found)) {
          continue;
        }
        if (!haveStat && (measured || (kind == 2 && opts.bytes))) {
          haveStat = ::fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) == 0;
          if (!haveStat) {
            res.unreadable += measured ? 1 : 0;
            if (kind == 2 && opts.bytes) {
              continue;  // vanished mid-scan → skip (tolerant)
            }
            if (found.size() != queued) {
              found.back().measured = false;  // counted unreadable here, not again when it does not open
            }
          }
        }
        if (measured && haveStat) {
          this->addDisk_(
            res, static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino), linksOf(st), spaceOf(st)
          );
        }
        if (kind == 2) {
          ++res.files;
          res.bytes += opts.bytes ? static_cast<uint64_t>(st.st_size) : 0;
        } else if (kind == 1) {
          ++res.dirs;
        } else {
          ++res.others;
        }
        ++res.count;
        if (opts.max != 0 && res.count >= opts.max) {
          return false;
        }
      }
    }

    ThreadPool & pool_;
    const CountFilesOptions & opts_;
    const std::vector<FileId> & given_;
    mutable std::vector<std::atomic<bool>> walked_ = std::vector<std::atomic<bool>>(given_.size());  // beside `given_`
    const bool hasFilter_ = count_has_filter_(opts_);
    const bool hasExclude_ = !opts_.excludeGlobs->empty();
    const int maxHelpers_;
    std::atomic<int> refs_{1};
    Helper helpers_[MAX_HELPERS];

    std::mutex mu_;
    std::condition_variable changed_;  // folders queued, or the walk's end
    // Under mu_.
    std::vector<CountQueued> stack_;
    int listing_ = 0;  // folders being listed
    int waiting_ = 0;  // threads waiting for one
    int working_ = 0;  // threads in work_
    int started_ = 0;  // helpers given to the pool
    DirStatsResult res_;
  };

  /** Like count_files_run but also breaks the count into files/dirs/others and sums regular-file sizes; with
   *  `diskBytes`, what the matched entries and each root take on disk too. */
  inline void dir_stats_run(
    ThreadPool & pool, const std::vector<std::string> & roots, const CountFilesOptions & opts, DirStatsResult & res
  ) noexcept {
    std::vector<CountQueued> stack = count_queue_roots_(roots);
    std::vector<DirStatsWalk::FileId> given;
    res.measured = opts.diskBytes;
    if (opts.diskBytes) {
      struct Root {
        DirStatsWalk::FileId id;
        uint64_t links;
        uint64_t space;
      };
      std::vector<Root> found;
      found.reserve(stack.size());
      for (CountQueued & root : stack) {
        struct stat st;
        if (::lstat(root.name.c_str(), &st) != 0) {
          ++res.unreadable;
          continue;
        }
        root.measured = S_ISDIR(st.st_mode);  // a link's target counts in the other figures only
        found.push_back(
          {.id = DirStatsWalk::idOf(st), .links = DirStatsWalk::linksOf(st), .space = DirStatsWalk::spaceOf(st)}
        );
      }
      std::ranges::sort(found, {}, &Root::id);
      const auto repeated = std::ranges::unique(found, {}, &Root::id);
      found.erase(repeated.begin(), repeated.end());
      given.reserve(found.size());
      for (const Root & root : found) {
        given.push_back(root.id);
        res.addDisk(root.id.first, root.id.second, root.links, root.space);
      }
    }
    DirStatsWalk::run(pool, std::move(stack), given, opts, res);

    const auto id = [](const DirStatsLinked & file) noexcept {
      return std::pair(file.dev, file.ino);
    };
    std::ranges::sort(res.linked, {}, id);
    const auto repeated = std::ranges::unique(res.linked, {}, id);
    res.linked.erase(repeated.begin(), repeated.end());
    for (const DirStatsLinked & file : res.linked) {
      res.diskBytes += file.diskBytes;
    }
  }

}  // namespace fast_fs_hash

#endif  // !_WIN32

#endif
