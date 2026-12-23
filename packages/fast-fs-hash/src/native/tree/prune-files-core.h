/**
 * prune-files-core.h — portable, allocation-light directory pruner.
 *
 * Enumerates the direct regular files of a directory (or directories), groups
 * them into units, orders units newest-first by mtime, and deletes the surplus
 * per a retention policy (keep at most N, drop older than a cutoff, keep under a
 * byte budget — most-restrictive wins). Only regular files are ever candidates;
 * directories/symlinks are never touched and subdirs are never entered.
 *
 * `dirUnits` flips the candidate set to the direct SUBDIRECTORIES instead, each
 * evicted with its whole tree (see prune_walk_tree_) — for caches whose unit of
 * retention is a folder, e.g. node's compile cache, one directory per node build.
 * Counts then read as directories; `deletedBytes` still counts file bytes.
 *
 * Grouping: `groupSuffixes` names the suffixes that make several files one unit
 * (e.g. `.mjs` + `.mjs.map` + `.fsh` sharing a stem) — a unit's age is its
 * newest member and the whole unit prunes together. Empty ⇒ one file per unit.
 * The group key includes the directory, so equal basenames under different roots
 * are distinct units.
 *
 * Cheap no-op guard (the common "cache not full yet" call): before any stat/
 * sort/delete, bail when the directory holds fewer than `minEntries` entries —
 * on macOS that check is O(1) via getattrlist(ATTR_DIR_ENTRYCOUNT) (reused from
 * count-files-core.h), no enumeration at all. In count-only mode the guard
 * defaults to `maxCount + 1`, since nothing can exceed the budget below it.
 *
 * Entry types come from readdir's `d_type` (POSIX, lstat only on DT_UNKNOWN) or
 * WIN32_FIND_DATAW; mtime/size are read lazily — never on the guard-bail path.
 * Tolerant: unreadable roots contribute nothing; unlink failures (e.g. a
 * Windows in-use file) leave the file in place and count them in `errors`.
 *
 * `moveTo` renames the evicted into a folder instead (same volume, never over a name there).
 *
 * Eviction order: units sort newest-first for the retention policy, but deletion
 * runs oldest-first so a `maxDeletes` cap sheds the stalest files, not the freshest.
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_CORE_H
#define _FAST_FS_HASH_PRUNE_FILES_CORE_H

// Reuses CountFilesOptions, count_name_matches_, the Win32 widen/narrow helpers,
// and count_dir_entrycount_apple_ (the macOS O(1) entry count).
#include "io/FfshFile.h"
#include "io/bulk-dir-scan.h"  // IWYU pragma: keep
#include "io/path-resolve.h"
#include "lease/lease-registry.h"
#include "tree/count-files-core.h"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include <uv.h>

#ifndef _WIN32
#  include <cerrno>
#  include <cstdio>
#  include <dirent.h>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <sys/statvfs.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <sys/acl.h>
#endif
#ifdef __linux__
#  include <sys/syscall.h>
#  include <sys/sysmacros.h>
#endif

namespace fast_fs_hash {

  /** Parsed, JS-normalized prune policy (see the JS wrapper). */
  struct PruneOptions {
    std::vector<std::string> globs;  // candidate basename globs; empty = no glob filter
    std::vector<std::string> exts;  // candidate leading-dot extensions; empty = no ext filter
    std::vector<std::string> excludeGlobs;  // basename globs rejected outright; wins over `globs`
    std::vector<std::string> groupSuffixes;  // unit-defining suffixes; empty = one file per unit
    uint64_t maxCount;  // keep at most N newest units; 0 = disabled
    uint64_t olderThanMs;  // evict units whose newest mtime < this (unix ms); 0 = disabled
    uint64_t newerThanMs;  // PROTECT units whose newest mtime >= this (unix ms); 0 = disabled
    std::vector<std::string> keep;  // basenames never evicted (pins the whole unit); empty = none
    std::string leaseKey;  // process-global claim taken for the sweep; empty = no lease
    uint64_t leaseTtlNs;  // lease TTL in ns; 0 = no lease
    uint64_t stampCutoffMs;  // skip if the stamp is at/after this unix-ms; 0 = no interval gate
    std::string stampName;  // basename of the interval marker; empty = PRUNE_STAMP_NAME
    uint64_t maxTotalBytes;  // keep newest units until cumulative bytes would exceed; 0 = disabled
    uint64_t minFreeBytes;  // evict oldest until the volume has ≥ this many bytes free; 0 = disabled
    uint64_t maxDeletes;  // cap files deleted per call (bound latency); 0 = unlimited
    uint64_t minEntries;  // skip unless the dir holds ≥ this many entries; 0 = auto (maxCount+1 in count-only)
    bool dryRun;  // tally what would be deleted, delete nothing
    bool skipHidden;  // dot-prefixed names are not candidates (defaults ON in JS — deleting dotfiles is unrecoverable)
    bool removeAll;  // no retention: every candidate is evicted (the removeFiles{,Sync} entry point)
    bool dirUnits;  // candidates are direct SUBDIRECTORIES, each removed with its whole tree
    bool keepNewest;  // protect the newest unit from every budget (JS default true)
    bool listDeleted;  // fill PruneResult::deletedPaths
    std::string moveTo;  // absolute folder the evicted are renamed into instead of deleted; empty = delete
    bool listFailures;  // fill PruneResult::failures
  };

  /** An entry left in place, and libuv's code of the first error that kept it. */
  struct PruneFailure {
    std::string path;
    int code;
  };

  struct PruneResult {
    uint64_t scanned = 0;  // candidate files examined (0 when the guard skipped the scan)
    const char * error = nullptr;  // why `moveTo` was refused, nothing moved; the rest is then void
    uint64_t deleted = 0;  // files this call unlinked or moved (or, in dryRun, would); one already gone counts nowhere
    uint64_t deletedBytes = 0;  // sum of deleted files' sizes; returned to JS as a BigInt
    uint64_t errors = 0;  // files slated for deletion left in place (in-use / permission / name taken in moveTo)
    bool skipped = false;  // a lease or the interval gate said someone else already swept
    uint64_t kept = 0;  // candidate files deliberately retained (survivors + maxDeletes leftovers)
    std::vector<std::string> deletedPaths;  // under listDeleted: each one `deleted` counts, in delete order
    std::vector<PruneFailure> failures;  // under listFailures: each one `errors` counts, in the order met
  };

  /** What the system call that failed last failed by, as libuv's code. */
  inline int prune_last_error_() noexcept {
#ifdef _WIN32
    const int code = uv_translate_sys_error(static_cast<int>(::GetLastError()));
#else
    const int code = uv_translate_sys_error(errno);
#endif
    return code != 0 ? code : UV_EIO;
  }

  /** One candidate file. mtime/size are filled lazily (free from FindData on Win32). */
  struct PruneEntry {
    std::string path;  // full path: grouping, order, deletedPaths; Win32's stat and unlink (POSIX's go through dirFd)
    uint64_t mtimeMs;  // unix ms
    uint64_t size;  // bytes
    size_t nameOff;  // index in `path` where the basename begins (for suffix-strip grouping)
    int dirFd = -1;  // POSIX: its root's folder as opened for the listing: stat'd and removed through it
  };

  /** A folder as its volume and its id on it. */
  using PruneFolderId = std::pair<uint64_t, uint64_t>;

  /** Group key = the full path with the LONGEST matching `groupSuffixes` entry removed
   *  (so `.mjs.map` wins over `.map`); no match ⇒ the path is its own key. The directory
   *  is part of the key so equal basenames under different roots stay distinct units. */
  inline std::string prune_group_key_(
    const std::string & path, size_t nameOff, const std::vector<std::string> & suffixes
  ) {
    const size_t len = path.size();
    const size_t nameLen = len - nameOff;  // a suffix must fit inside the basename
    size_t best = 0;
    for (const auto & suffix : suffixes) {
      const size_t suffixLen = suffix.size();
      if (
        suffixLen > best && nameLen >= suffixLen &&
        memcmp(path.data() + (len - suffixLen), suffix.data(), suffixLen) == 0
      ) {
        best = suffixLen;
      }
    }
    return {path, 0, len - best};
  }

#ifndef _WIN32

  inline uint64_t prune_mtime_ms_(const struct stat & st) noexcept {
#  ifdef __APPLE__
    return (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000ULL) +
      (static_cast<uint64_t>(st.st_mtimespec.tv_nsec) / 1000000ULL);
#  else
    return (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000ULL) +
      (static_cast<uint64_t>(st.st_mtim.tv_nsec) / 1000000ULL);
#  endif
  }

  /** Gather candidate entries (names only — no mtime/size stat yet). `wantDirs` selects
   *  subdirectories instead of regular files; nothing else is ever a candidate. */
  inline void prune_enumerate_(
    const std::string & dir, int dirFd, const CountFilesOptions & filter, bool wantDirs, std::vector<PruneEntry> & out
  ) noexcept {
    const int listFd = dirFd < 0 ? -1 : ::fcntl(dirFd, F_DUPFD_CLOEXEC, 0);  // close-on-exec from the start
    DIR * dirStream = listFd < 0 ? nullptr : ::fdopendir(listFd);
    if (dirStream == nullptr) {
      if (listFd >= 0) {
        ::close(listFd);
      }
      return;
    }
    ::rewinddir(dirStream);  // the offset is dirFd's too: a bulk scan that gave up may have moved it
    struct dirent * entry;
    while ((entry = ::readdir(dirStream)) != nullptr) {
      const char * name = entry->d_name;
      if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
        continue;  // "." / ".."
      }
      if (filter.skipHidden && name[0] == '.') {
        continue;
      }
      int kind = 0;  // 2 = candidate, 1 = skip, 0 = ask lstat
#  ifdef DT_DIR
      const unsigned char wanted = wantDirs ? DT_DIR : DT_REG;  // an enum on Linux, an int macro on macOS
      if (entry->d_type != DT_UNKNOWN) {
        kind = entry->d_type == wanted ? 2 : 1;
      }
#  endif
      if (kind == 1) {
        continue;  // d_type already says "not the kind we want"
      }
      // Filter on the name before building the path: a rejected entry then costs
      // no allocation at all (the Win32 branch below is ordered the same way).
      if (!count_name_matches_(name, ::strlen(name), filter)) {
        continue;
      }
      if (kind == 0) {
        struct stat st;
        if (
          ::fstatat(dirFd, name, &st, AT_SYMLINK_NOFOLLOW) != 0 ||
          (wantDirs ? !S_ISDIR(st.st_mode) : !S_ISREG(st.st_mode))
        ) {
          continue;
        }
      }
      out.push_back(
        PruneEntry{.path = dir + "/" + name, .mtimeMs = 0, .size = 0, .nameOff = dir.size() + 1, .dirFd = dirFd}
      );
    }
    ::closedir(dirStream);
  }

