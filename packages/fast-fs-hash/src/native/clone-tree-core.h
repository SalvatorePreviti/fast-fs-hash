/**
 * clone-tree-core.h — a file, link or folder copied whole to a path that does not exist.
 *
 * The copy is made under a temporary name beside `to` and renamed there without replacing: a reader sees nothing or
 * all of it, a failure leaves nothing, and a `to` made meanwhile is refused. Two ways to make it:
 * - clone_whole_ (macOS): one clonefile(2) on the folder, 10 times faster than one per file on any number of threads,
 *   as APFS takes those one at a time; what it gets wrong is put right after.
 * - CloneWalk (every platform): folder by folder, the pool's threads helping.
 */

#ifndef _FAST_FS_HASH_CLONE_TREE_CORE_H
#define _FAST_FS_HASH_CLONE_TREE_CORE_H

#include "includes.h"
#include "core/ThreadPool.h"
#include "count-files-core.h"
#include "io/write-file-atomic.h"
#include "prune-files-core.h"

#include <atomic>
#include <condition_variable>
#include <map>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include <uv.h>

#ifdef _WIN32
#  include <winioctl.h>
#else
#  include <dirent.h>
#endif
#ifdef __APPLE__
#  include <copyfile.h>
#  include <sys/acl.h>
#  include <sys/attr.h>
#  include <sys/clonefile.h>
#  include <sys/vnode.h>
#endif
#ifdef __linux__
#  include <sys/ioctl.h>
#  include <sys/syscall.h>
#  include <sys/xattr.h>
#  ifndef FICLONE  // in <linux/fs.h>, whose macros clash with the C library's mount header
#    define FICLONE _IOW(0x94, 9, int)
#  endif
#endif

namespace fast_fs_hash {

  /** Whether a copied file shares its blocks with the source until one of the two is written. */
  enum class CloneSharing : int8_t {
    WHERE_POSSIBLE,
    REQUIRED,
    NEVER,
  };

  struct CloneTreeOptions {
    std::string from;  // absolute, as `to`
    std::string to;
    std::vector<std::string> exclude;  // basename globs, left out with what they hold at every depth
    CloneSharing sharing;
  };

  struct CloneTreeResult {
    std::vector<std::string> skipped;  // the sockets, pipes and devices left out
    int error = 0;  // libuv's code for the first failure; 0: copied
    std::string path;  // what failed
  };

  struct CloneFolder;
  class CloneWalk;

  /** Copies the folder's own entries, offers the crew the folders among them, and settles those all done. */
  inline void clone_folder_(CloneWalk & walk, CloneFolder * folder) noexcept;

  /**
   * The threads of one walk: its caller, who works through the queue to the end, and pool threads that join while there
   * are folders to spare. The caller waits only for helpers at work, never for one the pool has not started: that one
   * finds the queue empty, and the last to leave frees the crew.
   */
  class CloneCrew {
   public:
    static constexpr int MAX_HELPERS = 7;  // of the pool's 32 threads: its other calls keep theirs

    CloneCrew(ThreadPool & pool, CloneWalk & walk) noexcept : pool_(pool), walk_(walk) {
      const int others = static_cast<int>(ThreadPool::hardware_concurrency()) - 1;
      this->helpers_ = others < MAX_HELPERS ? others : MAX_HELPERS;
      for (Helper & helper : this->tasks_) {
        helper.crew = this;
      }
    }

    /** Queue a folder: the newest is taken first, so the folders held open stay near the tree's depth per thread. */
    void push(CloneFolder * folder) noexcept {
      AddonTask * started = nullptr;
      {
        const std::scoped_lock lock(this->mu_);
        this->queue_.push_back(folder);
        if (
          this->running_ < this->helpers_ && static_cast<size_t>(this->running_) + 1 < this->queue_.size() &&
          !this->pool_.is_shutdown()
        ) {
          for (Helper & helper : this->tasks_) {
            if (!helper.busy) {
              helper.busy = true;
              started = &helper;
              break;
            }
          }
          ++this->running_;
          this->refs_.fetch_add(1, std::memory_order_relaxed);
        }
        this->idle_.notify_one();
      }
      if (started != nullptr) {
        this->pool_.enqueue_beside(&started, 1);
      }
    }

    /** Copy `root` and all below it, then leave: the crew is not to be used after. */
    void run(CloneFolder * root) noexcept {
      {
        std::unique_lock lock(this->mu_);
        this->queue_.push_back(root);
        for (;;) {
          if (!this->queue_.empty()) [[likely]] {
            this->take_(lock);
          } else if (this->active_ > 0) {
            this->idle_.wait(lock);  // a helper at work may still queue folders
          } else {
            break;
          }
        }
      }
      this->unref_();
    }

   private:
    struct Helper : AddonTask {
      CloneCrew * crew = nullptr;
      bool busy = false;  // queued or running, under mu_
      void run() noexcept override { this->crew->help_(*this); }
    };

    void help_(Helper & self) noexcept {
      {
        std::unique_lock lock(this->mu_);
        while (!this->queue_.empty()) {
          this->take_(lock);
        }
        self.busy = false;
        --this->running_;
      }
      this->unref_();
    }

    /** Copies the newest folder queued, `lock` released meanwhile. */
    void take_(std::unique_lock<std::mutex> & lock) noexcept {
      CloneFolder * const folder = this->queue_.back();
      this->queue_.pop_back();
      ++this->active_;
      lock.unlock();
      clone_folder_(this->walk_, folder);
      lock.lock();
      if (--this->active_ == 0 && this->queue_.empty()) {
        this->idle_.notify_one();
      }
    }

    void unref_() noexcept {
      if (this->refs_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        delete this;
      }
    }

    ThreadPool & pool_;
    CloneWalk & walk_;  // the caller's: read only with a folder in hand, which the caller waits for
    int helpers_;
    std::mutex mu_;
    std::condition_variable idle_;
    std::vector<CloneFolder *> queue_;
    int active_ = 0;  // folders in hand
    int running_ = 0;  // helpers queued or running
    Helper tasks_[MAX_HELPERS];
    std::atomic<int> refs_{1};
  };

  /** What the walks of both platforms share: the request, the crew and the one outcome, the first failure's. */
  struct CloneState {
    const CloneTreeOptions & options;
    CloneTreeResult & result;
    CloneCrew * crew;
    std::mutex mu;  // guards `result`
    std::atomic<bool> failed{false};

    /** Records the system error `error` on `path` unless another came first; false, for the caller to return. */
    bool fail(int error, std::string path) noexcept {
      const std::scoped_lock lock(this->mu);
      if (this->result.error == 0) {
        this->result.error = uv_translate_sys_error(error);
        this->result.path = std::move(path);
      }
      this->failed.store(true, std::memory_order_relaxed);
      return false;
    }

