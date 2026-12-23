/**
 * clone-tree-core.h — a file, link or folder copied whole to a path that does not exist: made beside `to`, renamed
 * there.
 */

#ifndef _FAST_FS_HASH_CLONE_TREE_CORE_H
#define _FAST_FS_HASH_CLONE_TREE_CORE_H

#include "core/ThreadPool.h"
#include "core/WalkCrew.h"
#include "core/includes.h"
#include "io/path-resolve.h"
#include "io/write-file-atomic.h"
#include "tree/count-files-core.h"
#include "tree/prune-files-core.h"

#include <atomic>
#include <map>
#include <mutex>
#include <optional>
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
    bool live;  // the source may change during the copy
  };

  /** The one outcome of a call, which all its threads write. */
  struct CloneTreeResult {
    std::vector<std::string> skipped;  // the sockets, pipes and devices left out
    std::string path;  // what failed
    std::atomic<int> error{0};  // libuv's code for the first failure; 0: none
    std::mutex mu;

    /** Records the system error `systemError` on `at` unless another came first; false, for the caller to return. */
    bool fail(int systemError, std::string at) noexcept {
      const int code = uv_translate_sys_error(systemError);
      const std::scoped_lock lock(this->mu);
      if (!this->failed()) {
        this->path = std::move(at);
        this->error = code != 0 ? code : UV_EIO;
      }
      return false;
    }

    bool failed() const noexcept { return this->error.load(std::memory_order_relaxed) != 0; }

    void skip(std::string at) noexcept {
      const std::scoped_lock lock(this->mu);
      this->skipped.push_back(std::move(at));
    }
  };

  struct CloneFolder;
  class CloneWalk;

  /** At most 7: 20,000 files of APFS by their bytes, on 16 CPUs: 6.2 s with none, 3.3 with 3, 3.1 with 7 or 11; cloned,
   *  3.3 and 2.2 to 2.3 with any. */
  using CloneCrew = WalkCrew<CloneWalk, CloneFolder *, 7>;

  /** What the walks of both platforms share. */
  struct CloneState {
    const CloneTreeOptions & options;
    CloneTreeResult & result;
    CloneCrew * crew;

    bool excluded(const char * name) const noexcept {
      return std::ranges::any_of(this->options.exclude, [name](const std::string & glob) {
        return ::wildmatch(glob.c_str(), name, COUNT_GLOB_FLAGS) == WM_MATCH;
      });
    }
  };

  inline bool clone_contains_(const std::vector<PruneFolderId> & folders, const PruneFolderId & folder) noexcept {
    return std::ranges::find(folders, folder) != folders.end();
  }

  /** The most bytes to read of a file of `size`: of one that may change, no more than it had, as one that grows as fast
   *  as it is read would have no end. */
  inline int64_t clone_most_(int64_t size, bool live) noexcept {
    constexpr int64_t UNTOLD = 64 << 20;  // for a file that says 0 and holds bytes, as those of /proc
    return !live ? INT64_MAX : size > 0 ? size : UNTOLD;
  }