#  ifdef __APPLE__
  /** Bulk variant of {@link prune_enumerate_}: getattrlistbulk hands back name,
   *  type, size AND mtime together, so this fills each entry completely and the
   *  caller can skip the per-file lstat pass entirely. False (caller falls back
   *  to readdir + stat) when the volume has no bulk support. */
  inline bool prune_enumerate_bulk_(
    const std::string & dir, int dirFd, const CountFilesOptions & filter, bool wantDirs, std::vector<PruneEntry> & out
  ) noexcept {
    if (dirFd < 0) {
      return true;  // a root that cannot be opened lists nothing, by either path
    }
    return fsh_bulk_scan_fd(dirFd, [&](const BulkDirEntry & entry) {
      if (entry.kind != (wantDirs ? 1 : 2)) {
        return;  // one kind only, same as the readdir path
      }
      if (filter.skipHidden && entry.name[0] == '.') {
        return;
      }
      if (!count_name_matches_(entry.name, entry.nameLen, filter)) {
        return;
      }
      out.push_back(
        PruneEntry{
          .path = dir + "/" + std::string(entry.name, entry.nameLen),
          .mtimeMs = entry.mtimeNs / 1000000ULL,
          .size = entry.size,
          .nameOff = dir.size() + 1,
          .dirFd = dirFd,
        }
      );
    });
  }