    void skip(std::string path) noexcept {
      const std::scoped_lock lock(this->mu);
      this->result.skipped.push_back(std::move(path));
    }

    bool excluded(const char * name) const noexcept {
      return std::ranges::any_of(this->options.exclude, [name](const std::string & glob) {
        return ::wildmatch(glob.c_str(), name, COUNT_GLOB_FLAGS) == WM_MATCH;
      });
    }
  };

  inline bool clone_contains_(const std::vector<PruneFolderId> & folders, const PruneFolderId & folder) noexcept {
    return std::ranges::find(folders, folder) != folders.end();
  }

#ifndef _WIN32

  /** A descriptor closed with its scope. */
  struct CloneFd : NonCopyable {
    const int fd;
    explicit CloneFd(int opened) noexcept : fd(opened) {}
    ~CloneFd() {
      if (this->fd >= 0) {
        ::close(this->fd);
      }
    }
  };

  struct CloneTimes {
    struct timespec times[2];  // as utimensat takes them: accessed, modified
    explicit CloneTimes(const struct stat & st) noexcept :
#  ifdef __APPLE__
      times{st.st_atimespec, st.st_mtimespec} {
    }
#  else
      times{st.st_atim, st.st_mtim} {
    }
#  endif
  };

  /** Whether the entry is still what `was` read: the same one, neither written, renamed nor given other names. */
  inline bool clone_unchanged_(const struct stat & was, const struct stat & now) noexcept {
#  ifdef __APPLE__
    const struct timespec & wasChanged = was.st_ctimespec;
    const struct timespec & nowChanged = now.st_ctimespec;
#  else
    const struct timespec & wasChanged = was.st_ctim;
    const struct timespec & nowChanged = now.st_ctim;
#  endif
    const struct timespec wasModified = CloneTimes(was).times[1];
    const struct timespec nowModified = CloneTimes(now).times[1];
    return was.st_ino == now.st_ino && was.st_size == now.st_size && wasModified.tv_sec == nowModified.tv_sec &&
      wasModified.tv_nsec == nowModified.tv_nsec && wasChanged.tv_sec == nowChanged.tv_sec &&
      wasChanged.tv_nsec == nowChanged.tv_nsec;
  }

  /** A folder of the walk, its two descriptors open until all below it is done. */
  struct CloneFolder : NonCopyable {
    CloneFolder * const parent;  // null: the root
    const std::string name;  // in its parent
    int src = -1;
    int dst = -1;
    struct stat st{};
    std::atomic<int> unsettled{1};  // itself and the folders in it

    CloneFolder(CloneFolder * in, std::string called) noexcept : parent(in), name(std::move(called)) {}
    ~CloneFolder() {
      if (this->src >= 0) {
        ::close(this->src);
      }
      if (this->dst >= 0) {
        ::close(this->dst);
      }
    }

    /** The path of `entry` of this folder, below the root. */
    std::string below(const std::string & entry) const {
      std::string path = entry;
      for (const CloneFolder * folder = this; folder->parent != nullptr; folder = folder->parent) {
        path.insert(0, folder->name + "/");
      }
      return path;
    }
  };

  class CloneWalk : public CloneState {
   public:
    CloneWalk(const CloneTreeOptions & request, CloneTreeResult & outcome, int toDir, const char * toName) noexcept :
      CloneState{.options = request, .result = outcome, .crew = nullptr}, toDir_(toDir), toName_(toName) {}

    /** Copies `from`, which `st` read, to the new name. */
    void run(const struct stat & st, ThreadPool & pool) noexcept {
      if (!S_ISDIR(st.st_mode)) {
        this->leaf_(nullptr, AT_FDCWD, this->options.from.c_str(), st, this->toDir_, this->toName_);
        return;
      }
      this->crew = new CloneCrew(pool, *this);
      this->crew->run(new CloneFolder(nullptr, std::string()));
    }

    void folder(CloneFolder * folder) noexcept {
      if (!this->failed.load(std::memory_order_relaxed)) [[likely]] {
        this->copy_folder_(*folder);
      }
      // The last of a folder and the folders in it settles it: its times hold once nothing more is made in it, and a
      // mode without write access keeps nothing out of it.
      while (folder != nullptr && folder->unsettled.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        if (!this->failed.load(std::memory_order_relaxed) && !settle_(folder->src, folder->dst, folder->st, 07777)) {
          this->fail(errno, this->path_(*folder));
        }
        CloneFolder * const parent = folder->parent;
        delete folder;
        folder = parent;
      }
    }

   private:
    // No link followed: each folder is opened by its name in its parent's descriptor.
    static constexpr int FOLDER_FLAGS_ = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

    std::string path_(const CloneFolder & folder) const {
      return folder.parent == nullptr ? this->options.from
                                      : this->options.from + "/" + folder.parent->below(folder.name);
    }

    /** The path of the entry `name` of `folder`, null for `from` itself. */
    std::string path_(const CloneFolder * folder, const char * name) const {
      return folder == nullptr ? this->options.from : this->options.from + "/" + folder->below(name);
    }

    bool copy_folder_(CloneFolder & folder) noexcept {
      CloneFolder * const parent = folder.parent;
      const int srcIn = parent == nullptr ? AT_FDCWD : parent->src;
      const int dstIn = parent == nullptr ? this->toDir_ : parent->dst;
      const char * const srcName = parent == nullptr ? this->options.from.c_str() : folder.name.c_str();
      const char * const dstName = parent == nullptr ? this->toName_ : folder.name.c_str();
      folder.src = ::openat(srcIn, srcName, FOLDER_FLAGS_);
      if (folder.src < 0 || ::fstat(folder.src, &folder.st) != 0 || ::mkdirat(dstIn, dstName, 0700) != 0) [[unlikely]] {
        return this->fail(errno, this->path_(folder));
      }
      folder.dst = ::openat(dstIn, dstName, FOLDER_FLAGS_);
      const int listed = ::fcntl(folder.src, F_DUPFD_CLOEXEC, 0);
      if (parent == nullptr) {
        this->root_ = folder.dst;
      }
      DIR * const dir = folder.dst < 0 || listed < 0 ? nullptr : ::fdopendir(listed);
      if (dir == nullptr) [[unlikely]] {
        const int error = errno;
        const CloneFd closing(listed);
        return this->fail(error, this->path_(folder));
      }
      bool ok = true;
      while (ok && !this->failed.load(std::memory_order_relaxed)) {
        errno = 0;
        const struct dirent * const entry = ::readdir(dir);
        if (entry == nullptr) {
          ok = errno == 0 || this->fail(errno, this->path_(folder));
          break;
        }
        const char * const name = entry->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
          continue;
        }
        ok = this->excluded(name) || this->entry_(folder, name);
      }
      ::closedir(dir);
      // An entry added, removed or replaced since the listing began may be missing from the copy, or be another one.
      struct stat now;
      return ok &&
        ((::fstat(folder.src, &now) == 0 && clone_unchanged_(folder.st, now)) ||
         this->fail(EBUSY, this->path_(folder)));
    }