#ifndef _WIN32

  /** A descriptor closed with its scope. */
  struct CloneFd : NonCopyable {
    int fd;
    explicit CloneFd(int opened) noexcept : fd(opened) {}
    ~CloneFd() { this->close(); }
    /** False with errno for what a write could not report before: a network or a quota that refuses the bytes. */
    bool close() noexcept {
      const int was = this->fd;
      this->fd = -1;
      return was < 0 || ::close(was) == 0 || errno == EINTR;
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

  /** The entry as its volume and its id on it. */
  inline PruneFolderId clone_id_(const struct stat & st) noexcept {
    return {static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
  }

  /** Whether opening an entry of the source failed as it is gone, or was replaced by a link, a socket or a file. Never
   *  asked of an error from the copy's own folder, which is a failure. */
  inline bool clone_gone_(int error) noexcept {
    return error == ENOENT || error == ENOTDIR || error == ELOOP || error == EMLINK || error == ENXIO ||
      error == EOPNOTSUPP;
  }

  /** Whether the folder lists exactly `name`: a lookup may answer for a name of another case. Keeps errno. */
  inline bool clone_lists_(int dir, const char * name) noexcept {
    const int error = errno;
    const int listed = ::openat(dir, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    DIR * const stream = listed < 0 ? nullptr : ::fdopendir(listed);
    bool found = false;
    if (stream != nullptr) {
      for (const struct dirent * entry; !found && (entry = ::readdir(stream)) != nullptr;) {
        found = ::strcmp(entry->d_name, name) == 0;
      }
      ::closedir(stream);
    } else if (listed >= 0) {
      ::close(listed);
    }
    errno = error;
    return found;
  }

  /** A folder of the walk, its two descriptors open until all below it is done; with none, it is left out. */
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
        this->file_or_link_(nullptr, AT_FDCWD, this->options.from.c_str(), st, this->toDir_, this->toName_);
        return;
      }
      this->crew = new CloneCrew(pool, *this);
      this->crew->run({new CloneFolder(nullptr, std::string())});
    }

    /** Copies the folder's own entries, offers the crew the folders among them, and settles those all done. */
    void visit(CloneFolder * folder, int thread) noexcept;

    void settle_folder(const CloneFolder & folder) noexcept {
      if (folder.dst < 0) [[unlikely]] {
        return;
      }
      if (!settle_(folder.src, folder.dst, folder.st, 07777, this->options.live)) [[unlikely]] {
        this->result.fail(errno, this->path_(folder));
      }
      // Each entry met gone was left out: with `from` itself gone, that may be all of them.
      struct stat now;
      if (
        this->options.live && folder.parent == nullptr &&
        (::lstat(this->options.from.c_str(), &now) != 0 || clone_id_(now) != clone_id_(folder.st))
      ) [[unlikely]] {
        this->result.fail(ENOENT, this->options.from);
      }
    }

    bool copy_folder(CloneFolder & folder) noexcept {
      CloneFolder * const parent = folder.parent;
      const int srcIn = parent == nullptr ? AT_FDCWD : parent->src;
      const int dstIn = parent == nullptr ? this->toDir_ : parent->dst;
      const char * const srcName = parent == nullptr ? this->options.from.c_str() : folder.name.c_str();
      const char * const dstName = parent == nullptr ? this->toName_ : folder.name.c_str();
      folder.src = ::openat(srcIn, srcName, FOLDER_FLAGS_);
      if (folder.src < 0 || ::fstat(folder.src, &folder.st) != 0 || ::mkdirat(dstIn, dstName, 0700) != 0) [[unlikely]] {
        const bool live = this->options.live;
        const bool gone = live && folder.src < 0 && clone_gone_(errno);
        const bool again = live && folder.src >= 0 && errno == EEXIST && clone_lists_(dstIn, dstName);
        return (parent != nullptr && (gone || again)) || this->result.fail(gone ? ENOENT : errno, this->path_(folder));
      }
      folder.dst = ::openat(dstIn, dstName, FOLDER_FLAGS_);
      const int listed = ::fcntl(folder.src, F_DUPFD_CLOEXEC, 0);
      DIR * const dir = folder.dst < 0 || listed < 0 ? nullptr : ::fdopendir(listed);
      if (dir == nullptr) [[unlikely]] {
        const int error = errno;
        const CloneFd closing(listed);
        return this->result.fail(error, this->path_(folder));
      }
      struct stat made;
      if (parent == nullptr && ::fstat(folder.dst, &made) == 0) {
        this->root_ = folder.dst;
        this->rootId_ = clone_id_(made);
      }
      bool ok = true;
      while (ok && !this->result.failed()) {
        errno = 0;
        const struct dirent * const entry = ::readdir(dir);
        if (entry == nullptr) {
          // ENOENT: the folder was removed since it opened.
          ok = errno == 0 || (this->options.live && errno == ENOENT) || this->result.fail(errno, this->path_(folder));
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
        (this->options.live || (::fstat(folder.src, &now) == 0 && clone_unchanged_(folder.st, now)) ||
         this->result.fail(EBUSY, this->path_(folder)));
    }

   private:
    // No link followed: each folder is opened by its name in its parent's descriptor.
    static constexpr int FOLDER_FLAGS_ = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

    std::string path_(const CloneFolder & folder) const {
      return folder.parent == nullptr ? this->options.from
                                      : this->options.from + "/" + folder.parent->below(folder.name);
    }

    /** The first copied name of a file of several, and the content it had. */
    struct Linked {
      std::string path;
      off_t size;
      struct timespec modified;

      Linked(std::string at, const struct stat & st) noexcept :
        path(std::move(at)), size(st.st_size), modified(CloneTimes(st).times[1]) {}

      bool as(const struct stat & st) const noexcept {
        const struct timespec now = CloneTimes(st).times[1];
        return this->size == st.st_size && this->modified.tv_sec == now.tv_sec && this->modified.tv_nsec == now.tv_nsec;
      }
    };
    /** A name of a file of several, to be noted once its copy exists; the lock is held till then, so that the file's
     *  next name finds it to link to. */
    struct Naming {
      std::unique_lock<std::mutex> lock;
      std::pair<dev_t, ino_t> id;
      std::optional<Linked> name;
    };

    /** Whether the file, which `st` read, became a link to its copied name. Else it is to be a file of its own: its
     *  first name, one that cannot be linked (a file system without hard links, a path too long for a call), or with
     *  `live` one written since, or another file that took the id of one deleted. */
    bool joins_(
      const CloneFolder * folder,
      const char * srcName,
      const struct stat & st,
      int dstDir,
      const char * dstName,
      Naming & naming
    ) {
      if (st.st_nlink <= 1 || folder == nullptr) [[likely]] {
        return false;
      }
      naming.lock = std::unique_lock(this->linkedMu_);
      naming.id = {st.st_dev, st.st_ino};
      const auto first = this->linked_.find(naming.id);
      if (
        first != this->linked_.end() && (!this->options.live || first->second.as(st)) &&
        ::linkat(this->root_, first->second.path.c_str(), dstDir, dstName, 0) == 0
      ) {
        return true;
      }
      naming.name.emplace(folder->below(srcName), st);
      return false;
    }

    /** The copy of the name exists: later names of the file join it. */
    void named_(Naming & naming) {
      if (naming.name) [[unlikely]] {
        this->linked_.insert_or_assign(naming.id, std::move(*naming.name));
        naming.name.reset();
        naming.lock.unlock();
      }
    }

    /** The path of the entry `name` of `folder`, null for `from` itself. */
    std::string path_(const CloneFolder * folder, const char * name) const {
      return folder == nullptr ? this->options.from : this->options.from + "/" + folder->below(name);
    }

    bool entry_(CloneFolder & folder, const char * name) noexcept {
      struct stat st;
      if (::fstatat(folder.src, name, &st, AT_SYMLINK_NOFOLLOW) != 0) [[unlikely]] {
        return (this->options.live && errno == ENOENT) || this->result.fail(errno, this->path_(&folder, name));
      }
      if (S_ISDIR(st.st_mode)) {
        if (clone_id_(st) == this->rootId_) [[unlikely]] {
          return this->result.fail(EINVAL, this->options.to);  // through a mount of a part of `from`: the copy itself
        }
        folder.unsettled.fetch_add(1, std::memory_order_relaxed);
        CloneFolder * inner[] = {new CloneFolder(&folder, name)};
        this->crew->push(inner);
        return true;
      }
      if (S_ISREG(st.st_mode) || S_ISLNK(st.st_mode)) [[likely]] {
        return this->file_or_link_(&folder, folder.src, name, st, folder.dst, name);
      }
      this->result.skip(this->path_(&folder, name));
      return true;
    }

    bool file_or_link_(
      const CloneFolder * folder,
      int srcDir,
      const char * srcName,
      const struct stat & st,
      int dstDir,
      const char * dstName
    ) noexcept {
      return this->options.live ? this->leaf_live_(folder, srcDir, srcName, st, dstDir, dstName)
                                : this->leaf_(folder, srcDir, srcName, st, dstDir, dstName);
    }

    /** leaf_ for a source that changes: a file is what opened, whose descriptor all of the copy is read from; an entry
     *  gone since `listed` was read, or of another kind, is left out; `from` itself is then ENOENT. A link is never
     *  joined to its other names, as it has no descriptor everywhere to tell which one was read. */
    bool leaf_live_(
      const CloneFolder * folder,
      int srcDir,
      const char * srcName,
      const struct stat & listed,
      int dstDir,
      const char * dstName
    ) noexcept {
      bool gone = false;
      const bool ok = S_ISLNK(listed.st_mode) ? copy_link_(srcDir, srcName, listed, dstDir, dstName, gone)
                                              : this->copy_live_(folder, srcDir, srcName, dstDir, dstName, gone);
      // EEXIST: some file systems list again a name made anew during the listing; its first copy stays.
      return ok || (folder != nullptr && (gone || (errno == EEXIST && clone_lists_(dstDir, dstName)))) ||
        this->result.fail(gone ? ENOENT : errno, this->path_(folder, srcName));
    }

    /** Copies the file as it opens; false with errno, `gone` when no file is there, with nothing made. */
    bool copy_live_(
      const CloneFolder * folder, int srcDir, const char * srcName, int dstDir, const char * dstName, bool & gone
    ) noexcept {
      const CloneFd src(open_file_(srcDir, srcName));
      struct stat st;
      if (src.fd < 0 || ::fstat(src.fd, &st) != 0) [[unlikely]] {
        gone = src.fd < 0 && clone_gone_(errno);
        return false;
      }
      if (!S_ISREG(st.st_mode)) [[unlikely]] {
        gone = true;
        errno = EBUSY;
        return false;
      }
      Naming naming;
      if (this->joins_(folder, srcName, st, dstDir, dstName, naming)) {
        return true;
      }
#  ifdef __APPLE__
      int error = ENOTSUP;
      if (this->options.sharing != CloneSharing::NEVER && (st.st_flags & LOCKS) == 0) {
        if (::fclonefileat(src.fd, dstDir, dstName, CLONE_ACL | CLONE_NOOWNERCOPY) == 0) [[likely]] {
          this->named_(naming);
          return true;
        }
        error = errno;
      }
      if (this->options.sharing == CloneSharing::REQUIRED) {
        struct stat now;
        gone = error == ENOENT && ::fstat(src.fd, &now) == 0 && now.st_nlink == 0;  // no clone of a deleted file
        errno = error;
        return false;
      }
#  endif
      return this->copy_opened_(src.fd, st, dstDir, dstName, naming);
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
      Naming naming;
      if (this->joins_(folder, srcName, st, dstDir, dstName, naming)) {
        return true;
      }
#  ifdef __APPLE__
      int error = ENOTSUP;
      // A symlink has no blocks to share. A locked file's clone would be locked too, and no user could remove the copy
      // of one the system marks SF_NOUNLINK.
      if ((this->options.sharing != CloneSharing::NEVER || S_ISLNK(st.st_mode)) && (st.st_flags & LOCKS) == 0) {
        if (::clonefileat(srcDir, srcName, dstDir, dstName, CLONE_NOFOLLOW | CLONE_ACL | CLONE_NOOWNERCOPY) == 0)
          [[likely]] {
          this->named_(naming);
          return true;
        }
        error = errno;
      }
      if (this->options.sharing == CloneSharing::REQUIRED && S_ISREG(st.st_mode)) {
        return this->result.fail(error, this->path_(folder, srcName));
      }
#  endif
      bool gone;
      const bool ok = S_ISLNK(st.st_mode) ? copy_link_(srcDir, srcName, st, dstDir, dstName, gone)
                                          : this->copy_file_(srcDir, srcName, dstDir, dstName, naming);
      if (ok) [[likely]] {
        this->named_(naming);
      }
      return ok || this->result.fail(errno, this->path_(folder, srcName));
    }

    /** False with errno; `gone`: no link is there, with nothing made. */
    static bool copy_link_(
      int srcDir, const char * srcName, const struct stat & st, int dstDir, const char * dstName, bool & gone
    ) noexcept {
      char text[PATH_MAX];
      const ssize_t len = ::readlinkat(srcDir, srcName, text, sizeof(text));
      gone = len < 0 && (errno == ENOENT || errno == EINVAL);
      if (len < 0) [[unlikely]] {
        return false;
      }
      if (static_cast<size_t>(len) >= sizeof(text)) [[unlikely]] {
        errno = ENAMETOOLONG;
        return false;
      }
      text[len] = '\0';
#  ifdef __APPLE__
      // O_NONBLOCK: a pipe put there meanwhile opens at once.
      const CloneFd src(::openat(srcDir, srcName, O_RDONLY | O_SYMLINK | O_NONBLOCK | O_CLOEXEC));
      struct stat opened;
      if (src.fd < 0 || ::fstat(src.fd, &opened) != 0) [[unlikely]] {
        gone = src.fd < 0 && clone_gone_(errno);
        return false;
      }
      if (!S_ISLNK(opened.st_mode)) [[unlikely]] {
        gone = true;
        errno = EBUSY;
        return false;
      }
#  endif
      if (::symlinkat(text, dstDir, dstName) != 0) [[unlikely]] {
        return false;
      }
#  ifdef __APPLE__
      const CloneFd dst(::openat(dstDir, dstName, O_RDONLY | O_SYMLINK | O_CLOEXEC));
      if (
        dst.fd < 0 || !copy_hidden_(dst.fd, st) ||
        ::fcopyfile(src.fd, dst.fd, nullptr, COPYFILE_XATTR | COPYFILE_ACL) != 0
      ) [[unlikely]] {
        return false;
      }
#  endif
      return ::utimensat(dstDir, dstName, CloneTimes(st).times, AT_SYMLINK_NOFOLLOW) == 0;
    }

    /** O_NONBLOCK: a pipe put there meanwhile opens at once, to be refused. */
    static int open_file_(int dir, const char * name) noexcept {
      return ::openat(dir, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    }

    /** Copies a file by its bytes, unchanged meanwhile; false with errno. */
    bool copy_file_(int srcDir, const char * srcName, int dstDir, const char * dstName, Naming & naming) noexcept {
      const CloneFd src(open_file_(srcDir, srcName));
      struct stat st;
      if (src.fd < 0 || ::fstat(src.fd, &st) != 0) [[unlikely]] {
        return false;
      }
      if (!S_ISREG(st.st_mode)) [[unlikely]] {
        errno = EBUSY;
        return false;
      }
      if (!this->copy_opened_(src.fd, st, dstDir, dstName, naming)) [[unlikely]] {
        return false;
      }
      struct stat now;
      if (::fstat(src.fd, &now) != 0 || !clone_unchanged_(st, now)) [[unlikely]] {
        errno = EBUSY;
        return false;
      }
      return true;
    }

    /** Copies the bytes of the file open as `src`, which `st` read, then what settle_ does. */
    bool copy_opened_(int src, const struct stat & st, int dstDir, const char * dstName, Naming & naming) noexcept {
      CloneFd dst(::openat(dstDir, dstName, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
      if (dst.fd >= 0) [[likely]] {
        this->named_(naming);
      }
      // Set-user-id and set-group-id do not go with a file: the copy belongs to whoever makes it.
      return dst.fd >= 0 && copy_bytes_(src, dst.fd, st, this->options.sharing, this->options.live) &&
        settle_(src, dst.fd, st, 0777, this->options.live) && dst.close();
    }

    /** A file's bytes, its holes left holes; `live`: at most those it had when `st` was read. */
    static bool copy_bytes_(int src, int dst, const struct stat & st, CloneSharing sharing, bool live) noexcept {
#  ifdef __APPLE__
      if (!live) [[likely]] {
        return ::fcopyfile(src, dst, nullptr, COPYFILE_DATA | COPYFILE_DATA_SPARSE) == 0;  // leaf_ tried to clone
      }
#  elif defined(__linux__)
      if (sharing != CloneSharing::NEVER && ::ioctl(dst, FICLONE, src) == 0) {
        return true;
      }
      if (sharing == CloneSharing::REQUIRED) {
        if (errno == ENOTTY || errno == EINVAL) {
          errno = ENOTSUP;  // how a file system without clones answers
        }
        return false;
      }
#  else
      if (sharing == CloneSharing::REQUIRED) {
        errno = ENOTSUP;
        return false;
      }
#  endif
#  ifdef __APPLE__
      // Kept compressed, or not downloaded: SEEK_DATA finds no data in the bytes a read gives.
      const bool untold = (st.st_flags & (UF_COMPRESSED | SF_DATALESS)) != 0;
#  else
      constexpr bool untold = false;
#  endif
      if (untold || st.st_blocks >= st.st_size / 512) [[likely]] {
        return copy_range_(src, dst, clone_most_(st.st_size, live), sharing);
      }
      for (off_t at = 0; at < st.st_size;) {
        const off_t data = ::lseek(src, at, SEEK_DATA);
        if (data < 0 && errno == ENXIO) {
          break;  // a hole to the end
        }
        const off_t end = data < 0 ? -1 : ::lseek(src, data, SEEK_HOLE);
        if (live && end < 0 && errno == ENXIO) [[unlikely]] {
          break;  // cut shorter meanwhile
        }
        if (end < 0 || ::lseek(src, data, SEEK_SET) < 0 || ::lseek(dst, data, SEEK_SET) < 0) [[unlikely]] {
          return false;
        }
        if (!copy_range_(src, dst, end - data, sharing)) [[unlikely]] {
          return false;
        }
        at = end;
      }
      off_t size = st.st_size;
      if (live) {
        // One cut shorter ends where it does now, or after the bytes already read, never in a hole it did not have.
        struct stat now;
        struct stat made;
        if (::fstat(src, &now) != 0 || ::fstat(dst, &made) != 0) [[unlikely]] {
          return false;
        }
        size = std::min(size, std::max(now.st_size, made.st_size));
      }
      return ::ftruncate(dst, size) == 0;
    }

    /** The next `left` bytes, or those up to the end. */
    static bool copy_range_(int src, int dst, int64_t left, CloneSharing sharing) noexcept {
#  ifdef SYS_copy_file_range
      // The kernel may share the blocks here too. Whatever stops it (an old kernel, two file systems, a file whose size
      // reads 0) leaves the rest to the loop below, which meets a real error again.
      while (sharing != CloneSharing::NEVER && left > 0) {
        const size_t most = static_cast<size_t>(std::min<int64_t>(left, 1 << 30));
        const auto copied = ::syscall(SYS_copy_file_range, src, nullptr, dst, nullptr, most, 0U);
        if (copied <= 0) {
          break;
        }
        left -= copied;
      }
#  else
      (void)sharing;
#  endif
      alignas(8) char buf[64 * 1024];
      while (left > 0) {
        const ssize_t got = ::read(src, buf, static_cast<size_t>(std::min<int64_t>(left, sizeof(buf))));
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
        left -= got > 0 ? got : 0;
      }
      return true;
    }

    /** Extended attributes, the mode's `modeBits`, the times, then macOS's ACL, which may refuse the rest, of a file or
     *  folder whose content is done. */
    static bool settle_(int src, int dst, const struct stat & st, mode_t modeBits, bool live) noexcept {
      if (!copy_attributes_(src, dst, live)) [[unlikely]] {
        return false;
      }
      const mode_t mode = st.st_mode & modeBits;
      // EPERM: a set-group-id for a group the caller is not in, or a file system without modes.
      if (::fchmod(dst, mode) != 0 && (errno != EPERM || (::fchmod(dst, mode & 0777) != 0 && errno != EPERM)))
        [[unlikely]] {
        return false;
      }
#  ifdef __APPLE__
      return copy_hidden_(dst, st) && ::futimens(dst, CloneTimes(st).times) == 0 &&
        ::fcopyfile(src, dst, nullptr, COPYFILE_ACL) == 0;
#  else
      return ::futimens(dst, CloneTimes(st).times) == 0;
#  endif
    }

#  ifdef __linux__
    /** The value of an attribute into `out`, with `name` null their list: -1 with errno; `live`: read again when it
     *  grew between the two calls. */
    static ssize_t read_attribute_(int fd, const char * name, std::string & out, bool live) noexcept {
      const auto read = [fd, name](char * to, size_t size) noexcept {
        return name == nullptr ? ::flistxattr(fd, to, size) : ::fgetxattr(fd, name, to, size);
      };
      for (int tries = live ? 8 : 1;; --tries) {
        const ssize_t size = read(nullptr, 0);
        out.resize(size > 0 ? static_cast<size_t>(size) : 0);
        const ssize_t got = size <= 0 ? size : read(out.data(), out.size());
        if (got >= 0 || errno != ERANGE || tries == 1) [[likely]] {
          return got;
        }
      }
    }

#  endif
    /** `live`: one removed since it was listed is left out. */
    static bool copy_attributes_(int src, int dst, bool live) noexcept {
#  ifdef __APPLE__
      (void)live;
      return ::fcopyfile(src, dst, nullptr, COPYFILE_XATTR) == 0;
#  elif defined(__linux__)
      std::string names;
      const ssize_t listed = read_attribute_(src, nullptr, names, live);
      if (listed <= 0) [[likely]] {
        return listed == 0 || errno == ENOTSUP;
      }
      std::string value;
      for (const char *name = names.c_str(), *end = name + listed; name < end; name += ::strlen(name) + 1) {
        // The user's, and the ACL, whose mask the mode's group bits are. The rest is the system's to give.
        if (::strncmp(name, "user.", 5) != 0 && ::strncmp(name, "system.posix_acl_", 17) != 0) {
          continue;
        }
        const ssize_t got = read_attribute_(src, name, value, live);
        if (got < 0 && live && errno == ENODATA) {
          continue;
        }
        if (got < 0 || (::fsetxattr(dst, name, value.data(), static_cast<size_t>(got), 0) != 0 && errno != ENOTSUP))
          [[unlikely]] {
          return false;
        }
      }
      return true;
#  else
      (void)src;
      (void)dst;
      (void)live;
      return true;
#  endif
    }

#  ifdef __APPLE__
    static bool copy_hidden_(int dst, const struct stat & st) noexcept {
      struct stat made;
      return (st.st_flags & UF_HIDDEN) == 0 ||
        (::fstat(dst, &made) == 0 && ::fchflags(dst, made.st_flags | UF_HIDDEN) == 0);
    }

   public:
    /** The flags that keep an entry from being changed, renamed or removed. */
    static constexpr uint32_t LOCKS = UF_IMMUTABLE | UF_APPEND | SF_IMMUTABLE | SF_APPEND | SF_NOUNLINK;

   private:
#  endif
    const int toDir_;
    const char * const toName_;
    std::mutex linkedMu_;
    std::map<std::pair<dev_t, ino_t>, Linked> linked_;  // each path a copy that exists
    int root_ = -1;  // the copy's folder, which linked_'s paths are below
    PruneFolderId rootId_{};
  };

  /** The copy on its way, beside `to`, and two descriptors kept from the copying: all that its removal needs. */
  struct CloneTemp : NonCopyable {
    const int dir;
    char name[32] = "";
    CloneFd spare[2]{CloneFd(-1), CloneFd(-1)};

    explicit CloneTemp(int parent) noexcept : dir(parent) {}

    /** Takes a new name and the two descriptors; false with errno. */
    bool take() noexcept {
      snprintf(this->name, sizeof(this->name), ".fsh-%016llx.tmp", static_cast<unsigned long long>(fsh_temp_id()));
      return std::ranges::all_of(this->spare, [this](CloneFd & kept) {
        kept.fd = kept.fd < 0 ? ::fcntl(this->dir, F_DUPFD_CLOEXEC, 0) : kept.fd;
        return kept.fd >= 0;
      });
    }

    /** Removes the copy, named `at`, half-made or refused, whatever its modes and ACLs say. */
    void remove(const char * at) noexcept {
      this->give_();
      if (prune_unlink_leaf_(this->dir, at, true) || errno == ENOENT || ::unlinkat(this->dir, at, AT_REMOVEDIR) == 0) {
        return;
      }
      const PruneEntry entry{.path = at, .mtimeMs = 0, .size = 0, .nameOff = 0, .dirFd = this->dir};
      uint64_t bytes = 0;
      uint64_t newestMs = 0;
      prune_walk_tree_(entry, true, false, bytes, newestMs, true);
    }

    /** Renames the copy, done, to `to`, never over an entry there; false with errno, the copy still to remove. */
    bool place(const char * to) noexcept {
#  ifdef __APPLE__
      // The copy's own ACL may refuse the rename ("everyone deny delete", as a home's folders have): back after it.
      this->give_();
      const CloneFd made(::openat(this->dir, this->name, O_RDONLY | O_SYMLINK | O_CLOEXEC));
      const acl_t acl = made.fd < 0 ? nullptr : ::acl_get_fd_np(made.fd, ACL_TYPE_EXTENDED);
      if (acl != nullptr) [[unlikely]] {
        const bool placed = prune_drop_acl_(made.fd) && prune_rename_new_(this->dir, this->name, this->dir, to);
        const bool given = placed && ::acl_set_fd_np(made.fd, acl, ACL_TYPE_EXTENDED) == 0;
        const int error = errno;
        struct stat own;
        struct stat there;
        if (
          placed && !given && ::fstat(made.fd, &own) == 0 &&
          ::fstatat(this->dir, to, &there, AT_SYMLINK_NOFOLLOW) == 0 && clone_id_(own) == clone_id_(there)
        ) [[unlikely]] {
          this->remove(to);
        }
        ::acl_free(acl);
        errno = error;
        return given;
      }
#  endif
      return prune_rename_new_(this->dir, this->name, this->dir, to);
    }

   private:
    void give_() noexcept {
      this->spare[0].close();
      this->spare[1].close();
    }
  };

#  ifdef __APPLE__

  /** A tree copied by one clonefile(2): listed first, cloned, then put right. 10 times faster than a call per file on
   * any number of threads, as APFS takes those one at a time. */
  class CloneWhole {
   public:
    /** Makes `copy` that of the folder `from`; false, with nothing made, for a tree the walk must copy, or explain. */
    static bool run(const char * from, CloneTemp & copy) noexcept {
      const CloneFd src(::open(from, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
      CloneWhole whole;
      if (
        src.fd < 0 || !whole.list_(src.fd) ||
        ::fclonefileat(src.fd, copy.dir, copy.name, CLONE_ACL | CLONE_NOOWNERCOPY) != 0
      ) {
        return false;
      }
      if (!whole.unchanged_(src.fd) || !whole.repair_(copy)) [[unlikely]] {
        copy.remove(copy.name);
        return false;
      }
      return true;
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

    /** The call clones entry after entry, no snapshot: a folder as it was before the listing had no entry come, go or
     *  be replaced, so the listing holds for the clone. */
    bool unchanged_(int root) const noexcept {
      return std::ranges::all_of(this->folders_, [root](const Folder & folder) {
        struct stat now;
        return ::fstatat(root, dot_(folder.path), &now, AT_SYMLINK_NOFOLLOW) == 0 && clone_unchanged_(folder.st, now);
      });
    }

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
    bool repair_(const CloneTemp & copy) const noexcept {
      const CloneFd made(::openat(copy.dir, copy.name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
      const int root = made.fd;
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

  /** What `from` is, into `st`; an error code, 0 for a file, a link or a folder. */
  inline int clone_source_(const std::string & from, struct stat & st) noexcept {
    if (::lstat(from.c_str(), &st) != 0) {
      return errno;
    }
    return S_ISDIR(st.st_mode) || S_ISREG(st.st_mode) || S_ISLNK(st.st_mode) ? 0 : EINVAL;
  }

  /** Whether the folder takes a new entry, `isDir` a folder, and lets go of it again; false with errno. */
  inline bool clone_folder_takes_(int dir, bool isDir) noexcept {
#  ifdef __APPLE__
    // access(2)'s own bits, or those of an ACL and the flags: the two sets do not mix.
    return ::faccessat(dir, ".", (isDir ? _APPEND_OK : _WRITE_OK) | _EXECUTE_OK | _RMFILE_OK, AT_EACCESS) == 0;
#  else
    (void)isDir;
#    if defined(__linux__) && defined(SYS_statx) && defined(STATX_ATTR_APPEND)
    struct statx st;
    if (::syscall(SYS_statx, dir, "", AT_EMPTY_PATH, 0U, &st) == 0 && (st.stx_attributes & STATX_ATTR_APPEND) != 0)
      [[unlikely]] {
      errno = EPERM;
      return false;
    }
#    endif
    return ::faccessat(dir, ".", W_OK | X_OK, AT_EACCESS) == 0;
#  endif
  }

#  ifdef __APPLE__
  /** Whether what is made in the folder gets ACL entries from it, which one clone of a tree gives its root alone. */
  inline bool clone_hands_down_(int dir) noexcept {
    const acl_t acl = ::acl_get_fd_np(dir, ACL_TYPE_EXTENDED);
    bool hands = acl == nullptr && errno != ENOENT;
    acl_entry_t entry;
    for (int at = ACL_FIRST_ENTRY; acl != nullptr && !hands && ::acl_get_entry(acl, at, &entry) == 0;
         at = ACL_NEXT_ENTRY) {
      acl_flagset_t flags;
      hands = ::acl_get_flagset_np(entry, &flags) != 0 || ::acl_get_flag_np(flags, ACL_ENTRY_FILE_INHERIT) != 0 ||
        ::acl_get_flag_np(flags, ACL_ENTRY_DIRECTORY_INHERIT) != 0;
    }
    ::acl_free(acl);
    return hands;
  }
#  endif

  /**
   * Copies `options.from` to `options.to`, which must not exist, its missing parent folders made. Nothing is left at
   * `to` or beside it unless `result.error` is 0.
   */
  inline void clone_tree_run(const CloneTreeOptions & options, ThreadPool & pool, CloneTreeResult & result) noexcept {
    const std::string & from = options.from;
    const std::string & to = options.to;
    struct stat st;
    if (const int error = clone_source_(from, st)) {
      result.fail(error, from);
      return;
    }
    const bool isDir = S_ISDIR(st.st_mode);
    struct stat there;
    const int taken = ::lstat(to.c_str(), &there) == 0 ? EEXIST : errno;
    if (taken != ENOENT && taken != ENOTDIR) {  // ENOTDIR: for the parent's open to name
      result.fail(taken, to);
      return;
    }
    if (isDir && clone_contains_(prune_target_path_(to), clone_id_(st))) {
      result.fail(EINVAL, to);
      return;
    }
    const size_t nameAt = to.rfind('/') + 1;
    PruneTarget parent;
    // Asked first: the copy's own error would name `from`, and what could be made but not removed would stay.
    if (!parent.open(to.substr(0, nameAt)) || !clone_folder_takes_(parent.fd, isDir)) {
      result.fail(errno, to);
      return;
    }
    CloneTemp copy(parent.fd);
    bool whole = false;
#  ifdef __APPLE__
    whole = isDir && options.sharing != CloneSharing::NEVER && options.exclude.empty() &&
      !clone_hands_down_(parent.fd) && copy.take() && CloneWhole::run(from.c_str(), copy);
#  endif
    for (int tries = 0; !whole && tries < 8; ++tries) {
      result.error = 0;
      if (!copy.take()) [[unlikely]] {
        result.fail(errno, to);
        return;
      }
      CloneWalk(options, result, copy.dir, copy.name).run(st, pool);
      // EEXIST on `from` itself: an entry of the name taken was there, and is not this call's to remove.
      if (result.error != UV_EEXIST || result.path != from) [[likely]] {
        break;
      }
    }
    if (!result.failed() && !copy.place(to.c_str() + nameAt)) [[unlikely]] {
      result.fail(errno, to);
    }
    if (result.failed() && (result.error != UV_EEXIST || result.path != from)) {
      copy.remove(copy.name);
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

  /** Whether the open `file` is still what `was` read; false with an error. */
  inline bool clone_unchanged_(const BY_HANDLE_FILE_INFORMATION & was, HANDLE file) noexcept {
    BY_HANDLE_FILE_INFORMATION now;
    if (
      ::GetFileInformationByHandle(file, &now) && now.nFileIndexLow == was.nFileIndexLow &&
      now.nFileIndexHigh == was.nFileIndexHigh && now.nFileSizeLow == was.nFileSizeLow &&
      now.nFileSizeHigh == was.nFileSizeHigh && ::CompareFileTime(&now.ftLastWriteTime, &was.ftLastWriteTime) == 0
    ) [[likely]] {
      return true;
    }
    ::SetLastError(ERROR_SHARING_VIOLATION);
    return false;
  }

  /** Whether opening an entry of the source failed as it is gone. */
  inline bool clone_gone_(DWORD error) noexcept {
    return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
  }

  /** A folder of the walk, its source held open until all below it is done. */
  struct CloneFolder : NonCopyable {
    CloneFolder * const parent;  // null: the root
    const std::wstring path;  // below the root, each name after a backslash; "" for itself
    HANDLE src = INVALID_HANDLE_VALUE;
    FILE_BASIC_INFO info{};
    bool leftOut = false;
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
      const CloneTreeOptions & request,
      CloneTreeResult & outcome,
      std::wstring fromPath,
      std::wstring toPath,
      bool byHandle
    ) noexcept :
      CloneState{.options = request, .result = outcome, .crew = nullptr},
      from_(std::move(fromPath)),
      to_(std::move(toPath)),
      byHandle_(byHandle) {}

    /** Copies `from`, of these attributes and reparse tag, to the new path. */
    void run(DWORD attributes, DWORD tag, ThreadPool & pool) noexcept {
      if (is_link(attributes, tag) || (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
        this->leaf_(std::wstring(), attributes, tag, false);
        return;
      }
      this->crew = new CloneCrew(pool, *this);
      this->crew->run({new CloneFolder(nullptr, std::wstring())});
    }

    /** Copies the folder's own entries, offers the crew the folders among them, and settles those all done. */
    void visit(CloneFolder * folder, int thread) noexcept;

    void settle_folder(const CloneFolder & folder) noexcept {
      if (!folder.leftOut && !settle_(this->to_ + folder.path, folder.info)) [[unlikely]] {
        this->result.fail(static_cast<int>(::GetLastError()), this->named_(folder.path));
      }
    }

    bool copy_folder(CloneFolder & folder) noexcept {
      const std::wstring path = this->source_(folder.path);
      folder.src = clone_open_(path, FILE_LIST_DIRECTORY | SYNCHRONIZE | FILE_READ_ATTRIBUTES, true);
      FILE_BASIC_INFO & info = folder.info;
      const bool mayGo = this->options.live && folder.parent != nullptr;
      if (
        folder.src == INVALID_HANDLE_VALUE ||
        !::GetFileInformationByHandleEx(folder.src, FileBasicInfo, &info, sizeof(info))
      ) [[unlikely]] {
        const DWORD error = ::GetLastError();
        folder.leftOut = mayGo && folder.src == INVALID_HANDLE_VALUE && clone_gone_(error);
        return folder.leftOut || this->result.fail(static_cast<int>(error), this->named_(folder.path));
      }
      // A file or a link put there since it was listed: the link itself was opened, which lists nothing.
      FILE_ATTRIBUTE_TAG_INFO tag;
      if (
        (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
        ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 &&
         (!::GetFileInformationByHandleEx(folder.src, FileAttributeTagInfo, &tag, sizeof(tag)) ||
          fsh_win_link_tag(tag.ReparseTag)))
      ) [[unlikely]] {
        folder.leftOut = mayGo;
        return mayGo ||
          this->result.fail(
            this->options.live ? ERROR_FILE_NOT_FOUND : ERROR_SHARING_VIOLATION, this->named_(folder.path)
          );
      }
      if (!::CreateDirectoryW((this->to_ + folder.path).c_str(), nullptr)) [[unlikely]] {
        return this->result.fail(static_cast<int>(::GetLastError()), this->named_(folder.path));
      }
      alignas(8) unsigned char buf[64 * 1024];
      for (FILE_INFO_BY_HANDLE_CLASS listing = FileFullDirectoryRestartInfo;; listing = FileFullDirectoryInfo) {
        if (!::GetFileInformationByHandleEx(folder.src, listing, buf, sizeof(buf))) {
          const DWORD error = ::GetLastError();
          // ERROR_FILE_NOT_FOUND: an empty folder on a file system that lists no . and ..
          if (error != ERROR_NO_MORE_FILES && (error != ERROR_FILE_NOT_FOUND || listing == FileFullDirectoryInfo))
            [[unlikely]] {
            return this->result.fail(static_cast<int>(error), this->named_(folder.path));
          }
          break;
        }
        for (size_t at = 0;;) {
          const auto * entry = reinterpret_cast<const FILE_FULL_DIR_INFO *>(buf + at);
          const std::wstring_view name(entry->FileName, entry->FileNameLength / sizeof(wchar_t));
          if (this->result.failed()) [[unlikely]] {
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
      return this->options.live ||
        (::GetFileInformationByHandleEx(folder.src, FileBasicInfo, &now, sizeof(now)) &&
         now.LastWriteTime.QuadPart == info.LastWriteTime.QuadPart &&
         now.ChangeTime.QuadPart == info.ChangeTime.QuadPart) ||
        this->result.fail(ERROR_SHARING_VIOLATION, this->named_(folder.path));
    }

    static bool is_link(DWORD attributes, DWORD tag) noexcept {
      return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fsh_win_link_tag(tag);
    }

   private:
    static constexpr DWORD PLAIN_SIZE_ =
      1024 * 1024;  // beyond, the copying is what costs, and the system's is made for it
    static constexpr DWORD TAG_SOCKET_ = 0x80000023;  // IO_REPARSE_TAG_AF_UNIX

    std::string named_(const std::wstring & path) const {
      std::string named = this->options.from;
      if (!path.empty() && (named.back() == '\\' || named.back() == '/')) {
        named.pop_back();
      }
      return named + count_narrow_(path.c_str(), static_cast<int>(path.size()));
    }

    /** The source of the entry at `path`: a drive's root keeps its backslash, which names the folder and not the
     * volume. */
    std::wstring source_(const std::wstring & path) const {
      return path.empty() || this->from_.back() != L'\\' ? this->from_ + path
                                                         : this->from_.substr(0, this->from_.size() - 1) + path;
    }

    bool entry_(CloneFolder & folder, std::wstring_view name, DWORD attributes, DWORD tag) noexcept {
      if (this->excluded(count_narrow_(name.data(), static_cast<int>(name.size())).c_str())) {
        return true;
      }
      std::wstring path = folder.path + L"\\";
      path += name;
      if (!is_link(attributes, tag) && (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        folder.unsettled.fetch_add(1, std::memory_order_relaxed);
        CloneFolder * inner[] = {new CloneFolder(&folder, std::move(path))};
        this->crew->push(inner);
        return true;
      }
      return this->leaf_(path, attributes, tag, true);
    }

    /** Copies the file or link at `path`; `inTree` false: `from` itself. */
    bool leaf_(const std::wstring & path, DWORD attributes, DWORD tag, bool inTree) noexcept {
      if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && tag == TAG_SOCKET_) {
        if (!inTree) {
          return this->result.fail(ERROR_INVALID_PARAMETER, this->options.from);
        }
        this->result.skip(this->named_(path));
        return true;
      }
      const std::wstring src = this->source_(path);
      const std::wstring dst = this->to_ + path;
      const bool link = is_link(attributes, tag);
      const bool ok = link ? copy_link_(src, dst, (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
                           : this->copy_file_(src, dst, inTree, inTree && this->is_plain_(attributes, tag));
      if (!ok && this->options.live && moved_(src, link)) [[unlikely]] {
        if (!inTree) {
          return this->result.fail(ERROR_FILE_NOT_FOUND, this->options.from);
        }
        ::DeleteFileW(dst.c_str());  // what was made of it
        return true;
      }
      return ok || this->result.fail(static_cast<int>(::GetLastError()), this->named_(path));
    }

    /** Whether the entry at `src` is gone, or no longer the link, or the file, it was; else false, the error kept. */
    static bool moved_(const std::wstring & src, bool link) noexcept {
      const DWORD error = ::GetLastError();
      const CloneHandle entry(clone_open_(src, FILE_READ_ATTRIBUTES));
      FILE_ATTRIBUTE_TAG_INFO now;
      bool moved = false;
      if (entry.h == INVALID_HANDLE_VALUE) {
        moved = clone_gone_(::GetLastError());
      } else if (::GetFileInformationByHandleEx(entry.h, FileAttributeTagInfo, &now, sizeof(now))) {
        const bool isLink = is_link(now.FileAttributes, now.ReparseTag);
        moved = isLink != link || (!link && (now.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0);
      }
      ::SetLastError(error);
      return moved;
    }

    /** Whether a file's content and attributes are all it holds, its streams apart; `eas`: its extended attributes. */
    bool is_plain_(DWORD attributes, DWORD eas) const noexcept {
      constexpr DWORD PLAIN = FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM |
        FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NORMAL | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;
      return this->byHandle_ && eas == 0 && (attributes & ~PLAIN) == 0;
    }

    bool copy_file_(const std::wstring & src, const std::wstring & dst, bool inTree, bool plain) noexcept {
      const CloneHandle file(clone_open_(src, plain ? GENERIC_READ : FILE_READ_ATTRIBUTES));
      BY_HANDLE_FILE_INFORMATION was;
      FILE_BASIC_INFO info;
      if (
        file.h == INVALID_HANDLE_VALUE || !::GetFileInformationByHandle(file.h, &was) ||
        !::GetFileInformationByHandleEx(file.h, FileBasicInfo, &info, sizeof(info))
      ) [[unlikely]] {
        return false;
      }
      // Held from the first name of a file until its copy exists, so that a second name finds it to link to.
      std::unique_lock linking(this->linkedMu_, std::defer_lock);
      const std::pair<DWORD, uint64_t> id{
        was.dwVolumeSerialNumber, (static_cast<uint64_t>(was.nFileIndexHigh) << 32) | was.nFileIndexLow
      };
      if (was.nNumberOfLinks > 1 && inTree) {
        linking.lock();
        const auto first = this->linked_.find(id);
        if (first != this->linked_.end() && ::CreateHardLinkW(dst.c_str(), first->second.c_str(), nullptr)) {
          return true;
        }
      }
      if (!this->copy_content_(src, dst, file.h, was, info, plain)) [[unlikely]] {
        return false;
      }
      if (linking.owns_lock()) {
        this->linked_.insert_or_assign(id, dst);
      }
      return true;
    }

    /** Copies the file open as `file`, which `was` and `info` read. */
    bool copy_content_(
      const std::wstring & src,
      const std::wstring & dst,
      HANDLE file,
      const BY_HANDLE_FILE_INFORMATION & was,
      const FILE_BASIC_INFO & info,
      bool plain
    ) noexcept {
      if (
        plain && this->is_plain_(was.dwFileAttributes, 0) && was.nFileSizeHigh == 0 &&
        was.nFileSizeLow <= PLAIN_SIZE_ && one_stream_(file)
      ) [[likely]] {
        return copy_plain_(file, dst, info, clone_most_(was.nFileSizeLow, this->options.live)) &&
          (this->options.live || clone_unchanged_(was, file));
      }
      // Its bytes, attributes, streams and last write; COPY_SYMLINK: a link put there meanwhile is not followed.
      if (!::CopyFileExW(
            src.c_str(), dst.c_str(), nullptr, nullptr, nullptr, COPY_FILE_FAIL_IF_EXISTS | COPY_FILE_COPY_SYMLINK
          )) [[unlikely]] {
        return false;
      }
      if (!this->options.live) {
        const CloneHandle copied(clone_open_(src, FILE_READ_ATTRIBUTES));
        if (!clone_unchanged_(was, copied.h)) [[unlikely]] {
          return false;
        }
      }
      return settle_(dst, info);  // the access time, which the call gives anew
    }

    static bool one_stream_(HANDLE file) noexcept {
      alignas(8) unsigned char data[1024];  // a second stream that does not fit fails the call
      return ::GetFileInformationByHandleEx(file, FileStreamInfo, data, sizeof(data)) &&
        reinterpret_cast<const FILE_STREAM_INFO *>(data)->NextEntryOffset == 0;
    }

    /** By one handle on each file: CopyFileExW, which opens both by name again and asks more of them, took 1.2 to 2.8
     *  times as long on 2,000 files of 2 kB, one thread or four. */
    static bool copy_plain_(HANDLE src, const std::wstring & dst, const FILE_BASIC_INFO & info, int64_t left) noexcept {
      const CloneHandle made(
        ::CreateFileW(dst.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)
      );
      if (made.h == INVALID_HANDLE_VALUE) [[unlikely]] {
        return false;
      }
      char buf[64 * 1024];
      while (left > 0) {
        const DWORD most = static_cast<DWORD>(std::min<int64_t>(left, sizeof(buf)));
        DWORD got = 0;
        if (!::ReadFile(src, buf, most, &got, nullptr)) [[unlikely]] {
          return false;
        }
        if (got == 0) {
          break;
        }
        DWORD put = 0;
        if (!::WriteFile(made.h, buf, got, &put, nullptr)) [[unlikely]] {
          return false;
        }
        left -= got;
      }
      return settle_(made.h, info);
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
        // Without the privilege links need, developer mode allows them when asked so; a Windows before that mode
        // refuses the asking, and libuv then asks no more either.
        constexpr DWORD UNPRIVILEGED = 2;
        const DWORD kind = isDir ? SYMBOLIC_LINK_FLAG_DIRECTORY : 0;
        return (::CreateSymbolicLinkW(dst.c_str(), text.c_str(), kind | UNPRIVILEGED) ||
                (::GetLastError() == ERROR_INVALID_PARAMETER &&
                 ::CreateSymbolicLinkW(dst.c_str(), text.c_str(), kind))) &&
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

    /** Gives an entry, done, the attributes and times of its source. */
    static bool settle_(const std::wstring & path, const FILE_BASIC_INFO & source) noexcept {
      const CloneHandle made(clone_open_(path, FILE_WRITE_ATTRIBUTES));
      return made.h != INVALID_HANDLE_VALUE && settle_(made.h, source);
    }

    static bool settle_(HANDLE made, const FILE_BASIC_INFO & source) noexcept {
      constexpr DWORD KEPT = FILE_ATTRIBUTE_READONLY | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM |
        FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;
      FILE_BASIC_INFO info = source;
      info.ChangeTime.QuadPart = 0;  // 0: left as it is
      const DWORD kept = source.FileAttributes & KEPT;
      info.FileAttributes = kept != 0 ? kept : FILE_ATTRIBUTE_NORMAL;  // 0 would leave the archive bit a new file has
      return ::SetFileInformationByHandle(made, FileBasicInfo, &info, sizeof(info));
    }

    const std::wstring from_;
    const std::wstring to_;
    const bool byHandle_;  // copy_plain_ may stand in for CopyFileExW on the copy's volume
    std::mutex linkedMu_;
    std::map<std::pair<DWORD, uint64_t>, std::wstring> linked_;  // files of several names: the first one's copy
  };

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
    // The \\?\ form whatever the length: what is below may be longer.
    const std::wstring fromPath = fsh_win_file_path(from, 0);
    const std::wstring toPath = fsh_win_file_path(to, 0);
    FILE_BASIC_INFO source;
    FILE_ATTRIBUTE_TAG_INFO tag{.FileAttributes = 0, .ReparseTag = 0};
    {
      const CloneHandle entry(clone_open_(fromPath, FILE_READ_ATTRIBUTES));
      if (
        entry.h == INVALID_HANDLE_VALUE ||
        !::GetFileInformationByHandleEx(entry.h, FileBasicInfo, &source, sizeof(source)) ||
        ((source.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 &&
         !::GetFileInformationByHandleEx(entry.h, FileAttributeTagInfo, &tag, sizeof(tag)))
      ) {
        result.fail(static_cast<int>(::GetLastError()), from);
        return;
      }
    }
    if (::GetFileAttributesW(toPath.c_str()) != INVALID_FILE_ATTRIBUTES) {
      result.fail(ERROR_ALREADY_EXISTS, to);
      return;
    }
    const bool isDir = (source.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    const bool isLink = CloneWalk::is_link(source.FileAttributes, tag.ReparseTag);
    PruneFolderId id;
    if (
      isDir && !isLink && prune_root_identity_(from, id.first, id.second) && clone_contains_(prune_target_path_(to), id)
    ) {
      result.fail(ERROR_INVALID_PARAMETER, to);
      return;
    }
    const std::string parentPath = to.substr(0, to.find_last_of("\\/") + 1);
    PruneTarget parent;
    if (!parent.open(parentPath)) {
      result.fail(static_cast<int>(::GetLastError()), to);
      return;
    }
    // Windows does not tell whether a copy shares its blocks: what cannot be promised is refused.
    const bool sharesBlocks = clone_volume_shares_(fsh_win_file_path(parentPath, 0));
    if (options.sharing == CloneSharing::REQUIRED || (options.sharing == CloneSharing::NEVER && sharesBlocks)) {
      result.fail(ERROR_NOT_SUPPORTED, from);
      return;
    }
    // A share may refuse bytes it took, a full disk for one, after the write returned: the system's copy has its say.
    char real[FSH_MAX_PATH];
    bool parentIsDir;
    const bool remote = path_resolve::resolve_tolerant(parentPath.c_str(), real, parentIsDir) == 0 || real[0] == '\\';
    std::string copy;
    for (int tries = 0; tries < 8; ++tries) {
      char name[32];
      snprintf(name, sizeof(name), ".fsh-%016llx.tmp", static_cast<unsigned long long>(fsh_temp_id()));
      copy = parentPath + name;
      result.error = 0;
      CloneWalk(options, result, fromPath, fsh_win_file_path(copy, 0), !sharesBlocks && !remote)
        .run(source.FileAttributes, tag.ReparseTag, pool);
      // EEXIST on `from` itself: an entry of that name was there, and is not this call's to remove.
      if (result.error != UV_EEXIST || result.path != from) [[likely]] {
        break;
      }
    }
    const std::wstring copyPath = fsh_win_file_path(copy, 0);
    if (!result.failed() && !::MoveFileExW(copyPath.c_str(), toPath.c_str(), 0)) {
      result.fail(static_cast<int>(::GetLastError()), to);
    }
    if (!result.failed() || (result.error == UV_EEXIST && result.path == from)) [[likely]] {
      return;
    }
    if (isDir && !isLink) {
      uint64_t bytes = 0;
      uint64_t newestMs = 0;
      prune_walk_tree_(copy, true, false, bytes, newestMs);
    } else {
      prune_delete_(copyPath, isDir);
    }
  }

#endif  // _WIN32

  inline void CloneWalk::visit(CloneFolder * folder, int /*thread*/) noexcept {
    if (!this->result.failed()) [[likely]] {
      this->copy_folder(*folder);
    }
    // The last of a folder and the folders in it settles it: the times hold once nothing more is made in a folder, and
    // a mode without write access keeps nothing out of it.
    while (folder != nullptr && folder->unsettled.fetch_sub(1, std::memory_order_acq_rel) == 1) {
      if (!this->result.failed()) [[likely]] {
        this->settle_folder(*folder);
      }
      CloneFolder * const parent = folder->parent;
      delete folder;
      folder = parent;
    }
  }

}  // namespace fast_fs_hash

#endif