#  endif

  /** Fill mtime/size; false if the entry vanished or changed kind. A directory's `size` stays 0 and its mtime is its
   *  own: its tree's bytes and newest mtime are prune_walk_tree_'s. */
  inline bool prune_stat_entry_(PruneEntry & entry, bool wantDirs) noexcept {
    struct stat st;
    if (
      ::fstatat(entry.dirFd, entry.path.c_str() + entry.nameOff, &st, AT_SYMLINK_NOFOLLOW) != 0 ||
      (wantDirs ? !S_ISDIR(st.st_mode) : !S_ISREG(st.st_mode))
    ) {
      return false;
    }
    entry.size = wantDirs ? 0 : static_cast<uint64_t>(st.st_size);
    entry.mtimeMs = prune_mtime_ms_(st);
    return true;
  }

  /** 1 removed, 0 already gone (another sweep or the owner got there first), -1 failed. */
  inline int prune_unlink_(const PruneEntry & entry) noexcept {
    return ::unlinkat(entry.dirFd, entry.path.c_str() + entry.nameOff, 0) == 0 ? 1 : errno == ENOENT ? 0 : -1;
  }

  /** Whether someone else took the entry since the listing. */
  inline bool prune_entry_gone_(const PruneEntry & entry) noexcept {
    struct stat st;
    return ::fstatat(entry.dirFd, entry.path.c_str() + entry.nameOff, &st, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT;
  }

  /** `moveTo`'s folder, opened once as a root is; -1 until then. */
  struct PruneTarget {
    int fd = -1;
    PruneTarget() = default;
    PruneTarget(const PruneTarget &) = delete;
    PruneTarget & operator=(const PruneTarget &) = delete;
    ~PruneTarget() {
      if (this->fd >= 0) {
        ::close(this->fd);
      }
    }
    /** Opens `path`, made with its parents when missing, only to reach its names: it may be one that cannot be read. */
    bool open(const std::string & path) noexcept {
#  ifdef O_SEARCH
      constexpr int flags = O_SEARCH | O_DIRECTORY | O_CLOEXEC;
#  else
      constexpr int flags = O_PATH | O_DIRECTORY | O_CLOEXEC;
#  endif
      this->fd = ::open(path.c_str(), flags);
      if (this->fd < 0 && errno == ENOENT && FfshFile::make_dirs(path.c_str())) {
        this->fd = ::open(path.c_str(), flags);
      }
      return this->fd >= 0;
    }
    /** Whether it holds the name of `entry`. */
    bool holds(const PruneEntry & entry) const noexcept {
      struct stat st;
      return ::fstatat(this->fd, entry.path.c_str() + entry.nameOff, &st, AT_SYMLINK_NOFOLLOW) == 0;
    }
  };

  /** Renames where the system refuses a taken name: 1 done, 0 failed with errno, -1 no such call or file system. */
  inline int prune_rename_excl_(int fromDir, const char * from, int toDir, const char * to) noexcept {
#  if defined(__APPLE__)
    const bool moved = ::renameatx_np(fromDir, from, toDir, to, RENAME_EXCL) == 0;
#  elif defined(__linux__) && defined(SYS_renameat2)
    constexpr unsigned int noReplace = 1;  // RENAME_NOREPLACE: older C libraries declare neither it nor renameat2
    const bool moved = ::syscall(SYS_renameat2, fromDir, from, toDir, to, noReplace) == 0;
#  else
    const bool moved = false;
    errno = ENOSYS;
#  endif
    if (moved) [[likely]] {
      return 1;
    }
    // FreeBSD, an old kernel, a seccomp filter's EPERM; FAT, NFS.
    return errno == ENOSYS || errno == EINVAL || errno == ENOTSUP || errno == EPERM ? -1 : 0;
  }

  /** Gives a finished copy under a name of the caller's own its last one, never over a file there; false with errno. */
  inline bool prune_rename_new_(int fromDir, const char * from, int toDir, const char * to) noexcept {
    if (const int done = prune_rename_excl_(fromDir, from, toDir, to); done >= 0) [[likely]] {
      return done == 1;
    }
    if (::linkat(fromDir, from, toDir, to, 0) == 0) {  // complete at once, as a name made first would not be
      ::unlinkat(fromDir, from, 0);
      return true;
    }
    if (errno == EEXIST) {
      return false;
    }
    // A folder, or no hard links (FAT): a look, then a plain rename, which replaces what is put there between the two.
    struct stat st;
    if (::fstatat(toDir, to, &st, AT_SYMLINK_NOFOLLOW) == 0) {
      errno = EEXIST;
      return false;
    }
    return errno == ENOENT && ::renameat(fromDir, from, toDir, to) == 0;
  }

  /** Renames over an empty entry made there first, so never over another's, and in one step for who saves or moves
   *  `from` meanwhile; false with errno. */
  inline bool prune_rename_claimed_(int fromDir, const char * from, int toDir, const char * to) noexcept {
    struct stat st;
    if (::fstatat(fromDir, from, &st, AT_SYMLINK_NOFOLLOW) != 0) {
      return false;
    }
    const bool folder = S_ISDIR(st.st_mode);
    const int made =
      folder ? ::mkdirat(toDir, to, 0700) : ::openat(toDir, to, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (made < 0) {
      return false;
    }
    if (!folder) {
      ::close(made);
    }
    if (::renameat(fromDir, from, toDir, to) == 0) [[likely]] {
      return true;
    }
    const int error = errno;
    ::unlinkat(toDir, to, folder ? AT_REMOVEDIR : 0);
    errno = error;
    return false;
  }

  /** Renames the entry into `target` under its own name, never over one there: 1 moved, 0 already gone, -1 failed, with
   *  errno. */
  inline int prune_move_(const PruneEntry & entry, const PruneTarget & target) noexcept {
    const char * const name = entry.path.c_str() + entry.nameOff;
    const int done = prune_rename_excl_(entry.dirFd, name, target.fd, name);
    if (done == 1 || (done < 0 && prune_rename_claimed_(entry.dirFd, name, target.fd, name))) [[likely]] {
      return 1;
    }
    const int error = errno;
    const bool gone =
      prune_entry_gone_(entry);  // not the rename's ENOENT: a target folder removed meanwhile gives it too
    errno = error;
    return gone ? 0 : -1;
  }

  /** Each root's folder, opened once for the run: a folder replaced after the listing never has a file of the same
   *  name removed in its place. -1 for one that cannot be opened. */
  struct PruneRootFds {
    std::vector<int> fds;
    explicit PruneRootFds(const std::vector<std::string> & roots) {
      this->fds.reserve(roots.size());
      for (const auto & root : roots) {
        this->fds.push_back(::open(root.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC));
      }
    }
    PruneRootFds(const PruneRootFds &) = delete;
    PruneRootFds & operator=(const PruneRootFds &) = delete;
    ~PruneRootFds() {
      for (const int fd : this->fds) {
        if (fd >= 0) {
          ::close(fd);
        }
      }
    }
  };

  /** The file system a directory lives on: its device, and whether it is a mount root; and its mtime. */
  struct PruneFsId {
    uint64_t dev;
    bool mountRoot;
    uint64_t mtimeMs;
  };

#  if defined(__linux__) && defined(SYS_statx) && defined(STATX_BASIC_STATS)
#    ifndef STATX_ATTR_MOUNT_ROOT
#      define STATX_ATTR_MOUNT_ROOT 0x00002000
#    endif
#  endif

  /**
   * {@link PruneFsId} of `name` under the directory fd `dirFd`, or of `dirFd` itself for "". Linux 5.8+ marks every
   * mount root, a bind mount of the same file system included; elsewhere only a different device shows a mount.
   */
  inline bool prune_fs_id_(int dirFd, const char * name, PruneFsId & out) noexcept {
#  if defined(__linux__) && defined(SYS_statx) && defined(STATX_BASIC_STATS)
    struct statx statxBuf;
    if (
      ::syscall(SYS_statx, dirFd, name, name[0] == '\0' ? AT_EMPTY_PATH : 0, STATX_TYPE | STATX_MTIME, &statxBuf) == 0
    ) {
      out.dev = makedev(statxBuf.stx_dev_major, statxBuf.stx_dev_minor);
      out.mountRoot = (statxBuf.stx_attributes_mask & statxBuf.stx_attributes & STATX_ATTR_MOUNT_ROOT) != 0;
      out.mtimeMs =
        (static_cast<uint64_t>(statxBuf.stx_mtime.tv_sec) * 1000ULL) + (statxBuf.stx_mtime.tv_nsec / 1000000U);
      return true;
    }
    // No statx, as libuv falls back: an old kernel (ENOSYS), a seccomp filter (EPERM), a DVS export (EOPNOTSUPP), or
    // EINVAL.
    if (errno != ENOSYS && errno != EPERM && errno != EOPNOTSUPP && errno != EINVAL) {
      return false;
    }
#  endif
    struct stat st;
    if ((name[0] == '\0' ? ::fstat(dirFd, &st) : ::fstatat(dirFd, name, &st, 0)) != 0) {
      return false;
    }
    out.dev = static_cast<uint64_t>(st.st_dev);
    out.mountRoot = false;
    out.mtimeMs = prune_mtime_ms_(st);
    return true;
  }

  /** 1 directory, 2 regular file, 3 anything else, 0 unknown (the file system gave no type). */
  inline int prune_dirent_kind_(unsigned char type) noexcept {
    switch (type) {
      case DT_DIR: return 1;
      case DT_REG: return 2;
      case DT_UNKNOWN: return 0;
      default: return 3;
    }
  }

#  ifdef __APPLE__
  /** Empties the ACL of the open entry. */
  inline bool prune_drop_acl_(int fd) noexcept {
    const acl_t none = ::acl_init(0);
    const bool dropped = none != nullptr && ::acl_set_fd_np(fd, none, ACL_TYPE_EXTENDED) == 0;
    ::acl_free(none);
    return dropped;
  }
#  endif

  /** Removes an entry that is no folder, with `unlock` whatever its own ACL says; false with errno. */
  inline bool prune_unlink_leaf_(int dirFd, const char * name, bool unlock) noexcept {
    if (::unlinkat(dirFd, name, 0) == 0) [[likely]] {
      return true;
    }
#  ifdef __APPLE__
    if (unlock && errno == EACCES) [[unlikely]] {
      const int fd = ::openat(dirFd, name, O_RDONLY | O_SYMLINK | O_CLOEXEC);
      prune_drop_acl_(fd);
      ::close(fd);
      return ::unlinkat(dirFd, name, 0) == 0;
    }
#  endif
    (void)unlock;
    return false;
  }

  /** A non-directory to delete, with the bytes its removal frees (0 unless a regular file). */
  struct PruneLeaf {
    std::string name;
    uint64_t size;
  };

  /**
   * Read all of directory `fd` (POSIX leaves a listing unspecified once entries go): subdirectories into `subdirs`,
   * the newest file or subdirectory mtime the listing gives into `newestMs`, regular-file bytes into `bytes` when
   * `measure`, else the rest into `leaves`. False if unreadable; `error` turns from 0 to that of an entry it could not
   * type (not one already gone), EBUSY for a mount point; `vetted`: the listing showed mounts.
   */
  inline bool prune_list_dir_(
    int fd,
    bool measure,
    std::vector<std::string> & subdirs,
    std::vector<PruneLeaf> & leaves,
    uint64_t & bytes,
    uint64_t & newestMs,
    int & error,
    bool & vetted
  ) noexcept {
    vetted = false;
    uint64_t seen = 0;
    uint64_t newest = 0;
    const auto add =
      [&](const char * name, size_t len, int kind, bool sized, uint64_t size, uint64_t mtimeMs) noexcept {
        if (name[0] == '.' && (len == 1 || (len == 2 && name[1] == '.'))) {
          return;
        }
        if (kind == 0 || (kind == 2 && !sized)) {
          struct stat st;
          if (::fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno != ENOENT) {  // else removed since listed (another sweep): nothing left to count or delete
              error = errno;
            }
            return;
          }
          kind = S_ISDIR(st.st_mode) ? 1 : S_ISREG(st.st_mode) ? 2 : 3;
          size = kind == 2 ? static_cast<uint64_t>(st.st_size) : 0;
          mtimeMs = prune_mtime_ms_(st);
        }
        if (kind != 3 && mtimeMs > newest) {
          newest = mtimeMs;
        }
        if (kind == 1) {
          subdirs.emplace_back(name, len);
        } else if (!measure) {
          leaves.push_back(PruneLeaf{.name = std::string(name, len), .size = kind == 2 ? size : 0});
        } else if (kind == 2) {
          seen += size;
        }
      };

#  ifdef __APPLE__
    // Kind, size and mount status together, so no entry, nor any subdirectory opened later, needs a stat.
    if (fsh_bulk_scan_fd(fd, [&](const BulkDirEntry & entry) {
          if (entry.mountPoint) {
            error = EBUSY;
          } else {
            add(entry.name, entry.nameLen, entry.kind, true, entry.size, entry.mtimeNs / 1000000U);
          }
        })) {
      bytes += seen;
      newestMs = newest > newestMs ? newest : newestMs;
      vetted = true;
      return true;
    }
    subdirs.clear();  // a volume without bulk support: start over through readdir
    leaves.clear();
    seen = 0;
    newest = 0;
    error = 0;
#  elif defined(__linux__) || defined(__FreeBSD__)
    // Records read straight off the fd: a DIR stream over it would cost a dup, an fstat and an fcntl per directory.
    alignas(8) char buf[32 * 1024];
#    ifdef __FreeBSD__
    off_t base = 0;
#    endif
    for (;;) {
#    ifdef __linux__
      const long n = ::syscall(SYS_getdents64, fd, buf, sizeof(buf));
#    else
      const ssize_t n = ::getdirentries(fd, buf, sizeof(buf), &base);
#    endif
      if (n < 0) {
        if (errno == EINTR) {
          continue;
        }
        if (errno == ENOENT) {
          break;  // Linux: the folder was removed since its open (another sweep): nothing left to list
        }
        return false;
      }
      if (n == 0) {
        break;
      }
      for (long off = 0; off < static_cast<long>(n);) {
#    ifdef __linux__
        // struct linux_dirent64: d_ino (8), d_off (8), d_reclen (2), d_type (1), then the NUL-terminated name.
        const char * rec = buf + off;
        uint16_t reclen;
        memcpy(&reclen, rec + 16, sizeof(reclen));
        const char * name = rec + 19;
        add(name, ::strlen(name), prune_dirent_kind_(static_cast<unsigned char>(rec[18])), false, 0, 0);
#    else
        const struct dirent * d = reinterpret_cast<const struct dirent *>(buf + off);
        const uint16_t reclen = d->d_reclen;
        if (d->d_fileno != 0) {  // 0 marks a deleted slot, which readdir skips too
          add(d->d_name, d->d_namlen, prune_dirent_kind_(d->d_type), false, 0, 0);
        }
#    endif
        off += reclen;
      }
    }
    bytes += seen;
    newestMs = newest > newestMs ? newest : newestMs;
    return true;
#  endif

#  if !defined(__linux__) && !defined(__FreeBSD__)
    const int dupFd = ::fcntl(fd, F_DUPFD_CLOEXEC, 0);  // closedir closes its fd, and the caller still needs this one
    DIR * dirStream = dupFd < 0 ? nullptr : ::fdopendir(dupFd);
    if (dirStream == nullptr) {
      if (dupFd >= 0) {
        ::close(dupFd);
      }
      return false;
    }
    ::rewinddir(dirStream);  // the dup shares the offset a failed bulk scan moved
    struct dirent * entry;
    while ((entry = ::readdir(dirStream)) != nullptr) {
      add(entry->d_name, ::strlen(entry->d_name), prune_dirent_kind_(entry->d_type), false, 0, 0);
    }
    ::closedir(dirStream);
    bytes += seen;
    newestMs = newest > newestMs ? newest : newestMs;
    return true;
#  endif
  }

  /**
   * Sum the unit's regular-file bytes and raise `newestMs` to its newest folder or file mtime; with `remove` and not
   * `dryRun`, delete it (bytes counted once unlinked): 1 removed or read whole, 0 already taken, -1 part failed,
   * with the errno of the first failure.
   * `unlock` lifts the modes and ACLs that refuse the deletion, for a tree the caller itself made. It opens from its
   * root's folder fd, each folder below from its parent's, O_NOFOLLOW: a symlink (even swapped in midway) never
   * followed, another file system never entered. Two descriptors are enough for any depth.
   */
  inline int prune_walk_tree_(
    const PruneEntry & unit, bool remove, bool dryRun, uint64_t & bytes, uint64_t & newestMs, bool unlock = false
  ) noexcept {
    const bool willDelete = remove && !dryRun;
    const char * const unitName = unit.path.c_str() + unit.nameOff;

    struct Frame {
      int fd;  // -1: given back, `id` the folder to find again
      std::vector<std::string> subdirs;
      size_t next;
      bool ok;
      bool vetted;  // its listing already left out the mount points among `subdirs`
      PruneFolderId id;
    };
    std::vector<Frame> stack;
    std::vector<PruneLeaf> leaves;
    PruneFsId home{.dev = 0, .mountRoot = false, .mtimeMs = 0};
    int first = 0;
    const auto failed = [&first](int error) noexcept {
      first = first == 0 ? error : first;
    };

    // Opens a folder. At the descriptor limit the outermost folder held, the innermost apart, gives its own back.
    const auto open = [&](int dirFd, const char * name) noexcept -> int {
      for (int waited = 0;;) {
        const int fd = ::openat(dirFd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (fd >= 0 || (errno != EMFILE && errno != ENFILE)) [[likely]] {
          return fd;
        }
        const auto held = std::ranges::find_if(stack, [](const Frame & frame) {
          return frame.fd >= 0;
        });
        if (stack.end() - held > 1) {
          struct stat st;
          ::fstat(held->fd, &st);
          held->id = {static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
          ::close(held->fd);
          held->fd = -1;
        } else if (unlock && waited < 1000) {
          ++waited;
          ::usleep(1000);  // the process's other calls at the limit end soon, and give theirs back
        } else {
          return -1;
        }
      }
    };

    // Opens `name` under `dirFd` and pushes its frame, its leaves already deleted. False when it cannot be entered.
    const auto enter = [&](int dirFd, const char * name, bool vetted) noexcept -> bool {
      int fd = open(dirFd, name);
      if (unlock) [[unlikely]] {
        if (fd < 0 && errno == EACCES && ::fchmodat(dirFd, name, 0700, AT_SYMLINK_NOFOLLOW) == 0) {
          fd = open(dirFd, name);
        }
        if (fd >= 0) {
#  ifdef __APPLE__
          prune_drop_acl_(fd);
#  endif
          ::fchmod(fd, 0700);
        }
      }
      if (fd < 0) {
        if (errno == ENOENT) {
          return true;  // already gone: nothing to delete, nothing pushed
        }
        failed(errno);
        struct stat st;  // an unreadable directory's mtime still counts, as a bulk listing gives it; a mount's never
        if (
          ::fstatat(dirFd, name, &st, AT_SYMLINK_NOFOLLOW) == 0 &&
          // the device as stored: dev_t is signed on macOS, kept sign-extended in a uint64_t
          // NOLINTNEXTLINE(modernize-use-integer-sign-comparison)
          (stack.empty() || static_cast<uint64_t>(st.st_dev) == home.dev) && prune_mtime_ms_(st) > newestMs
        ) {
          newestMs = prune_mtime_ms_(st);
        }
        return false;
      }
      PruneFsId id{.dev = 0, .mountRoot = false, .mtimeMs = 0};
      // `..` of a mount root is the directory it is mounted on, so a unit that is itself a mount shows too.
      bool sameFs = vetted;
      if (!sameFs) {
        if (!prune_fs_id_(fd, "", id) || (stack.empty() && !prune_fs_id_(fd, "..", home))) {
          const bool gone = errno == ENOENT;  // removed since the open (another sweep): nothing left to delete
          if (!gone) {
            failed(errno);
          }
          ::close(fd);
          return gone;
        }
        sameFs = !id.mountRoot && id.dev == home.dev;
      }
      if (sameFs && id.mtimeMs > newestMs) {
        newestMs = id.mtimeMs;  // a vetted listing gave it already, from the parent's; a mount is not the tree's
      }
      Frame frame{.fd = fd, .subdirs = {}, .next = 0, .ok = true, .vetted = false, .id = {}};
      leaves.clear();
      int unlisted = 0;
      if (
        !sameFs || !prune_list_dir_(fd, !willDelete, frame.subdirs, leaves, bytes, newestMs, unlisted, frame.vetted)
      ) {
        failed(sameFs ? errno : EBUSY);
        ::close(fd);
        return false;
      }
      if (unlisted != 0) {
        failed(unlisted);
        frame.ok = false;
      }
      for (const PruneLeaf & leaf : leaves) {
        if (prune_unlink_leaf_(fd, leaf.name.c_str(), unlock)) [[likely]] {
          bytes += leaf.size;
        } else if (errno != ENOENT) {
          failed(errno);
          frame.ok = false;
        }
      }
      stack.push_back(std::move(frame));
      return true;
    };

    if (!enter(unit.dirFd, unitName, false)) {
      errno = first;
      return -1;
    }
    if (stack.empty()) {
      return 0;  // the unit itself was already gone
    }
    for (;;) {
      Frame & top = stack.back();
      if (top.next < top.subdirs.size()) {
        const size_t level = stack.size() - 1;
        const std::string & name = top.subdirs[top.next++];
        if (!enter(top.fd, name.c_str(), top.vetted)) {
          Frame & in = stack[level];  // `top` may have moved: enter grows the stack
          // With `unlock`, a link put there meanwhile, or an empty folder that cannot be opened, goes as it is.
          const char * const left = in.subdirs[in.next - 1].c_str();
          const bool removed =
            unlock && (::unlinkat(in.fd, left, 0) == 0 || ::unlinkat(in.fd, left, AT_REMOVEDIR) == 0);
          in.ok = in.ok && removed;
        }
        continue;
      }
      const bool ok = top.ok;
      int up = -1;
      if (stack.size() > 1 && stack[stack.size() - 2].fd < 0) [[unlikely]] {
        struct stat st;
        up = open(top.fd, "..");
        if (
          up < 0 || ::fstat(up, &st) != 0 ||
          stack[stack.size() - 2].id !=
            PruneFolderId{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)}
        ) [[unlikely]] {
          ::close(up);  // moved elsewhere meanwhile
          ::close(top.fd);
          failed(EBUSY);
          errno = first;
          return -1;
        }
      }
      ::close(top.fd);
      stack.pop_back();
      if (up >= 0) [[unlikely]] {
        stack.back().fd = up;
      }
      if (stack.empty()) {
        if (!ok) {
          errno = first;
          return -1;
        }
        return !willDelete || ::unlinkat(unit.dirFd, unitName, AT_REMOVEDIR) == 0 ? 1 : errno == ENOENT ? 0 : -1;
      }
      Frame & parent = stack.back();
      if (!ok) {
        parent.ok = false;
      } else if (
        willDelete && ::unlinkat(parent.fd, parent.subdirs[parent.next - 1].c_str(), AT_REMOVEDIR) != 0 &&
        errno != ENOENT
      ) {
        failed(errno);
        parent.ok = false;
      }
    }
  }

  /** mtime of the sweep stamp in unix-ms, or 0 when it does not exist / is unreadable. */
  inline uint64_t prune_stamp_read_(const std::string & path) noexcept {
    struct stat st;  // the entry itself: a symlink planted there is never followed
    return ::lstat(path.c_str(), &st) == 0 ? prune_mtime_ms_(st) : 0;
  }

  /** Create/refresh the stamp. Best-effort: a read-only directory just keeps sweeping. */
  inline void prune_stamp_write_(const std::string & path) noexcept {
    const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0644);  // never through a symlink
    if (fd < 0) {
      if (errno == ELOOP || errno == EMLINK) {  // EMLINK: FreeBSD's O_NOFOLLOW answer for a link
        ::utimensat(AT_FDCWD, path.c_str(), nullptr, AT_SYMLINK_NOFOLLOW);  // a link planted there is stamped itself
      }
      return;
    }
    ::futimens(fd, nullptr);  // both timestamps = now, from the kernel clock
    ::close(fd);
  }

  /** Free bytes on `path`'s filesystem (available to an unprivileged user). */
  inline bool prune_free_bytes_(const std::string & path, uint64_t & out) noexcept {
    struct statvfs fsStats;
    if (::statvfs(path.c_str(), &fsStats) != 0) {
      return false;
    }
    out = static_cast<uint64_t>(fsStats.f_bavail) * static_cast<uint64_t>(fsStats.f_frsize);
    return true;
  }

#else  // _WIN32

  /** Gather candidate entries with mtime/size filled (both free from FindData). `wantDirs`
   *  selects subdirectories instead of regular files; reparse points are neither. */
  inline void prune_enumerate_(
    const std::string & dir, const CountFilesOptions & filter, bool wantDirs, std::vector<PruneEntry> & out
  ) noexcept {
    std::wstring search = fsh_win_file_path(dir);
    if (search.empty()) {
      return;
    }
    search += L"\\*";
    WIN32_FIND_DATAW fd;
    HANDLE h = ::FindFirstFileW(search.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) {
      return;
    }
    do {
      const wchar_t * wname = fd.cFileName;
      if (wname[0] == L'.' && (wname[1] == L'\0' || (wname[1] == L'.' && wname[2] == L'\0'))) {
        continue;
      }
      if (filter.skipHidden && wname[0] == L'.') {
        continue;
      }
      // Never a reparse point (symlink/junction) either way: deleting through one
      // would reach outside the directory being pruned.
      if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
        continue;
      }
      if (((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != wantDirs) {
        continue;
      }
      int wlen = 0;
      while (wname[wlen]) {
        ++wlen;
      }
      const std::string name = count_narrow_(wname, wlen);
      if (!count_name_matches_(name.c_str(), name.size(), filter)) {
        continue;
      }
      ULARGE_INTEGER ft;
      ft.LowPart = fd.ftLastWriteTime.dwLowDateTime;
      ft.HighPart = fd.ftLastWriteTime.dwHighDateTime;
      PruneEntry pe;
      pe.path = dir + "\\" + name;  // as `search` joins it: deletedPaths reports it as path.join would
      pe.nameOff = dir.size() + 1;
      pe.size = wantDirs ? 0 : ((static_cast<uint64_t>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow);
      pe.mtimeMs = ft.QuadPart / 10000ULL - 11644473600000ULL;  // 100ns since 1601 → ms since 1970
      out.push_back(std::move(pe));
    } while (::FindNextFileW(h, &fd));
    ::FindClose(h);
  }

  /** Whether the last Win32 call failed because the entry is not there. */
  inline bool prune_gone_() noexcept {
    const DWORD e = ::GetLastError();
    return e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND;
  }

  /** Deletes the entry open as `h` (with DELETE access) at `w` when it is closed, a read-only one too, as POSIX
   *  unlink and rmdir ignore the mode: whether it is marked. */
  inline bool prune_dispose_(HANDLE h, const std::wstring & w) noexcept {
    FILE_DISPOSITION_INFO_EX ex{
      FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS |
      FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE
    };
    if (::SetFileInformationByHandle(h, FileDispositionInfoEx, &ex, sizeof(ex))) [[likely]] {
      return true;
    }
    const DWORD error = ::GetLastError();
    if (error != ERROR_INVALID_PARAMETER && error != ERROR_NOT_SUPPORTED && error != ERROR_INVALID_FUNCTION) {
      return false;
    }
    // Before Windows 10 1809, or a file system with no POSIX delete (FAT): read-only cleared by path, put back when
    // the plain flag fails.
    const DWORD attributes = ::GetFileAttributesW(w.c_str());
    const bool readOnly = attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_READONLY) != 0;
    if (readOnly && !::SetFileAttributesW(w.c_str(), attributes & ~static_cast<DWORD>(FILE_ATTRIBUTE_READONLY))) {
      return false;
    }
    FILE_DISPOSITION_INFO plain{TRUE};
    if (::SetFileInformationByHandle(h, FileDispositionInfo, &plain, sizeof(plain))) {
      return true;
    }
    if (readOnly) {
      ::SetFileAttributesW(w.c_str(), attributes);
    }
    return false;
  }

  /** Deletes `w` itself, a file or, `dirLink`, a link to a folder (a junction too), never through a link and never a
   *  plain folder, as unlink: 1 removed, 0 already gone (another sweep or the owner got there first), -1 failed. */
  inline int prune_delete_(const std::wstring & w, bool dirLink = false) noexcept {
    // Without BACKUP_SEMANTICS a folder does not open: a file swapped for one since its listing stays. DELETE alone:
    // the parent's FILE_DELETE_CHILD grants it, as it does unlink, whatever the entry's own ACL.
    const HANDLE h = ::CreateFileW(
      w.c_str(),
      DELETE | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | (dirLink ? FILE_FLAG_BACKUP_SEMANTICS : 0),
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return prune_gone_() ? 0 : -1;
    }
    FILE_BASIC_INFO kind;  // FAT answers no FileAttributeTagInfo
    const bool marked = (!dirLink ||
                         (::GetFileInformationByHandleEx(h, FileBasicInfo, &kind, sizeof(kind)) &&
                          (kind.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)) &&
      prune_dispose_(h, w);
    ::CloseHandle(h);
    return marked ? 1 : -1;
  }

  /** Whether folder `w`, refused by a sharing violation to a deleting open, is held by a handle with DELETE access
   *  (another deleting walk, which removes it): one that only refuses to share DELETE (a process's current folder, a
   *  scan) lets a read without DELETE through, and one that refuses to share reading lets none. */
  inline bool prune_held_by_delete_(const std::wstring & w) noexcept {
    if (::GetLastError() != ERROR_SHARING_VIOLATION) {
      return false;
    }
    // A data access each: an open asking attributes alone skips the share check.
    const auto opens = [&w](DWORD share) noexcept {
      const HANDLE h = ::CreateFileW(
        w.c_str(),
        FILE_LIST_DIRECTORY | SYNCHRONIZE,
        share,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr
      );
      if (h == INVALID_HANDLE_VALUE) {
        return false;
      }
      ::CloseHandle(h);
      return true;
    };
    // A probe that finds the unit gone, or delete pending (refused access the first open was granted), finds it as
    // the sweep holding it leaves it.
    if (opens(FILE_SHARE_READ | FILE_SHARE_WRITE)) {
      return false;
    }
    if (prune_gone_() || ::GetLastError() == ERROR_ACCESS_DENIED) {
      return true;
    }
    return ::GetLastError() == ERROR_SHARING_VIOLATION &&
      (opens(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE) || prune_gone_() ||
       ::GetLastError() == ERROR_ACCESS_DENIED);
  }

  /** 1 removed, 0 already gone, -1 failed. */
  inline int prune_unlink_(const PruneEntry & entry) noexcept {
    const std::wstring w = fsh_win_file_path(entry.path);
    return w.empty() ? -1 : prune_delete_(w);
  }

  /** Whether someone else took the entry since the listing. */
  inline bool prune_entry_gone_(const PruneEntry & entry) noexcept {
    return ::GetFileAttributesW(fsh_win_file_path(entry.path).c_str()) == INVALID_FILE_ATTRIBUTES && prune_gone_();
  }

  /** `moveTo`'s folder: entries are moved by path. */
  struct PruneTarget {
    std::string path;
    /** Takes `dir`, made with its parents when missing: a drive root exists, yet refuses to be made. */
    bool open(const std::string & dir) {
      this->path = dir;
      const DWORD attributes = ::GetFileAttributesW(fsh_win_file_path(dir).c_str());
      return (attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) ||
        FfshFile::make_dirs(dir.c_str());
    }
    /** Where `entry` goes in it. */
    std::wstring at(const PruneEntry & entry) const {
      return fsh_win_file_path(this->path + "\\" + entry.path.substr(entry.nameOff));
    }
    /** Whether it holds the name of `entry`. */
    bool holds(const PruneEntry & entry) const {
      return ::GetFileAttributesW(this->at(entry).c_str()) != INVALID_FILE_ATTRIBUTES;
    }
  };

  /** Renames as MoveFileExW with no flag, but shares no deleting open: of two that rename one entry at once only one
   *  opens it, where MoveFileExW lets both open it first and then rename it in turn. */
  inline bool prune_rename_alone_(const std::wstring & from, const std::wstring & to) noexcept {
    const HANDLE h = ::CreateFileW(
      from.c_str(),
      DELETE | SYNCHRONIZE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    const size_t nameBytes = to.size() * sizeof(wchar_t);
    const size_t size = sizeof(FILE_RENAME_INFO) + nameBytes;  // its one character of a name: the NUL
    std::vector<uint64_t> buf((size / sizeof(uint64_t)) + 1);
    auto * const info = reinterpret_cast<FILE_RENAME_INFO *>(buf.data());
    info->FileNameLength = static_cast<DWORD>(nameBytes);
    std::memcpy(info->FileName, to.c_str(), nameBytes);
    const bool moved = ::SetFileInformationByHandle(h, FileRenameInfo, info, static_cast<DWORD>(size)) != 0;
    const DWORD error = ::GetLastError();
    ::CloseHandle(h);
    ::SetLastError(error);
    return moved;
  }

  /** Renames the entry into `target` under its own name, never over one there and never as a copy to another volume:
   *  1 moved, 0 already gone or held by another deleting walk or move, which takes it, -1 failed. */
  inline int prune_move_(const PruneEntry & entry, const PruneTarget & target) noexcept {
    const std::wstring from = fsh_win_file_path(entry.path);
    const std::wstring to = target.at(entry);
    if (from.empty() || to.empty()) {
      return -1;
    }
    if (prune_rename_alone_(from, to)) [[likely]] {
      return 1;
    }
    const DWORD error = ::GetLastError();
    if (prune_held_by_delete_(from)) {
      return 0;
    }
    const bool gone =
      prune_entry_gone_(entry);  // not the rename's error: a target folder removed meanwhile gives it too
    ::SetLastError(error);
    return gone ? 0 : -1;
  }

  /** Win32 counterpart of the POSIX prune_walk_tree_, on handles: a reparse point is never entered, only removed as
   *  itself. A deleting walk holds each folder it is in open without FILE_SHARE_DELETE, so no folder on the path can be
   *  renamed or replaced by a link meanwhile; one that opens as a link or a file is neither entered nor removed. */
  inline int prune_walk_tree_(
    const std::string & path, bool remove, bool dryRun, uint64_t & bytes, uint64_t & newestMs
  ) noexcept {
    const bool willDelete = remove && !dryRun;

    struct Frame {
      std::wstring path;
      HANDLE h;
      std::vector<std::wstring> subdirs;
      size_t next;
      bool ok;
    };
    struct Leaf {
      std::wstring name;
      uint64_t size;
      bool dirLink;
    };
    alignas(8) unsigned char buf[64 * 1024];
    std::vector<Frame> stack;
    std::vector<Leaf> leaves;
    DWORD first = 0;  // the first failure's, the last error once -1 is returned
    const auto failed = [&first](DWORD error) noexcept {
      first = first == 0 ? error : first;
    };

    // Opens and lists `dir` whole, deletes its leaves and pushes its frame. False when it cannot be listed or is no
    // longer a folder.
    const auto enter = [&](std::wstring dir) noexcept -> bool {
      const HANDLE h = ::CreateFileW(
        dir.c_str(),
        FILE_LIST_DIRECTORY | SYNCHRONIZE | FILE_READ_ATTRIBUTES | (willDelete ? DELETE : 0),
        FILE_SHARE_READ | FILE_SHARE_WRITE | (willDelete ? 0 : FILE_SHARE_DELETE),
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr
      );
      if (h == INVALID_HANDLE_VALUE) {
        // Already gone, or the unit held by another deleting walk, which removes it: nothing pushed, counted nowhere.
        const DWORD error = ::GetLastError();
        if (prune_gone_() || (stack.empty() && willDelete && prune_held_by_delete_(dir))) {
          return true;
        }
        failed(error);
        return false;
      }
      FILE_BASIC_INFO kind;  // FAT answers no FileAttributeTagInfo
      if (
        !::GetFileInformationByHandleEx(h, FileBasicInfo, &kind, sizeof(kind)) ||
        (kind.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != FILE_ATTRIBUTE_DIRECTORY
      ) {
        failed(ERROR_SHARING_VIOLATION);
        ::CloseHandle(h);
        return false;
      }
      Frame frame{std::move(dir), h, {}, 0, true};
      leaves.clear();
      for (FILE_INFO_BY_HANDLE_CLASS listing = FileFullDirectoryRestartInfo;; listing = FileFullDirectoryInfo) {
        if (!::GetFileInformationByHandleEx(h, listing, buf, sizeof(buf))) {
          // ERROR_FILE_NOT_FOUND: an empty folder on a file system that lists no . and ..; else not listed whole: kept
          const DWORD error = ::GetLastError();
          frame.ok =
            error == ERROR_NO_MORE_FILES || (error == ERROR_FILE_NOT_FOUND && listing == FileFullDirectoryRestartInfo);
          if (!frame.ok) {
            failed(error);
          }
          break;
        }
        for (size_t at = 0;;) {
          const auto * e = reinterpret_cast<const FILE_FULL_DIR_INFO *>(buf + at);
          const std::wstring_view name(e->FileName, e->FileNameLength / sizeof(wchar_t));
          if (name != L"." && name != L"..") {
            const bool isDir = (e->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            const bool isReparse = (e->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
            const uint64_t size = isDir ? 0 : static_cast<uint64_t>(e->EndOfFile.QuadPart);
            if (!isReparse) {
              // 100ns since 1601 → ms since 1970
              const uint64_t mtimeMs = static_cast<uint64_t>(e->LastWriteTime.QuadPart) / 10000ULL - 11644473600000ULL;
              if (mtimeMs > newestMs) {
                newestMs = mtimeMs;
              }
            }
            if (isDir && !isReparse) {
              frame.subdirs.emplace_back(name);
            } else if (willDelete) {
              leaves.push_back(Leaf{std::wstring(name), size, isDir});
            } else {
              bytes += size;
            }
          }
          if (e->NextEntryOffset == 0) {
            break;
          }
          at += e->NextEntryOffset;
        }
      }
      for (const Leaf & leaf : leaves) {
        const int removed = prune_delete_(frame.path + L"\\" + leaf.name, leaf.dirLink);
        if (removed > 0) {
          bytes += leaf.size;
        } else if (removed < 0) {
          failed(::GetLastError());
          frame.ok = false;
        }
      }
      stack.push_back(std::move(frame));
      return true;
    };

    // Children are composed in wide form from the root: a root in the long form keeps each of them openable.
    std::wstring root = fsh_win_file_path(path, 0);
    if (root.empty() || !enter(std::move(root))) {
      ::SetLastError(first != 0 ? first : ERROR_INVALID_NAME);
      return -1;
    }
    if (stack.empty()) {
      return 0;  // the unit itself was already gone
    }
    for (;;) {
      Frame & top = stack.back();
      if (top.next < top.subdirs.size()) {
        const size_t level = stack.size() - 1;
        if (!enter(top.path + L"\\" + top.subdirs[top.next++])) {
          stack[level].ok = false;  // `top` may have moved: enter grows the stack
        }
        continue;
      }
      int removed = top.ok ? 1 : -1;
      if (removed > 0 && willDelete && !prune_dispose_(top.h, top.path)) {
        failed(::GetLastError());
        removed = -1;
      }
      ::CloseHandle(top.h);  // a disposed folder goes now
      stack.pop_back();
      if (stack.empty()) {
        ::SetLastError(first);
        return removed;
      }
      if (removed < 0) {
        stack.back().ok = false;
      }
    }
  }

  /** mtime of the sweep stamp in unix-ms, or 0 when it does not exist / is unreadable. */
  inline uint64_t prune_stamp_read_(const std::string & p) noexcept {
    std::wstring w = fsh_win_file_path(p);
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (w.empty() || !::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &fad)) {
      return 0;
    }
    ULARGE_INTEGER t;
    t.LowPart = fad.ftLastWriteTime.dwLowDateTime;
    t.HighPart = fad.ftLastWriteTime.dwHighDateTime;
    // FILETIME is 100ns ticks since 1601; 11644473600s to the unix epoch.
    return (t.QuadPart / 10000ULL) - 11644473600000ULL;
  }

  /** Create/refresh the stamp. Best-effort: a read-only directory just keeps sweeping. */
  inline void prune_stamp_write_(const std::string & p) noexcept {
    std::wstring w = fsh_win_file_path(p);
    if (w.empty()) {
      return;
    }
    HANDLE h = ::CreateFileW(
      w.c_str(),
      FILE_WRITE_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr,
      OPEN_ALWAYS,
      FILE_ATTRIBUTE_HIDDEN | FILE_FLAG_OPEN_REPARSE_POINT,  // a link planted there is stamped, never its target
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return;
    }
    FILETIME now;
    ::GetSystemTimeAsFileTime(&now);
    ::SetFileTime(h, nullptr, nullptr, &now);
    ::CloseHandle(h);
  }

  /** Free bytes on `path`'s volume (available to the caller). */
  inline bool prune_free_bytes_(const std::string & path, uint64_t & out) noexcept {
    std::wstring w = fsh_win_file_path(path);
    if (w.empty()) {
      return false;
    }
    ULARGE_INTEGER freeAvail;
    if (!::GetDiskFreeSpaceExW(w.c_str(), &freeAvail, nullptr, nullptr)) {
      return false;
    }
    out = freeAvail.QuadPart;
    return true;
  }

  inline int prune_walk_tree_(
    const PruneEntry & unit, bool remove, bool dryRun, uint64_t & bytes, uint64_t & newestMs
  ) noexcept {
    return prune_walk_tree_(unit.path, remove, dryRun, bytes, newestMs);
  }

#endif  // _WIN32

  /** One prune unit: a file, or a suffix-strip group of files that prune together. */
  struct PruneUnit {
    uint64_t mtimeMs = 0;  // newest member's mtime
    uint64_t size = 0;  // sum of member sizes
    bool pinned = false;  // a member is named in `keep` — never evict this unit
    uint32_t first = 0;  // the member whose path sorts first: orders units of one mtime, whatever readdir gave
    std::vector<uint32_t> members;
  };

  /** Name of the sweep stamp. Dot-prefixed so the default `skipHidden` keeps a
   *  sweep from ever deleting the marker that times it. */
  inline constexpr const char * PRUNE_STAMP_NAME = ".fast-fs-hash-prune";

  /** Releases the claim `token` took unless disarmed — so any early return or throw frees it, never a later
   *  holder's claim. */
  class PruneLeaseGuard {
   public:
    PruneLeaseGuard(const std::string * key, uint64_t token) noexcept : key_(key), token_(token) {}
    PruneLeaseGuard(const PruneLeaseGuard &) = delete;
    PruneLeaseGuard & operator=(const PruneLeaseGuard &) = delete;
    void disarm() noexcept { this->key_ = nullptr; }
    ~PruneLeaseGuard() {
      if (this->key_ != nullptr) {
        LeaseRegistry::release(*this->key_, this->token_);
      }
    }

   private:
    const std::string * key_;
    uint64_t token_;
  };

  /** Which folder `path` names, links followed; false when it cannot be opened. */
  inline bool prune_root_identity_(const std::string & path, uint64_t & volume, uint64_t & file) noexcept {
#ifdef _WIN32
    const HANDLE h = ::CreateFileW(
      fsh_win_file_path(path).c_str(),
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    BY_HANDLE_FILE_INFORMATION info;
    const bool ok = ::GetFileInformationByHandle(h, &info) != 0;
    ::CloseHandle(h);
    if (!ok) {
      return false;
    }
    volume = info.dwVolumeSerialNumber;
    file = (static_cast<uint64_t>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
    return true;
#else
    struct stat st;
    if (::stat(path.c_str(), &st) != 0) {
      return false;
    }
    volume = static_cast<uint64_t>(st.st_dev);
    file = static_cast<uint64_t>(st.st_ino);
    return true;
#endif
  }

  /** `roots` without the later spellings of a folder already listed (the same path twice, or through a link), into
   *  `out`, copied from the first alias on; false when every root is a folder of its own (`out` then unused). */
  inline bool prune_drop_alias_roots_(const std::vector<std::string> & roots, std::vector<std::string> & out) noexcept {
    std::vector<std::pair<uint64_t, uint64_t>> seen;
    seen.reserve(roots.size());
    bool dropped = false;
    for (size_t i = 0; i < roots.size(); ++i) {
      std::pair<uint64_t, uint64_t> id;
      if (prune_root_identity_(roots[i], id.first, id.second)) {  // a missing root contributes nothing either way
        if (std::ranges::find(seen, id) != seen.end()) {
          if (!dropped) {
            dropped = true;
            out.assign(roots.begin(), roots.begin() + static_cast<ptrdiff_t>(i));
          }
          continue;
        }
        seen.push_back(id);
      }
      if (dropped) {
        out.push_back(roots[i]);
      }
    }
    return dropped;
  }

  /** Why the entries of `roots` cannot be moved into `moveTo`, or null. */
  inline const char * prune_check_target_(const std::string & moveTo, const std::vector<std::string> & roots) noexcept {
    char path[FSH_MAX_PATH];
    bool isDir = false;
    PruneFolderId nearest;  // the last folder of its path that exists: its volume is the one `moveTo` is made on
    if (
      path_resolve::resolve_tolerant(moveTo.c_str(), path, isDir) == 0 || !isDir ||
      !prune_root_identity_(path, nearest.first, nearest.second)
    ) {
      return "pruneFiles: moveTo is not a directory";
    }
    PruneFolderId self;  // never `nearest`, read before: another sweep may have made `moveTo` since
    const bool exists = prune_root_identity_(moveTo, self.first, self.second);
    for (const std::string & root : roots) {
      PruneFolderId id;
      if (!prune_root_identity_(root, id.first, id.second)) {
        continue;  // a missing root contributes nothing
      }
      if (id.first != nearest.first) {
        return "pruneFiles: moveTo is on another volume than a pruned directory";
      }
      if (exists && id == self) {
        return "pruneFiles: moveTo is a pruned directory itself";
      }
    }
    return nullptr;
  }

  /** More links than a path can go through (40 on Linux, 32 on macOS): what ends the walk of one that leads to itself.
   */
  static constexpr size_t PRUNE_MAX_LINKS = 64;

  /** Where the link `path` points, absolute as the system reads it from there; "" for an entry that is no link. */
  inline std::string prune_link_target_(const std::string & path) noexcept {
    char buf[FSH_MAX_PATH];
#ifdef _WIN32
    const std::wstring link = fsh_win_file_path(path);
    if (path_resolve::win_narrow(link.c_str(), static_cast<DWORD>(link.size()), buf) == 0) {
      return {};
    }
    uv_fs_t request;
    std::string to;
    if (::uv_fs_readlink(nullptr, &request, buf, nullptr) == 0) {
      to = static_cast<const char *>(request.ptr);
    }
    ::uv_fs_req_cleanup(&request);
    bool isDir;
    if (!to.empty() && !path_resolve::is_absolute_input(to.c_str())) {
      // From the link's real folder, or the root of its drive or share.
      size_t folder = path_resolve::resolve_tolerant(path.substr(0, path.rfind('\\') + 1).c_str(), buf, isDir);
      while (to[0] == '\\' && folder != 0 && !path_resolve::is_fs_root(buf, folder)) {
        folder = path_resolve::trim_to_parent(buf, folder);
      }
      to = std::string(buf, folder) + '\\' + to;
    }
    return std::string(buf, to.empty() ? 0 : path_resolve::make_absolute(to.c_str(), buf));
#else
    const ssize_t n = ::readlink(path.c_str(), buf, sizeof(buf));
    std::string to(buf, n > 0 ? static_cast<size_t>(n) : 0);
    if (n > 0 && to[0] != '/') {
      to.insert(0, path, 0, path.rfind('/') + 1);  // never normalized: `..` is the kernel's
    }
    return to;
#endif
  }

  /** The folders that exist on `moveTo`'s path, itself included: for each part of the path as given, the folder it
   *  leads to and every one above that, then the same for where each link on it points. */
  inline std::vector<PruneFolderId> prune_target_path_(const std::string & moveTo) noexcept {
    std::vector<PruneFolderId> onPath;
    const auto up = [](char * path, size_t len) noexcept -> size_t {
      const size_t parent = path_resolve::trim_to_parent(path, len);
      return parent < len ? parent : 0;
    };
    char given[FSH_MAX_PATH];
    char real[FSH_MAX_PATH];
    bool isDir;
    if (path_resolve::make_absolute(moveTo.c_str(), given) == 0) {
      return onPath;
    }
#ifdef _WIN32
    constexpr char SEPARATOR = '\\';
#else
    constexpr char SEPARATOR = '/';
#endif
    std::vector<std::string> paths{given};
    for (size_t i = 0; i < paths.size(); ++i) {
      size_t g = paths[i].copy(given, sizeof(given) - 1);
      given[g] = '\0';
      for (; g != 0; g = up(given, g)) {
        while (given[g - 1] == SEPARATOR && !path_resolve::is_fs_root(given, g)) {
          given[--g] = '\0';  // `link/` is what the link leads to
        }
        std::string to = paths.size() < PRUNE_MAX_LINKS ? prune_link_target_(given) : std::string();
        if (!to.empty() && to.size() < sizeof(given) && std::ranges::find(paths, to) == paths.end()) {
          paths.push_back(std::move(to));
        }
        for (size_t r = path_resolve::resolve_tolerant(given, real, isDir); r != 0; r = up(real, r)) {
          PruneFolderId id;
          if (prune_root_identity_(real, id.first, id.second)) {
            if (std::ranges::find(onPath, id) != onPath.end()) {
              break;  // those above it are in too
            }
            onPath.push_back(id);
          }
        }
      }
    }
    return onPath;
  }

  inline void prune_files_run(
    const std::vector<std::string> & givenRoots, const PruneOptions & opts, PruneResult & res
  ) noexcept {
    // Gates, cheapest first. The lease is a process-global claim (free, forgotten on
    // restart); the stamp is its on-disk counterpart (one stat, survives restarts).
    // Both are taken here rather than in JS so a failure below cannot leak them.
    const bool leasing = !opts.dryRun && !opts.leaseKey.empty() && opts.leaseTtlNs != 0;
    const uint64_t leaseToken = leasing ? LeaseRegistry::claim(opts.leaseKey, opts.leaseTtlNs) : 0;
    if (leasing && leaseToken == 0) {
      res.skipped = true;
      return;
    }
    PruneLeaseGuard leaseGuard(leasing ? &opts.leaseKey : nullptr, leaseToken);

    std::string stampPath;
    if (!opts.dryRun && opts.stampCutoffMs != 0 && !givenRoots.empty()) {
      stampPath = givenRoots[0];  // the first root is never dropped as an alias
      if (!stampPath.empty() && stampPath.back() != '/' && stampPath.back() != '\\') {
        stampPath += '/';
      }
      // A per-policy marker name, so two policies over one directory gate independently
      // instead of the first one's stamp silencing the second for the whole interval.
      stampPath += !opts.stampName.empty() ? opts.stampName.c_str() : PRUNE_STAMP_NAME;
      const uint64_t stamped = prune_stamp_read_(stampPath);
      const auto now = std::chrono::system_clock::now().time_since_epoch();
      const auto nowMs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(now).count());
      // A stamp more than one interval ahead (a clock set back, a directory copied from elsewhere) is stale, not a
      // gate for years; one a little ahead (a file server's clock) still gates.
      if (stamped != 0 && stamped >= opts.stampCutoffMs && stamped <= nowMs + (nowMs - opts.stampCutoffMs)) {
        res.skipped = true;
        return;  // guard releases the lease: nobody swept, so nobody should hold it
      }
    }

    // After the gates, so a call they skip costs no stat per root. A folder listed twice would be two sets of units, so
    // keepNewest would protect one copy of its newest file and the budget evict the other: the same file.
    std::vector<std::string> distinctRoots;
    const std::vector<std::string> & roots =
      givenRoots.size() > 1 && prune_drop_alias_roots_(givenRoots, distinctRoots) ? distinctRoots : givenRoots;

    // Reached only when the sweep actually ran (a no-op sweep counts): keep the
    // lease for its interval and record the time on disk.
    const auto complete = [&]() noexcept {
      leaseGuard.disarm();
      if (!stampPath.empty()) {
        prune_stamp_write_(stampPath);
      }
    };

    const bool moving = !opts.moveTo.empty();
    if (moving) [[unlikely]] {
      res.error = prune_check_target_(opts.moveTo, roots);
      if (res.error != nullptr) {
        return;  // before the marker, the guard releasing the lease: the next call sweeps
      }
    }

    const bool countOnly = !opts.removeAll && opts.maxCount != 0 && opts.olderThanMs == 0 && opts.maxTotalBytes == 0 &&
      opts.minFreeBytes == 0;
    // In count-only mode nothing can exceed the budget below maxCount+1 entries.
    uint64_t guard = opts.minEntries;
    if (guard == 0 && countOnly) {
      guard = opts.maxCount + 1;
    }

#ifdef __APPLE__
    // O(1) size gate: total entries ≥ matched candidates, so below the guard
    // there is nothing to prune — bail without enumerating (all-zeros).
    if (guard != 0) {
      uint64_t total = 0;
      bool ok = true;
      for (const auto & root : roots) {
        uint32_t n;
        if (!count_dir_entrycount_apple_(root.c_str(), n)) {
          ok = false;
          break;
        }
        total += n;
      }
      if (ok && total < guard) {
        complete();
        return;
      }
    }
#endif

    const CountFilesOptions filter{
      .globs = &opts.globs,
      .exts = &opts.exts,
      .excludeGlobs = &opts.excludeGlobs,
      .max = 0,
      .recursive = false,
      .onlyFiles = true,
      .skipHidden = opts.skipHidden,
    };
    std::vector<PruneEntry> entries;
    bool statsFilled = false;  // true when enumeration already supplied mtime/size
#ifndef _WIN32
    const PruneRootFds rootFds(roots);
#endif

#ifdef __APPLE__
    // Bulk enumeration carries mtime/size, so it replaces the readdir pass AND
    // the per-file lstat below in one go. All-or-nothing across roots: a volume
    // without bulk support must not leave half the entries filled.
    statsFilled = true;
    for (size_t i = 0; i < roots.size(); ++i) {
      if (!prune_enumerate_bulk_(roots[i], rootFds.fds[i], filter, opts.dirUnits, entries)) {
        statsFilled = false;
        entries.clear();
        break;
      }
    }
#endif
    if (!statsFilled) {
      for (size_t i = 0; i < roots.size(); ++i) {
#ifdef _WIN32
        prune_enumerate_(roots[i], filter, opts.dirUnits, entries);
#else
        prune_enumerate_(roots[i], rootFds.fds[i], filter, opts.dirUnits, entries);
#endif
      }
    }

    // The interval markers (`.fast-fs-hash-prune`, `.fast-fs-hash-prune.<id>`) are never retention candidates: the
    // newest is usually one, and would take the slot keepNewest protects. Hidden names only show without skipHidden.
    if (!opts.skipHidden && !opts.removeAll) {
      const size_t stampLen = ::strlen(PRUNE_STAMP_NAME);
      entries.erase(
        std::ranges::remove_if(
          entries,

          [stampLen](const PruneEntry & entry) noexcept {
            const char * name = entry.path.c_str() + entry.nameOff;
            return ::strncmp(name, PRUNE_STAMP_NAME, stampLen) == 0 &&
              (name[stampLen] == '\0' || name[stampLen] == '.');
          }
        ).begin(),
        entries.end()
      );
    }

    // Nor is a folder `moveTo` is or lies in: the newest unit as a rule, it would take a place in every budget. Read
    // after the listing, so one another sweep made before it is known.
    if (moving && opts.dirUnits) [[unlikely]] {
      const std::vector<PruneFolderId> targetPath = prune_target_path_(opts.moveTo);
      std::erase_if(entries, [&targetPath](const PruneEntry & entry) {
        PruneFolderId id;
        return prune_root_identity_(entry.path, id.first, id.second) &&
          std::ranges::find(targetPath, id) != targetPath.end();
      });
    }

    // Cheap guard (post-enumeration, names only): below threshold → nothing to prune.
    if (guard != 0 && entries.size() < guard) {
      complete();
      return;
    }

#ifndef _WIN32
    // Fill mtime/size now that we know pruning is worthwhile; drop vanished files.
    if (!statsFilled) {
      size_t kept = 0;
      for (size_t i = 0, n = entries.size(); i < n; ++i) {
        if (prune_stat_entry_(entries[i], opts.dirUnits)) {
          if (kept != i) {
            entries[kept] = std::move(entries[i]);
          }
          ++kept;
        }
      }
      entries.resize(kept);
    }
#endif

    // A dir unit's bytes and age are its tree's (a folder's mtime moves only when a direct entry comes or goes): a
    // walk per candidate where they decide. Budgets order every unit; the age cutoff alone walks only the folders it
    // would evict, a tree being never older than its folder.
    if (opts.dirUnits && !opts.removeAll) {
      const bool ordered = opts.maxCount != 0 || opts.maxTotalBytes != 0 || opts.minFreeBytes != 0;
      for (PruneEntry & entry : entries) {
        if (ordered || (opts.olderThanMs != 0 && entry.mtimeMs < opts.olderThanMs)) {
          prune_walk_tree_(entry, false, false, entry.size, entry.mtimeMs);
        }
      }
    }

    res.scanned = entries.size();
    if (entries.empty()) {
      complete();
      return;
    }

    // `keep` is ground truth from the caller ("this is the artifact I just wrote"),
    // so it pins the whole unit — the sidecars go with it or the group is useless.
    const bool hasKeep = !opts.keep.empty();
    const auto pinned_ = [&](const PruneEntry & entry) noexcept -> bool {
      if (!hasKeep) {
        return false;
      }
      const char * name = entry.path.c_str() + entry.nameOff;
      return std::ranges::any_of(opts.keep, [&name](const std::string & k) {
        return k == name;
      });
    };

    // Build units — one per file, or grouped by suffix-strip key.
    std::vector<PruneUnit> units;
    if (opts.groupSuffixes.empty()) {
      units.reserve(entries.size());
      for (uint32_t i = 0, n = static_cast<uint32_t>(entries.size()); i < n; ++i) {
        units.push_back(
          PruneUnit{
            .mtimeMs = entries[i].mtimeMs,
            .size = entries[i].size,
            .pinned = pinned_(entries[i]),
            .first = i,
            .members = {i},
          }
        );
      }
    } else {
      std::unordered_map<std::string, uint32_t> byKey;
      byKey.reserve(entries.size());
      for (uint32_t i = 0, n = static_cast<uint32_t>(entries.size()); i < n; ++i) {
        const PruneEntry & entry = entries[i];
        std::string key = prune_group_key_(entry.path, entry.nameOff, opts.groupSuffixes);
        const auto it = byKey.find(key);
        uint32_t unitIdx;
        if (it == byKey.end()) {
          unitIdx = static_cast<uint32_t>(units.size());
          byKey.emplace(std::move(key), unitIdx);
          units.emplace_back();
          units.back().first = i;
        } else {
          unitIdx = it->second;
        }
        PruneUnit & unit = units[unitIdx];
        if (entry.path < entries[unit.first].path) {
          unit.first = i;
        }
        unit.pinned = unit.pinned || pinned_(entry);
        unit.members.push_back(i);
        unit.size += entry.size;
        unit.mtimeMs = std::max(entry.mtimeMs, unit.mtimeMs);
      }
    }

    // Newest first, then flag keep/evict per policy (most-restrictive wins); one mtime (coarse clocks, cp -p, tar)
    // ordered by path, so the survivors never follow readdir.
    std::ranges::sort(units, [&entries](const PruneUnit & lhs, const PruneUnit & rhs) noexcept {
      return lhs.mtimeMs != rhs.mtimeMs ? lhs.mtimeMs > rhs.mtimeMs : entries[lhs.first].path < entries[rhs.first].path;
    });

    std::vector<char> evict(units.size(), 0);
    uint64_t running = 0;  // cumulative size of kept units (for the byte budget)
    uint64_t freed = 0;  // bytes that eviction will free (for the free-space target)
    for (size_t i = 0, n = units.size(); i < n; ++i) {
      const PruneUnit & unit = units[i];
      bool evicted = opts.removeAll || (opts.maxCount != 0 && i >= opts.maxCount) ||
        (opts.olderThanMs != 0 && unit.mtimeMs < opts.olderThanMs) ||
        (opts.maxTotalBytes != 0 && running + unit.size > opts.maxTotalBytes);
      // Protection floor: a unit this fresh is never surplus, whatever the budgets
      // say. Its bytes still count toward `running`, so the budget can be exceeded
      // — deliberately: evicting a file still in use costs more than the overage.
      // `i == 0` is the newest unit: by default a retention policy never empties a
      // directory, or a byte budget below one artifact's size would wipe the cache it
      // is meant to bound. `keepNewest: false` drops that floor, for candidates already
      // known dead; `removeFiles` (removeAll) is the way to delete everything.
      if (
        evicted && !opts.removeAll &&
        ((opts.keepNewest && i == 0) || unit.pinned || (opts.newerThanMs != 0 && unit.mtimeMs >= opts.newerThanMs))
      ) {
        evicted = false;
      }
      if (evicted) {
        evict[i] = 1;
        freed += unit.size;
      } else {
        running += unit.size;
      }
    }

    // Disk-pressure: evict additional oldest units until the volume would have
    // enough free space (measured on the first root's filesystem).
    if (opts.minFreeBytes != 0) {
      uint64_t freeNow;
      if (prune_free_bytes_(roots[0], freeNow)) {
        for (size_t k = units.size(); k-- > 0 && freeNow + freed < opts.minFreeBytes;) {
          if (
            (opts.keepNewest && k == 0) || units[k].pinned ||
            (opts.newerThanMs != 0 && units[k].mtimeMs >= opts.newerThanMs)
          ) {
            continue;  // the newest unit, pins and the floor hold under disk pressure too
          }
          if (evict[k] == 0) {
            evict[k] = 1;
            freed += units[k].size;
          }
        }
      }
    }

    for (size_t i = 0, n = units.size(); i < n; ++i) {
      if (evict[i] == 0) {
        res.kept += units[i].members.size();
      }
    }

    PruneTarget target;
    if (moving && !opts.dryRun && res.kept < entries.size() && !target.open(opts.moveTo)) [[unlikely]] {
      res.error = "pruneFiles: the moveTo directory cannot be made or opened";
      return;
    }

    const auto failed = [&](PruneEntry & entry, int code) noexcept {
      ++res.errors;
      if (opts.listFailures) [[unlikely]] {
        res.failures.push_back(
          PruneFailure{.path = std::move(entry.path), .code = code}
        );  // the entry is not read again
      }
    };

    // Delete evicted units OLDEST-first — `units` is newest-first, so a maxDeletes
    // budget spent from the front would retain the stalest files, the opposite of
    // what every retention policy here asks for.
    for (size_t i = units.size(); i-- > 0;) {
      if (evict[i] == 0) {
        continue;
      }
      // A group goes whole or stays whole: a taken name is looked for before its first member moves. One another sweep
      // moved there itself is gone from here, and takes nothing.
      const std::vector<uint32_t> & members = units[i].members;
      if (
        moving && !opts.dryRun && members.size() > 1 && (opts.maxDeletes == 0 || res.deleted < opts.maxDeletes) &&
        std::ranges::any_of(members, [&](uint32_t idx) {
          return target.holds(entries[idx]) && !prune_entry_gone_(entries[idx]);
        })
      ) [[unlikely]] {
        for (const uint32_t idx : members) {
          if (!prune_entry_gone_(entries[idx])) {
            failed(entries[idx], UV_EEXIST);
          }
        }
        continue;
      }
      for (const uint32_t idx : members) {
        PruneEntry & entry = entries[idx];
        if (opts.maxDeletes != 0 && res.deleted >= opts.maxDeletes) {
          ++res.kept;  // hit the per-call delete cap → leave the rest for next time
        } else if (opts.dirUnits && !moving) {
          // A tree that came apart halfway still reports the bytes it freed. A dryRun, like the
          // file mode's, reports what it would take and never an error.
          uint64_t freed = 0;
          uint64_t newest = 0;
          const int removed = prune_walk_tree_(entry, true, opts.dryRun, freed, newest);
          const int code = removed < 0 ? prune_last_error_() : 0;
          res.deletedBytes += freed;
          if (removed > 0 || opts.dryRun) {
            ++res.deleted;
            if (opts.listDeleted) [[unlikely]] {
              res.deletedPaths.push_back(std::move(entry.path));  // the entry is not read again
            }
          } else if (removed < 0) {
            failed(entry, code);
          }
        } else {
          // An entry already gone (another sweep, its owner) is counted by whoever removed it: neither here. A moved
          // folder goes whole in one rename, its bytes the ones the policy measured.
          const int removed = opts.dryRun ? 1 : moving ? prune_move_(entry, target) : prune_unlink_(entry);
          if (removed > 0) {
            ++res.deleted;
            res.deletedBytes += entry.size;
            if (opts.listDeleted) [[unlikely]] {
              res.deletedPaths.push_back(std::move(entry.path));
            }
          } else if (removed < 0) {
            failed(entry, prune_last_error_());  // in-use / permission → left in place
          }
        }
      }
    }

    complete();
  }

}  // namespace fast_fs_hash

#endif