    bool entry_(CloneFolder & folder, const char * name) noexcept {
      struct stat st;
      if (::fstatat(folder.src, name, &st, AT_SYMLINK_NOFOLLOW) != 0) [[unlikely]] {
        return this->fail(errno, this->path_(&folder, name));
      }
      if (S_ISDIR(st.st_mode)) {
        folder.unsettled.fetch_add(1, std::memory_order_relaxed);
        this->crew->push(new CloneFolder(&folder, name));
        return true;
      }
      if (S_ISREG(st.st_mode) || S_ISLNK(st.st_mode)) [[likely]] {
        return this->leaf_(&folder, folder.src, name, st, folder.dst, name);
      }
      this->skip(this->path_(&folder, name));
      return true;
    }

    /** Copies the file or link `srcName`, which `st` read, of `folder` (null: `from` itself). */
    bool leaf_(
      const CloneFolder * folder,
      int srcDir,
      const char * srcName,
      const struct stat & st,
      int dstDir,
      const char * dstName
    ) noexcept {
      // Held from the first name of a file until its copy exists, so that a second name finds it to link to.
      std::unique_lock linking(this->linkedMu_, std::defer_lock);
      if (st.st_nlink > 1 && folder != nullptr) {
        linking.lock();
        const auto [first, added] = this->linked_.try_emplace({st.st_dev, st.st_ino}, folder->below(srcName));
        if (!added && ::linkat(this->root_, first->second.c_str(), dstDir, dstName, 0) == 0) {
          return true;
        }
        // A name that cannot be linked (a file system without hard links, a path too long for a call) is a file of its
        // own.
      }
#  ifdef __APPLE__
      int error = ENOTSUP;
      // A symlink has no blocks to share. A locked file's clone would be locked too, and no user could remove the copy
      // of one the system marks SF_NOUNLINK.
      if ((this->options.sharing != CloneSharing::NEVER || S_ISLNK(st.st_mode)) && (st.st_flags & LOCKS) == 0) {
        if (::clonefileat(srcDir, srcName, dstDir, dstName, CLONE_NOFOLLOW | CLONE_ACL | CLONE_NOOWNERCOPY) == 0)
          [[likely]] {
          return true;
        }
        error = errno;
      }
      if (this->options.sharing == CloneSharing::REQUIRED && S_ISREG(st.st_mode)) {
        return this->fail(error, this->path_(folder, srcName));
      }
#  endif
      const bool ok = S_ISLNK(st.st_mode) ? copy_link_(srcDir, srcName, st, dstDir, dstName)
                                          : this->copy_file_(srcDir, srcName, dstDir, dstName, linking);
      return ok || this->fail(errno, this->path_(folder, srcName));
    }

    static bool copy_link_(
      int srcDir, const char * srcName, const struct stat & st, int dstDir, const char * dstName
    ) noexcept {
      char text[PATH_MAX];
      const ssize_t len = ::readlinkat(srcDir, srcName, text, sizeof(text));
      if (len < 0) [[unlikely]] {
        return false;
      }
      if (static_cast<size_t>(len) >= sizeof(text)) [[unlikely]] {
        errno = ENAMETOOLONG;
        return false;
      }
      text[len] = '\0';
      if (::symlinkat(text, dstDir, dstName) != 0) [[unlikely]] {
        return false;
      }
#  ifdef __APPLE__
      const CloneFd src(::openat(srcDir, srcName, O_RDONLY | O_SYMLINK | O_CLOEXEC));
      const CloneFd dst(::openat(dstDir, dstName, O_RDONLY | O_SYMLINK | O_CLOEXEC));
      if (src.fd < 0 || dst.fd < 0 || ::fcopyfile(src.fd, dst.fd, nullptr, COPYFILE_XATTR | COPYFILE_ACL) != 0)
        [[unlikely]] {
        return false;
      }
#  endif
      return ::utimensat(dstDir, dstName, CloneTimes(st).times, AT_SYMLINK_NOFOLLOW) == 0;
    }

    /** Copies a file's bytes, then what settle_ does; false with errno. `linking` is released once the copy exists. */
    bool copy_file_(
      int srcDir, const char * srcName, int dstDir, const char * dstName, std::unique_lock<std::mutex> & linking
    ) noexcept {
      // O_NONBLOCK: a pipe put there meanwhile opens at once, to be refused.
      const CloneFd src(::openat(srcDir, srcName, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
      struct stat st;
      if (src.fd < 0 || ::fstat(src.fd, &st) != 0) [[unlikely]] {
        return false;
      }
      if (!S_ISREG(st.st_mode)) [[unlikely]] {
        errno = EBUSY;
        return false;
      }
      const CloneFd dst(::openat(dstDir, dstName, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
      if (linking.owns_lock()) {
        linking.unlock();
      }
      // Set-user-id and set-group-id do not go with a file: the copy belongs to whoever makes it.
      if (dst.fd < 0 || !copy_bytes_(src.fd, dst.fd, this->options.sharing) || !settle_(src.fd, dst.fd, st, 0777))
        [[unlikely]] {
        return false;
      }
      struct stat now;
      if (::fstat(src.fd, &now) != 0 || !clone_unchanged_(st, now)) [[unlikely]] {
        errno = EBUSY;
        return false;
      }
      return true;
    }

    static bool copy_bytes_(int src, int dst, CloneSharing sharing) noexcept {
#  ifdef __APPLE__
      (void)sharing;  // leaf_ tried to clone
      return ::fcopyfile(src, dst, nullptr, COPYFILE_DATA) == 0;
#  else
#    ifdef __linux__
      if (sharing != CloneSharing::NEVER && ::ioctl(dst, FICLONE, src) == 0) {
        return true;
      }
      if (sharing == CloneSharing::REQUIRED) {
        if (errno == ENOTTY || errno == EINVAL) {
          errno = ENOTSUP;  // how a file system without clones answers
        }
        return false;
      }
#    else
      if (sharing == CloneSharing::REQUIRED) {
        errno = ENOTSUP;
        return false;
      }
#    endif
#    ifdef SYS_copy_file_range
      // The kernel may share the blocks here too. Whatever stops it (an old kernel, two file systems, a file whose size
      // reads 0) leaves the rest to the loop below, which meets a real error again.
      while (sharing != CloneSharing::NEVER &&
             ::syscall(SYS_copy_file_range, src, nullptr, dst, nullptr, static_cast<size_t>(1) << 30, 0U) > 0) {
      }
#    endif
      alignas(8) char buf[64 * 1024];
      for (;;) {
        const ssize_t got = ::read(src, buf, sizeof(buf));
        if (got == 0) {
          return true;
        }
        if (got < 0 && errno != EINTR) [[unlikely]] {
          return false;
        }
        for (ssize_t put = 0; put < got;) {
          const ssize_t n = ::write(dst, buf + put, static_cast<size_t>(got - put));
          if (n < 0 && errno != EINTR) [[unlikely]] {
            return false;
          }
          put += n > 0 ? n : 0;
        }
      }
#  endif
    }

    /** Extended attributes, the mode's `modeBits`, the times, then macOS's ACL, which may refuse the rest, of a file or
     *  folder whose content is done. */
    static bool settle_(int src, int dst, const struct stat & st, mode_t modeBits) noexcept {
      if (!copy_attributes_(src, dst)) [[unlikely]] {
        return false;
      }
      const mode_t mode = st.st_mode & modeBits;
      // EPERM: a set-group-id for a group the caller is not in, or a file system without modes.
      if (::fchmod(dst, mode) != 0 && (errno != EPERM || (::fchmod(dst, mode & 0777) != 0 && errno != EPERM)))
        [[unlikely]] {
        return false;
      }
#  ifdef __APPLE__
      return ::futimens(dst, CloneTimes(st).times) == 0 && ::fcopyfile(src, dst, nullptr, COPYFILE_ACL) == 0;
#  else
      return ::futimens(dst, CloneTimes(st).times) == 0;
#  endif
    }

    static bool copy_attributes_(int src, int dst) noexcept {
#  ifdef __APPLE__
      return ::fcopyfile(src, dst, nullptr, COPYFILE_XATTR) == 0;
#  elif defined(__linux__)
      const ssize_t size = ::flistxattr(src, nullptr, 0);
      if (size <= 0) [[likely]] {
        return size == 0 || errno == ENOTSUP;
      }
      std::string names(static_cast<size_t>(size), '\0');
      const ssize_t listed = ::flistxattr(src, names.data(), names.size());
      if (listed < 0) [[unlikely]] {
        return false;
      }
      std::string value;
      for (const char *name = names.c_str(), *end = name + listed; name < end; name += ::strlen(name) + 1) {
        // The user's, and the ACL, whose mask the mode's group bits are. The rest is the system's to give.
        if (::strncmp(name, "user.", 5) != 0 && ::strncmp(name, "system.posix_acl_", 17) != 0) {
          continue;
        }
        const ssize_t len = ::fgetxattr(src, name, nullptr, 0);
        value.resize(len > 0 ? static_cast<size_t>(len) : 0);
        const ssize_t got = len < 0 ? len : ::fgetxattr(src, name, value.data(), value.size());
        if (got < 0 || (::fsetxattr(dst, name, value.data(), static_cast<size_t>(got), 0) != 0 && errno != ENOTSUP))
          [[unlikely]] {
          return false;
        }
      }
      return true;
#  else
      (void)src;
      (void)dst;
      return true;
#  endif
    }

#  ifdef __APPLE__
   public:
    /** The flags that keep an entry from being changed, renamed or removed. */
    static constexpr uint32_t LOCKS = UF_IMMUTABLE | UF_APPEND | SF_IMMUTABLE | SF_APPEND | SF_NOUNLINK;

   private:
#  endif
    const int toDir_;
    const char * const toName_;
    std::mutex linkedMu_;
    std::map<std::pair<dev_t, ino_t>, std::string> linked_;  // files of several names: the first one copied
    int root_ = -1;  // the copy's folder, which linked_'s paths are below
  };

  inline void clone_folder_(CloneWalk & walk, CloneFolder * folder) noexcept { walk.folder(folder); }

#  ifdef __APPLE__

  /** A tree copied by one clonefile(2): listed first, cloned, then put right. */
  class CloneWhole {
   public:
    /** Makes `to` in `toDir` the copy of the folder `from`; false for a tree the walk must copy, or explain, with
     *  `to` perhaps made in part. */
    static bool run(const char * from, int toDir, const char * to) noexcept {
      const CloneFd src(::open(from, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
      CloneWhole whole;
      if (src.fd < 0 || !whole.list_(src.fd)) {
        return false;
      }
      if (::fclonefileat(src.fd, toDir, to, CLONE_ACL | CLONE_NOOWNERCOPY) != 0) {
        return false;
      }
      // The call clones entry after entry, no snapshot: a folder as it was before the listing had no entry come, go or
      // be replaced, so the listing holds for the clone.
      for (const Folder & folder : whole.folders_) {
        struct stat now;
        if (::fstatat(src.fd, dot_(folder.path), &now, AT_SYMLINK_NOFOLLOW) != 0 || !clone_unchanged_(folder.st, now))
          [[unlikely]] {
          return false;
        }
      }
      const CloneFd dst(::openat(toDir, to, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
      return dst.fd >= 0 && whole.repair_(dst.fd);
    }

   private:
    struct Folder {
      std::string path;  // below the root, "" for itself
      struct stat st;
    };
    struct Link {
      std::string path;
      std::string first;  // the name of the same file it is linked to
    };

    static const char * dot_(const std::string & path) noexcept { return path.empty() ? "." : path.c_str(); }

    /** Opens the folder at `path`, through no link; one too deep for a path fails, which leaves the tree to the walk.
     */
    static int open_(int root, const std::string & path) noexcept {
      return ::openat(root, dot_(path), O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC);
    }

    /** Lists the tree below `root`; false when the call cannot copy it as the walk would. */
    bool list_(int root) {
      this->folders_.push_back(Folder{});
      for (size_t i = 0; i < this->folders_.size(); ++i) {
        const std::string path = this->folders_[i].path;
        const CloneFd dir(open_(root, path));
        if (
          dir.fd < 0 || ::fstat(dir.fd, &this->folders_[i].st) != 0 ||
          (this->folders_[i].st.st_flags & CloneWalk::LOCKS) != 0 || !this->list_folder_(dir.fd, path)
        ) {
          return false;
        }
      }
      return true;
    }

    bool list_folder_(int dir, const std::string & path) {
      struct attrlist attrs = {};
      attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
      attrs.commonattr = ATTR_CMN_RETURNED_ATTRS | COMMON_ | ATTR_CMN_EXTENDED_SECURITY;
      attrs.dirattr = ATTR_DIR_MOUNTSTATUS;
      attrs.fileattr = ATTR_FILE_LINKCOUNT;
      char buf[32 * 1024];
      for (;;) {
        const int count = ::getattrlistbulk(dir, &attrs, buf, sizeof(buf), 0);
        if (count <= 0) {
          return count == 0;
        }
        const char * record = buf;
        for (int i = 0; i < count; ++i) {
          uint32_t size;
          memcpy(&size, record, sizeof(size));
          if (!this->list_entry_(record + sizeof(size), path)) {
            return false;
          }
          record += size;
        }
      }
    }

    /** Notes an entry from its attributes, packed in the order of their bits; false for one the call copies wrong
     *  beyond repair: a socket, a pipe, a device, a mount, an ACL (the root's alone is kept), a lock. */
    bool list_entry_(const char * record, const std::string & path) {
      const auto read = [&record](auto & value) {
        memcpy(&value, record, sizeof(value));
        record += sizeof(value);
      };
      attribute_set_t returned;
      read(returned);
      if ((returned.commonattr & COMMON_) != COMMON_) [[unlikely]] {
        return false;
      }
      const char * const nameAt = record;
      attrreference_t name;
      read(name);
      fsobj_type_t type;
      read(type);
      uint32_t flags;
      read(flags);
      if ((returned.commonattr & ATTR_CMN_EXTENDED_SECURITY) != 0) {
        attrreference_t security;
        read(security);
        if (security.attr_length != 0) {
          return false;
        }
      }
      uint64_t ino;
      read(ino);
      if ((flags & CloneWalk::LOCKS) != 0) [[unlikely]] {
        return false;
      }
      std::string entry = path.empty() ? nameAt + name.attr_dataoffset : path + "/" + (nameAt + name.attr_dataoffset);
      uint32_t last = 0;  // a folder's mount status, a file's count of names
      if (type == VDIR) {
        if ((returned.dirattr & ATTR_DIR_MOUNTSTATUS) == 0) [[unlikely]] {
          return false;
        }
        read(last);
        this->folders_.push_back(Folder{.path = std::move(entry), .st = {}});
        return (last & DIR_MNTSTATUS_MNTPOINT) == 0;
      }
      if ((returned.fileattr & ATTR_FILE_LINKCOUNT) != 0) [[likely]] {
        read(last);
      }
      if (last > 1) [[unlikely]] {
        const auto [first, added] = this->linked_.try_emplace(ino, entry);
        if (!added) {
          this->links_.push_back(Link{.path = std::move(entry), .first = first->second});
        }
      }
      return type == VREG || type == VLNK;
    }

    /** Joins again the names of one file, which the call made files of their own, and gives the folders back their
     *  times, and the set-group-id bit, it did not keep. */
    bool repair_(int root) const noexcept {
      for (const Link & link : this->links_) {
        const size_t slash = link.path.rfind('/');
        const CloneFd dir(open_(root, slash == std::string::npos ? std::string() : link.path.substr(0, slash)));
        const char * const name = link.path.c_str() + (slash == std::string::npos ? 0 : slash + 1);
        if (dir.fd < 0 || ::unlinkat(dir.fd, name, 0) != 0 || ::linkat(root, link.first.c_str(), dir.fd, name, 0) != 0)
          [[unlikely]] {
          return false;
        }
      }
      return std::ranges::all_of(this->folders_, [root](const Folder & folder) {
        const CloneFd dir(open_(root, folder.path));
        const mode_t mode = folder.st.st_mode & 07777;
        return dir.fd >= 0 && ((mode & (S_ISUID | S_ISGID)) == 0 || ::fchmod(dir.fd, mode) == 0) &&
          ::futimens(dir.fd, CloneTimes(folder.st).times) == 0;
      });
    }

    static constexpr attrgroup_t COMMON_ = ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_FLAGS | ATTR_CMN_FILEID;

    std::vector<Folder> folders_;  // each before those in it
    std::vector<Link> links_;  // the names of a file after its first
    std::map<uint64_t, std::string> linked_;  // a file of several names by its id: the first listed
  };

#  endif  // __APPLE__

  /** Removes the half-made or refused copy, whatever its modes and ACLs say. */
  inline void clone_remove_(int dir, const char * name) noexcept {
    if (::unlinkat(dir, name, 0) == 0 || errno == ENOENT) {
      return;
    }
    const PruneEntry entry{.path = name, .mtimeMs = 0, .size = 0, .nameOff = 0, .dirFd = dir};
    uint64_t bytes = 0;
    uint64_t newestMs = 0;
    prune_walk_tree_(entry, true, false, bytes, newestMs, true);
  }

  /** Renames the copy, done, to its name; false with errno, the one there left as it is. */
  inline bool clone_place_(int dir, const char * copy, const char * name) noexcept {
    if (prune_rename_new_(dir, copy, dir, name)) [[likely]] {
      return true;
    }
#  ifdef __APPLE__
    if (errno == EACCES || errno == EPERM) {
      // The copy's own ACL may refuse it ("everyone deny delete", as a home's folders have): set aside meanwhile.
      const int error = errno;
      const CloneFd fd(::openat(dir, copy, O_RDONLY | O_SYMLINK | O_CLOEXEC));
      const acl_t acl = ::acl_get_fd_np(fd.fd, ACL_TYPE_EXTENDED);
      if (acl == nullptr) {
        errno = error;
        return false;
      }
      const bool placed = prune_drop_acl_(fd.fd) && prune_rename_new_(dir, copy, dir, name);
      const int placeError = errno;
      const bool restored = ::acl_set_fd_np(fd.fd, acl, ACL_TYPE_EXTENDED) == 0;
      ::acl_free(acl);
      if (placed && !restored) [[unlikely]] {
        clone_remove_(dir, name);
        errno = EACCES;
        return false;
      }
      errno = placeError;
      return placed;
    }
#  endif
    return false;
  }

  /** What `from` is, into `st`; an error code, 0 for a file, a link or a folder. */
  inline int clone_source_(const std::string & from, struct stat & st) noexcept {
    if (::lstat(from.c_str(), &st) != 0) {
      return errno;
    }
    return S_ISDIR(st.st_mode) || S_ISREG(st.st_mode) || S_ISLNK(st.st_mode) ? 0 : EINVAL;
  }

  /**
   * Copies `options.from` to `options.to`, which must not exist, its missing parent folders made. Nothing is left at
   * `to` or beside it unless `result.error` is 0.
   */
  inline void clone_tree_run(const CloneTreeOptions & options, ThreadPool & pool, CloneTreeResult & result) noexcept {
    const std::string & from = options.from;
    const std::string & to = options.to;
    const auto refuse = [&result](int error, const std::string & path) {
      result.error = uv_translate_sys_error(error);
      result.path = path;
    };
    struct stat st;
    if (const int error = clone_source_(from, st)) {
      refuse(error, from);
      return;
    }
    struct stat there;
    const int taken = ::lstat(to.c_str(), &there) == 0 ? EEXIST : errno;
    if (taken != ENOENT && taken != ENOTDIR) {  // ENOTDIR: for the parent's open to name
      refuse(taken, to);
      return;
    }
    const PruneFolderId id{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
    if (S_ISDIR(st.st_mode) && clone_contains_(prune_target_path_(to), id)) {
      refuse(EINVAL, to);
      return;
    }
    const size_t nameAt = to.rfind('/') + 1;
    PruneTarget parent;
    // A folder that takes no new entry is asked first: the copy's own error would name `from`.
    if (!parent.open(to.substr(0, nameAt)) || ::faccessat(parent.fd, ".", W_OK | X_OK, AT_EACCESS) != 0) {
      refuse(errno, to);
      return;
    }
    char copy[32];
    snprintf(copy, sizeof(copy), ".fsh-%016llx.tmp", static_cast<unsigned long long>(fsh_temp_id()));
    bool copied = false;
#  ifdef __APPLE__
    if (S_ISDIR(st.st_mode) && options.sharing != CloneSharing::NEVER && options.exclude.empty()) {
      copied = CloneWhole::run(from.c_str(), parent.fd, copy);
      if (!copied) {
        clone_remove_(parent.fd, copy);
      }
    }
#  endif
    if (!copied) {
      CloneWalk(options, result, parent.fd, copy).run(st, pool);
    }
    if (result.error == 0 && !clone_place_(parent.fd, copy, to.c_str() + nameAt)) {
      refuse(errno, to);
    }
    if (result.error != 0) {
      clone_remove_(parent.fd, copy);
    }
  }

#else  // _WIN32

  /** A handle closed with its scope. */
  struct CloneHandle : NonCopyable {
    const HANDLE h;
    explicit CloneHandle(HANDLE opened) noexcept : h(opened) {}
    ~CloneHandle() {
      const DWORD error = ::GetLastError();
      if (this->h != INVALID_HANDLE_VALUE) {
        ::CloseHandle(this->h);
      }
      ::SetLastError(error);
    }
  };

  /** Opens the entry itself, never what a link there names; `hold`: it can be neither renamed nor removed meanwhile. */
  inline HANDLE clone_open_(const std::wstring & path, DWORD access, bool hold = false) noexcept {
    return ::CreateFileW(
      path.c_str(),
      access,
      FILE_SHARE_READ | FILE_SHARE_WRITE | (hold ? 0 : FILE_SHARE_DELETE),
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      nullptr
    );
  }

  /** A folder of the walk, its source held open until all below it is done. */
  struct CloneFolder : NonCopyable {
    CloneFolder * const parent;  // null: the root
    const std::wstring path;  // below the root, each name after a backslash; "" for itself
    HANDLE src = INVALID_HANDLE_VALUE;
    FILE_BASIC_INFO info{};
    std::atomic<int> unsettled{1};  // itself and the folders in it

    CloneFolder(CloneFolder * in, std::wstring at) noexcept : parent(in), path(std::move(at)) {}
    ~CloneFolder() {
      if (this->src != INVALID_HANDLE_VALUE) {
        ::CloseHandle(this->src);
      }
    }
  };

  class CloneWalk : public CloneState {
   public:
    CloneWalk(
      const CloneTreeOptions & request, CloneTreeResult & outcome, std::wstring fromPath, std::wstring toPath
    ) noexcept :
      CloneState{.options = request, .result = outcome, .crew = nullptr},
      from_(std::move(fromPath)),
      to_(std::move(toPath)) {}

    /** Copies `from`, of these attributes and reparse tag, to the new path. */
    void run(DWORD attributes, DWORD tag, ThreadPool & pool) noexcept {
      if (is_link_(attributes, tag) || (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        this->leaf_(std::wstring(), attributes, tag, false);
        return;
      }
      this->crew = new CloneCrew(pool, *this);
      this->crew->run(new CloneFolder(nullptr, std::wstring()));
    }

    void folder(CloneFolder * folder) noexcept {
      if (!this->failed.load(std::memory_order_relaxed)) [[likely]] {
        this->copy_folder_(*folder);
      }
      // The last of a folder and the folders in it settles it: its times hold once nothing more is made in it.
      while (folder != nullptr && folder->unsettled.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        if (!this->failed.load(std::memory_order_relaxed) && !settle_(this->to_ + folder->path, folder->info)) {
          this->fail(static_cast<int>(::GetLastError()), this->named_(folder->path));
        }
        CloneFolder * const parent = folder->parent;
        delete folder;
        folder = parent;
      }
    }

   private:
    static constexpr DWORD TAG_SOCKET_ = 0x80000023;  // IO_REPARSE_TAG_AF_UNIX

    static bool is_link_(DWORD attributes, DWORD tag) noexcept {
      return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fsh_win_link_tag(tag);
    }

    std::string named_(const std::wstring & path) const {
      return this->options.from + count_narrow_(path.c_str(), static_cast<int>(path.size()));
    }

    bool copy_folder_(CloneFolder & folder) noexcept {
      const std::wstring path = this->from_ + folder.path;
      folder.src = clone_open_(path, FILE_LIST_DIRECTORY | SYNCHRONIZE | FILE_READ_ATTRIBUTES, true);
      FILE_BASIC_INFO & info = folder.info;
      if (
        folder.src == INVALID_HANDLE_VALUE ||
        !::GetFileInformationByHandleEx(folder.src, FileBasicInfo, &info, sizeof(info)) ||
        !::CreateDirectoryW((this->to_ + folder.path).c_str(), nullptr)
      ) [[unlikely]] {
        return this->fail(static_cast<int>(::GetLastError()), this->named_(folder.path));
      }
      // A file or a link put there since it was listed: the link itself was opened, which lists nothing.
      FILE_ATTRIBUTE_TAG_INFO tag;
      if (
        (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
        ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 &&
         (!::GetFileInformationByHandleEx(folder.src, FileAttributeTagInfo, &tag, sizeof(tag)) ||
          fsh_win_link_tag(tag.ReparseTag)))
      ) [[unlikely]] {
        return this->fail(ERROR_SHARING_VIOLATION, this->named_(folder.path));
      }
      alignas(8) unsigned char buf[64 * 1024];
      for (FILE_INFO_BY_HANDLE_CLASS listing = FileFullDirectoryRestartInfo;; listing = FileFullDirectoryInfo) {
        if (!::GetFileInformationByHandleEx(folder.src, listing, buf, sizeof(buf))) {
          const DWORD error = ::GetLastError();
          // ERROR_FILE_NOT_FOUND: an empty folder on a file system that lists no . and ..
          if (error != ERROR_NO_MORE_FILES && (error != ERROR_FILE_NOT_FOUND || listing == FileFullDirectoryInfo))
            [[unlikely]] {
            return this->fail(static_cast<int>(error), this->named_(folder.path));
          }
          break;
        }
        for (size_t at = 0;;) {
          const auto * entry = reinterpret_cast<const FILE_FULL_DIR_INFO *>(buf + at);
          const std::wstring_view name(entry->FileName, entry->FileNameLength / sizeof(wchar_t));
          if (this->failed.load(std::memory_order_relaxed)) [[unlikely]] {
            return false;
          }
          // A reparse point's tag is in EaSize (MS-FSCC).
          if (name != L"." && name != L".." && !this->entry_(folder, name, entry->FileAttributes, entry->EaSize))
            [[unlikely]] {
            return false;
          }
          if (entry->NextEntryOffset == 0) {
            break;
          }
          at += entry->NextEntryOffset;
        }
      }
      // An entry added, removed or replaced since the listing began may be missing from the copy, or be another one.
      FILE_BASIC_INFO now;
      return (::GetFileInformationByHandleEx(folder.src, FileBasicInfo, &now, sizeof(now)) &&
              now.LastWriteTime.QuadPart == info.LastWriteTime.QuadPart &&
              now.ChangeTime.QuadPart == info.ChangeTime.QuadPart) ||
        this->fail(ERROR_SHARING_VIOLATION, this->named_(folder.path));
    }

    bool entry_(CloneFolder & folder, std::wstring_view name, DWORD attributes, DWORD tag) noexcept {
      if (this->excluded(count_narrow_(name.data(), static_cast<int>(name.size())).c_str())) {
        return true;
      }
      std::wstring path = folder.path + L"\\";
      path += name;
      if (!is_link_(attributes, tag) && (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        folder.unsettled.fetch_add(1, std::memory_order_relaxed);
        this->crew->push(new CloneFolder(&folder, std::move(path)));
        return true;
      }
      return this->leaf_(path, attributes, tag, true);
    }

    /** Copies the file or link at `path`; `inTree` false: `from` itself. */
    bool leaf_(const std::wstring & path, DWORD attributes, DWORD tag, bool inTree) noexcept {
      if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && tag == TAG_SOCKET_) {
        if (!inTree) {
          return this->fail(ERROR_INVALID_PARAMETER, this->options.from);
        }
        this->skip(this->named_(path));
        return true;
      }
      const std::wstring src = this->from_ + path;
      const std::wstring dst = this->to_ + path;
      const bool ok = is_link_(attributes, tag) ? copy_link_(src, dst, (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
                                                : this->copy_file_(src, dst, path, inTree);
      return ok || this->fail(static_cast<int>(::GetLastError()), this->named_(path));
    }

    bool copy_file_(
      const std::wstring & src, const std::wstring & dst, const std::wstring & path, bool inTree
    ) noexcept {
      const CloneHandle file(clone_open_(src, FILE_READ_ATTRIBUTES));
      BY_HANDLE_FILE_INFORMATION was;
      if (file.h == INVALID_HANDLE_VALUE || !::GetFileInformationByHandle(file.h, &was)) [[unlikely]] {
        return false;
      }
      // Held from the first name of a file until its copy exists, so that a second name finds it to link to.
      std::unique_lock linking(this->linkedMu_, std::defer_lock);
      if (was.nNumberOfLinks > 1 && inTree) {
        linking.lock();
        const std::pair<DWORD, uint64_t> id{
          was.dwVolumeSerialNumber, (static_cast<uint64_t>(was.nFileIndexHigh) << 32) | was.nFileIndexLow
        };
        const auto [first, added] = this->linked_.try_emplace(id, dst);
        if (!added && ::CreateHardLinkW(dst.c_str(), first->second.c_str(), nullptr)) {
          return true;
        }
      }
      // Its bytes, attributes, streams and last write; COPY_SYMLINK: a link put there meanwhile is not followed.
      if (!::CopyFileExW(
            src.c_str(), dst.c_str(), nullptr, nullptr, nullptr, COPY_FILE_FAIL_IF_EXISTS | COPY_FILE_COPY_SYMLINK
          )) [[unlikely]] {
        return false;
      }
      const CloneHandle copied(clone_open_(src, FILE_READ_ATTRIBUTES));
      BY_HANDLE_FILE_INFORMATION now;
      if (
        copied.h == INVALID_HANDLE_VALUE || !::GetFileInformationByHandle(copied.h, &now) ||
        now.nFileIndexLow != was.nFileIndexLow || now.nFileIndexHigh != was.nFileIndexHigh ||
        now.nFileSizeLow != was.nFileSizeLow || now.nFileSizeHigh != was.nFileSizeHigh ||
        ::CompareFileTime(&now.ftLastWriteTime, &was.ftLastWriteTime) != 0
      ) [[unlikely]] {
        ::SetLastError(ERROR_SHARING_VIOLATION);
        return false;
      }
      return true;
    }

    /** A symlink by its text, as a link to a file or to a folder; another link (a junction) by its reparse data. */
    static bool copy_link_(const std::wstring & src, const std::wstring & dst, bool isDir) noexcept {
      const CloneHandle link(clone_open_(src, FILE_READ_ATTRIBUTES));
      FILE_BASIC_INFO info;
      alignas(8) unsigned char data[MAXIMUM_REPARSE_DATA_BUFFER_SIZE];
      DWORD size = 0;
      if (
        link.h == INVALID_HANDLE_VALUE || !::GetFileInformationByHandleEx(link.h, FileBasicInfo, &info, sizeof(info)) ||
        !::DeviceIoControl(link.h, FSCTL_GET_REPARSE_POINT, nullptr, 0, data, sizeof(data), &size, nullptr)
      ) [[unlikely]] {
        return false;
      }
      DWORD tag;
      memcpy(&tag, data, sizeof(tag));
      if (tag == IO_REPARSE_TAG_SYMLINK) {
        // REPARSE_DATA_BUFFER, which only the driver kit declares: tag, length, then offset and length of the resolved
        // and of the printed text, and the flags, before both texts.
        constexpr size_t TEXTS = 20;
        uint16_t spans[4];
        memcpy(spans, data + 8, sizeof(spans));
        const uint16_t * const span = spans[3] != 0 ? spans + 2 : spans;
        const std::wstring text(reinterpret_cast<const wchar_t *>(data + TEXTS + span[0]), span[1] / sizeof(wchar_t));
        // Without the privilege links need, developer mode allows them when asked so.
        constexpr DWORD UNPRIVILEGED = 2;
        return ::CreateSymbolicLinkW(
                 dst.c_str(), text.c_str(), (isDir ? SYMBOLIC_LINK_FLAG_DIRECTORY : 0) | UNPRIVILEGED
               ) &&
          settle_(dst, info);
      }
      if (isDir) {
        if (!::CreateDirectoryW(dst.c_str(), nullptr)) [[unlikely]] {
          return false;
        }
      } else {
        const CloneHandle made(
          ::CreateFileW(dst.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)
        );
        if (made.h == INVALID_HANDLE_VALUE) [[unlikely]] {
          return false;
        }
      }
      {
        const CloneHandle made(clone_open_(dst, GENERIC_WRITE));
        DWORD none = 0;
        if (
          made.h == INVALID_HANDLE_VALUE ||
          !::DeviceIoControl(made.h, FSCTL_SET_REPARSE_POINT, data, size, nullptr, 0, &none, nullptr)
        ) [[unlikely]] {
          return false;
        }
      }
      return settle_(dst, info);
    }

    /** Gives a folder or a link, done, the attributes and times of its source. */
    static bool settle_(const std::wstring & path, const FILE_BASIC_INFO & source) noexcept {
      constexpr DWORD KEPT = FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM |
        FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;
      FILE_BASIC_INFO info = source;
      info.ChangeTime.QuadPart = 0;  // 0: left as it is
      info.FileAttributes = source.FileAttributes & KEPT;
      const CloneHandle made(clone_open_(path, FILE_WRITE_ATTRIBUTES));
      return made.h != INVALID_HANDLE_VALUE && ::SetFileInformationByHandle(made.h, FileBasicInfo, &info, sizeof(info));
    }

    const std::wstring from_;
    const std::wstring to_;
    std::mutex linkedMu_;
    std::map<std::pair<DWORD, uint64_t>, std::wstring> linked_;  // files of several names: the first one's copy
  };

  inline void clone_folder_(CloneWalk & walk, CloneFolder * folder) noexcept { walk.folder(folder); }

  /** Whether CopyFileExW may share blocks with the source on the volume of folder `path` (ReFS, a Dev Drive). */
  inline bool clone_volume_shares_(const std::wstring & path) noexcept {
    constexpr DWORD SHARES_BLOCKS = 0x08000000;  // FILE_SUPPORTS_BLOCK_REFCOUNTING
    const CloneHandle folder(
      ::CreateFileW(
        path.c_str(),
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        nullptr
      )
    );
    DWORD flags = 0;
    return folder.h == INVALID_HANDLE_VALUE ||
      !::GetVolumeInformationByHandleW(folder.h, nullptr, 0, nullptr, nullptr, &flags, nullptr, 0) ||
      (flags & SHARES_BLOCKS) != 0;
  }

  /**
   * Copies `options.from` to `options.to`, which must not exist, its missing parent folders made. Nothing is left at
   * `to` or beside it unless `result.error` is 0.
   */
  inline void clone_tree_run(const CloneTreeOptions & options, ThreadPool & pool, CloneTreeResult & result) noexcept {
    const std::string & from = options.from;
    const std::string & to = options.to;
    const auto refuse = [&result](DWORD error, const std::string & path) {
      result.error = uv_translate_sys_error(static_cast<int>(error));
      result.path = path;
    };
    // The \\?\ form whatever the length: what is below may be longer.
    const std::wstring fromPath = fsh_win_file_path(from, 0);
    const std::wstring toPath = fsh_win_file_path(to, 0);
    WIN32_FIND_DATAW source;
    // The attributes first: a search would take a * in `from` for a pattern.
    const HANDLE found = ::GetFileAttributesW(fromPath.c_str()) == INVALID_FILE_ATTRIBUTES
      ? INVALID_HANDLE_VALUE
      : ::FindFirstFileW(fromPath.c_str(), &source);
    if (found == INVALID_HANDLE_VALUE) {
      refuse(::GetLastError(), from);
      return;
    }
    ::FindClose(found);
    if (::GetFileAttributesW(toPath.c_str()) != INVALID_FILE_ATTRIBUTES) {
      refuse(ERROR_ALREADY_EXISTS, to);
      return;
    }
    const bool isDir = (source.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    const bool isLink =
      (source.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fsh_win_link_tag(source.dwReserved0);
    PruneFolderId id;
    if (
      isDir && !isLink && prune_root_identity_(from, id.first, id.second) && clone_contains_(prune_target_path_(to), id)
    ) {
      refuse(ERROR_INVALID_PARAMETER, to);
      return;
    }
    const std::string parentPath = to.substr(0, to.find_last_of("\\/") + 1);
    PruneTarget parent;
    if (!parent.open(parentPath)) {
      refuse(::GetLastError(), to);
      return;
    }
    // Windows does not tell whether a copy shares its blocks: what cannot be promised is refused.
    if (
      options.sharing == CloneSharing::REQUIRED ||
      (options.sharing == CloneSharing::NEVER && clone_volume_shares_(fsh_win_file_path(parentPath, 0)))
    ) {
      refuse(ERROR_NOT_SUPPORTED, from);
      return;
    }
    char name[32];
    snprintf(name, sizeof(name), ".fsh-%016llx.tmp", static_cast<unsigned long long>(fsh_temp_id()));
    const std::string copy = parentPath + name;
    const std::wstring copyPath = fsh_win_file_path(copy, 0);
    CloneWalk(options, result, fromPath, copyPath).run(source.dwFileAttributes, source.dwReserved0, pool);
    if (result.error == 0 && !::MoveFileExW(copyPath.c_str(), toPath.c_str(), 0)) {
      refuse(::GetLastError(), to);
    }
    if (result.error != 0) {
      if (isDir && !isLink) {
        uint64_t bytes = 0;
        uint64_t newestMs = 0;
        prune_walk_tree_(copy, true, false, bytes, newestMs);
      } else {
        prune_delete_(copyPath, isDir);
      }
    }
  }

#endif  // _WIN32

}  // namespace fast_fs_hash

#endif
