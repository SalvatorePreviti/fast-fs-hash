#ifndef _FAST_FS_HASH_WATCH_WALK_H
#define _FAST_FS_HASH_WATCH_WALK_H

/**
 * watch-walk.h — the walk of a watched tree, shared by the poll backend, the OS backends' baselines and the snapshot
 * helpers: a path's stat as FileMeta (poll_stat_file, poll_stat_dir) and each root's entries, ignored subtrees pruned
 * (poll_scan_tree, watch_scan_roots). Iterative, so a deep tree fits a pool thread's stack.
 */

#include "core/ListAhead.h"
#include "core/glob.h"
#include "git/GitIgnoreCache.h"
#include "io/FfshFile.h"
#include "io/bulk-dir-scan.h"
#include "io/path-spelling.h"
#include "io/win-list-dir.h"
#include "watch/WatchGitIgnore.h"
#include "watch/WatchTypes.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <dirent.h>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#else
#  include <cwchar>
#endif

namespace fast_fs_hash {

  /** Folders by (dev, ino): a followSymlinks walk's cycle guard. */
  using PollDirIds = std::set<std::pair<uint64_t, uint64_t>>;

  /** A link a following walk met, with its target's (dev, ino) from the walk's own stat; ino 0 when dangling. */
  struct WalkLink {
    std::string path;
    uint64_t dev;
    uint64_t ino;
    bool isDir;  // a folder target: one name per (dev, ino), where a file's may have several (hard links)
  };
  using WalkLinks = std::vector<WalkLink>;

  /** Each of `roots`' (dev, ino) as the walk entering it read it, before its entries: (0, 0) where it did not resolve.
   *  `startDev`: the device of the walk running, whose bulk listings name none. */
  struct WatchWalkedIds {
    std::shared_ptr<const std::vector<std::string>> roots;  // sorted, the backend's: the tree roots a walk has and more
    std::vector<std::pair<uint64_t, uint64_t>> at;
    uint64_t startDev = 0;

    void note(const std::string & root, uint64_t dev, uint64_t ino) {
      const auto it = std::ranges::lower_bound(*this->roots, root);
      if (it != this->roots->end() && *it == root) {
        this->at[static_cast<size_t>(it - this->roots->begin())] = {dev, ino};
      }
    }
  };

  /** The roots a walk's rules are relative to: `roots` sorted (null: the walk's start alone), and the start's place
   *  among them. */
  struct WatchWalkScope {
    const std::vector<std::string> * roots = nullptr;
    IgnoreBases start;
    const std::atomic<bool> * stop = nullptr;  // once true, the walk ends before its next folder: the backend stops
    // Set when a root lies under another: the roots this walk entered, by index in `roots`, whose own walks it covers.
    std::vector<char> * reached = nullptr;
    WatchWalkedIds * walked = nullptr;  // null: the backend keeps none
    // Asked about a folder listed, then not found at its open: whether to open it once more. Null: skipped (POSIX).
    const std::function<bool(const std::string &)> * openAgain = nullptr;
    // The pool whose other threads list folders ahead for whoever waits on the walk: the walking thread's. Null: alone.
    ThreadPool * helpers = ThreadPool::current();
  };

  inline WatchWalkScope watch_walk_scope(const std::vector<std::string> & roots, const std::string & start) {
    WatchWalkScope scope;
    scope.roots = &roots;
    watch_ignore_bases(roots, start.c_str(), start.size(), scope.start);
    return scope;
  }

  /** Each root's walk scope into `scopes`, ending at `stop`, and `reached` zeroed, one per root; when a root lies
   *  under another, each scope notes there the roots its walk enters. */
  inline void watch_walk_scopes(
    const std::vector<std::string> & roots,
    const std::atomic<bool> * stop,
    std::vector<WatchWalkScope> & scopes,
    std::vector<char> & reached,
    WatchWalkedIds * walked = nullptr
  ) {
    scopes.clear();
    scopes.reserve(roots.size());
    bool nested = false;
    for (const auto & root : roots) {
      scopes.push_back(watch_walk_scope(roots, root));
      scopes.back().stop = stop;
      scopes.back().walked = walked;
      nested = nested || !scopes.back().start.at.empty();
    }
    reached.assign(roots.size(), 0);
    if (nested) [[unlikely]] {
      for (auto & scope : scopes) {
        scope.reached = &reached;
      }
    }
  }

  /** What judges the entries of each folder a walk lists, by index: the root bases (the start's, one more under each
   *  root it enters) and the git frames of the folder's work tree (one more under each `.gitignore` it lists, anew
   *  under each `.git`); and the roots the walk enters, noted in the scope's `reached`. */
  struct PollWalkBases {
    struct Set {
      std::vector<uint32_t> bases;
      std::vector<GitFrame> git;
    };
    std::deque<Set> sets;  // each stays where it is, unchanged, as helper threads judge by it
    const std::vector<std::string> * roots = nullptr;  // null: no root below the start to stack or note
    bool stack = false;  // a root below the start moves the verdicts under it
    std::vector<char> * reached = nullptr;
    WatchWalkedIds * walked = nullptr;
    GitIgnoreCache * git = nullptr;
    const IgnoreSet * ignoreSet = nullptr;
    bool volumes = false;  // git started in a folder stops where its parent lies on another volume (stopsAtVolumes)

    PollWalkBases(const IgnoreSet & ign, const WatchWalkScope & scope, const std::string & start) : ignoreSet(&ign) {
      Set & first = this->sets.emplace_back();
      first.bases = scope.start.at;
      if (scope.start.isRoot || (scope.roots == nullptr)) {
        first.bases.push_back(static_cast<uint32_t>(start.size() + (start.back() == '/' ? 0 : 1)));
      }
      this->git = ign.git.get();
      this->volumes = this->git != nullptr && this->git->stopsAtVolumes();
      if (
        (scope.roots != nullptr) && scope.roots->size() > 1 &&
        ((scope.reached != nullptr) || (scope.walked != nullptr) || ign.rootsMoveVerdicts() || this->git != nullptr)
      ) [[unlikely]] {
        const std::vector<std::string> & all = *scope.roots;
        const std::string below = watch_below_prefix(start);
        const auto first = std::ranges::lower_bound(all, below);
        if (first != all.end() && first->starts_with(below)) {
          this->roots = scope.roots;
          this->stack = ign.rootsMoveVerdicts() || this->git != nullptr;  // git starts anew in a root
          this->reached = scope.reached;
          this->walked = scope.walked;
        }
      }
      if (this->git != nullptr) {
        this->git->checkTopsFrom(start);
      }
      const size_t parent = watch_parent_folder_len(start);
      if ((this->git != nullptr) && parent != 0) {
        // The start's own files come with its listing; git starts in the innermost root.
        const size_t root = first.bases.empty() ? parent : std::max<size_t>(first.bases.back() - 1, 1);
        this->git->folderFrames(start, parent, root, first.git);
      }
    }

    /** The set stacked for `child`, a folder the walk enters listed under one of set `parent` as (`dev`, `ino`),
     *  `dev` 0 when the listing names none; `crosses`: on another volume than the folder listing it. */
    uint32_t enter(uint32_t parent, const std::string & child, uint64_t dev, uint64_t ino, bool crosses) {
      if (crosses && this->volumes && !this->sets[parent].git.empty()) [[unlikely]] {
        parent = this->crossed_(parent, child);  // a root there finds its own frames below
      }
      if (this->roots == nullptr) [[likely]] {
        return parent;
      }
      const auto it = std::ranges::lower_bound(*this->roots, child);
      if (it == this->roots->end() || *it != child) [[likely]] {
        return parent;
      }
      if (this->reached != nullptr) {
        (*this->reached)[static_cast<size_t>(it - this->roots->begin())] = 1;
      }
      if (this->walked != nullptr) {
        this->walked->note(child, dev != 0 ? dev : this->walked->startDev, ino);
      }
      if (!this->stack) {
        return parent;
      }
      Set next;
      next.bases = this->sets[parent].bases;
      next.bases.push_back(static_cast<uint32_t>(child.size() + 1));
      if (this->git != nullptr) {
        // The frames above it of the work tree git started in it finds, as its events and isIgnored judge by; its
        // own files come with its listing.
        this->git->folderFrames(child, watch_parent_folder_len(child), child.size(), next.git);
      } else {
        next.git = this->sets[parent].git;
      }
      this->sets.push_back(std::move(next));
      return static_cast<uint32_t>(this->sets.size() - 1);
    }

    /** The set for `child`, on another volume than the folder listing it under set `parent`: git started there stops
     *  at the volume's edge (GitIgnoreCache::noteCrossing), so no frame above judges it; a `.git` in it starts its own.
     */
    uint32_t crossed_(uint32_t parent, const std::string & child) {
      this->git->noteCrossing(child);
      Set next;
      next.bases = this->sets[parent].bases;
      this->sets.push_back(std::move(next));
      return static_cast<uint32_t>(this->sets.size() - 1);
    }

    /** Whether the `.git` or `.gitignore` listed in a folder stacked with `set` may judge its entries. */
    static FSH_FORCE_INLINE bool ownRules(
      const GitIgnoreCache * git, const Set & set, bool hasGit, bool hasGitignore
    ) noexcept {
      return git != nullptr && (hasGit || (hasGitignore && !set.git.empty()));
    }

    /** The set judging `folder`'s entries, stacked with `set`, once its listing showed `.git` or `.gitignore` in it
     *  (a `.gitignore` outside every work tree is not git's). A `.gitignore` that set ignores is noted to the cache:
     *  git reads it, and no event reports it. */
    uint32_t listed(uint32_t set, const std::string & folder, bool hasGit, bool hasGitignore) {
      if (!ownRules(this->git, this->sets[set], hasGit, hasGitignore)) [[likely]] {
        return set;
      }
      Set next;
      next.git = this->sets[set].git;
      const std::vector<uint32_t> & bases = this->sets[set].bases;
      const bool root = !bases.empty() && std::max<size_t>(bases.back(), 2) - 1 == folder.size();  // POSIX `/`: 1
      if (this->git->listed(folder, hasGit, hasGitignore, next.git, root)) {
        next.bases = this->sets[set].bases;
        this->sets.push_back(std::move(next));
        set = static_cast<uint32_t>(this->sets.size() - 1);
      }
      const Set & baseSet = this->sets[set];
      if (hasGitignore && !baseSet.git.empty()) {
        const std::string file = watch_child_path(folder, ".gitignore");
        if (
          this->ignoreSet->entryIgnored(
            file.c_str(),
            file.size(),
            baseSet.bases.data(),
            baseSet.bases.size(),
            baseSet.git.data(),
            baseSet.git.size(),
            false
          )
        ) [[unlikely]] {
          this->git->noteGitignoreUnwatched(folder);
        }
      }
      return set;
    }
  };

#ifndef _WIN32

  FSH_FORCE_INLINE FileMeta poll_meta_from_stat_(const struct stat & st) noexcept {
    FileMeta meta;
#  ifdef __APPLE__
    meta.mtime_ns =
      (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
    meta.mtime_ns =
      (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
    meta.size = static_cast<uint64_t>(st.st_size);
    meta.ino = static_cast<uint64_t>(st.st_ino);
    meta.link = S_ISLNK(st.st_mode);
    // An unfollowed link's content is its target path (RacyContent reads it), not its target's content.
    meta.racy = (S_ISREG(st.st_mode) || S_ISLNK(st.st_mode)) && watch_racy(meta.mtime_ns);
    return meta;
  }

  /** Stat one path. Returns true if it is a regular file, or a symlink when not following (its own lstat: a link not
   *  followed is a file), meta filled. */
  inline bool poll_stat_file(const char * absPath, FileMeta & meta, bool follow) noexcept {
    struct stat st;
    const int rc = follow ? ::stat(absPath, &st) : ::lstat(absPath, &st);
    if (rc != 0) {
      return false;
    }
    if (!S_ISREG(st.st_mode) && !S_ISLNK(st.st_mode)) {  // stat never reads a link: only lstat's is one
      return false;
    }
    meta = poll_meta_from_stat_(st);
    return true;
  }

  /** Stat one path. Returns true if it is a directory (meta filled, isDir=true). */
  inline bool poll_stat_dir(const char * absPath, FileMeta & meta, bool follow) noexcept {
    struct stat st;
    const int rc = follow ? ::stat(absPath, &st) : ::lstat(absPath, &st);
    if (rc != 0 || !S_ISDIR(st.st_mode)) {
      return false;
    }
    meta = poll_meta_from_stat_(st);
    meta.isDir = true;
    return true;
  }

#else  // _WIN32

  FSH_FORCE_INLINE uint64_t poll_filetime_ns_(const FILETIME & ft) noexcept {
    // FILETIME is 100-ns ticks since 1601. Convert to ns since epoch (approx; monotonic-comparable).
    const uint64_t t = (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
    return t * 100ULL;
  }

  /** An unfollowed link's own file index, its ino: a re-point makes a new link, its size (0) and, within the clock's
   *  tick, its mtime kept. 0 when it cannot be opened. */
  inline uint64_t poll_link_id_(const std::wstring & w) noexcept {
    const HANDLE h = ::CreateFileW(
      w.c_str(),
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) [[unlikely]] {
      return 0;
    }
    BY_HANDLE_FILE_INFORMATION bi;
    const bool ok = ::GetFileInformationByHandle(h, &bi) != 0;
    ::CloseHandle(h);
    return ok ? (static_cast<uint64_t>(bi.nFileIndexHigh) << 32) | bi.nFileIndexLow : 0;
  }

  /** What a reparse point resolves to, as stat follows a link: the final target's kind and meta, ino its file index,
   *  `dev` its volume serial. False when the link dangles or its target is not of the link's kind. */
  inline bool poll_stat_target_(const std::wstring & w, FileMeta & meta, uint64_t * dev) noexcept {
    const HANDLE h = ::CreateFileW(
      w.c_str(),
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    BY_HANDLE_FILE_INFORMATION bi;
    const bool ok = ::GetFileInformationByHandle(h, &bi) != 0;
    ::CloseHandle(h);
    if (!ok) [[unlikely]] {
      return false;
    }
    FileMeta m;
    m.isDir = (bi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    m.mtime_ns = poll_filetime_ns_(bi.ftLastWriteTime);
    m.size = m.isDir ? 0 : (static_cast<uint64_t>(bi.nFileSizeHigh) << 32) | bi.nFileSizeLow;
    m.ino = (static_cast<uint64_t>(bi.nFileIndexHigh) << 32) | bi.nFileIndexLow;
    m.racy = !m.isDir && watch_racy(m.mtime_ns);
    meta = m;
    if (dev) {
      *dev = bi.dwVolumeSerialNumber;
    }
    return true;
  }

  /** Stat one path as stat (`follow`) or lstat do: a link (watch_win_is_link: `*link` set) is read through
   *  poll_stat_target_ when followed, else a file by its own attributes (meta.link), as lstat reads a symlink, its ino
   *  its own file index (poll_link_id_; none: gone). Any other path is read without opening it: ino and `dev` 0. */
  inline bool poll_stat_(
    const char * absPath, bool follow, FileMeta & meta, uint64_t * dev = nullptr, bool * link = nullptr
  ) noexcept {
    const std::wstring w = fsh_win_file_path(absPath);
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (w.empty() || !::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &fad)) {
      return false;
    }
    const bool reparse = watch_win_is_link(w, fad.dwFileAttributes);
    if (reparse) [[unlikely]] {
      if (link) {
        *link = true;
      }
      if (follow) {
        return poll_stat_target_(w, meta, dev);
      }
    }
    FileMeta m;
    m.isDir = !reparse && (fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    m.link = reparse;
    m.mtime_ns = poll_filetime_ns_(fad.ftLastWriteTime);
    m.size = m.isDir ? 0 : (static_cast<uint64_t>(fad.nFileSizeHigh) << 32) | fad.nFileSizeLow;
    m.ino = reparse ? poll_link_id_(w) : 0;
    if (reparse && m.ino == 0) [[unlikely]] {
      return false;  // removed since its attributes were read
    }
    m.racy = !m.isDir && !reparse && watch_racy(m.mtime_ns);  // a re-pointed link gets a new file index
    meta = m;
    if (dev) {
      *dev = 0;
    }
    return true;
  }

  /** Stat one path. Returns true if it is a regular file (meta filled). */
  inline bool poll_stat_file(const char * absPath, FileMeta & meta, bool follow) noexcept {
    FileMeta m;
    if (!poll_stat_(absPath, follow, m) || m.isDir) {
      return false;
    }
    meta = m;
    return true;
  }

  /** Stat one path. Returns true if it is a directory (meta filled, isDir=true). */
  inline bool poll_stat_dir(const char * absPath, FileMeta & meta, bool follow) noexcept {
    FileMeta m;
    if (!poll_stat_(absPath, follow, m) || !m.isDir) {
      return false;
    }
    meta = m;
    return true;
  }

#endif  // _WIN32

  /** Whether a folder id names one folder: some volumes (FAT, some network servers, ReFS past 64 bits) give 0 or ~0. */
  FSH_FORCE_INLINE bool poll_id_known_(const std::pair<uint64_t, uint64_t> & id) noexcept {
    return id.second != 0 && id.second != ~0ULL;
  }

  /** A folder's (dev, ino) as stat reads it, following links: false when it cannot be read or its id is unknown. */
  inline bool poll_dir_id_(const std::string & path, std::pair<uint64_t, uint64_t> & id) noexcept {
#ifndef _WIN32
    struct stat st;
    if (::stat(path.c_str(), &st) != 0) {
      return false;
    }
    id = {static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
#else
    FileMeta m;
    uint64_t dev = 0;
    if (!poll_stat_target_(fsh_win_file_path(path), m, &dev)) {
      return false;
    }
    id = {dev, m.ino};
#endif
    return poll_id_known_(id);
  }

  /** Where a following walk starts: its own id and the folders it is below, itself included, by id. */
  struct PollWalkStart {
    std::pair<uint64_t, uint64_t> id{0, 0};
    PollDirIds above;
    uint64_t dev = 0;  // its volume (POSIX st_dev) as its stat read it, following or not
  };

  /** The start of a following walk of `root`, `relBase` levels below its outermost root: its id (`known` when the
   *  caller's stat read it, else read here) and those of the folders up to that root. False when `root` is one of
   *  those folders (a link back to an ancestor). */
  inline bool poll_walk_start_(
    const std::string & root,
    const std::string & relBase,
    const std::pair<uint64_t, uint64_t> * known,
    PollWalkStart & start
  ) {
    if (known != nullptr) {
      start.id = *known;
    }
    if ((known != nullptr) ? !poll_id_known_(start.id) : !poll_dir_id_(root, start.id)) {
      return true;  // gone or of unknown id: the walk finds nothing, or guards nothing by it
    }
    std::string above = root;
    for (size_t levels = relBase.empty() ? 0 : std::count(relBase.begin(), relBase.end(), '/') + 1; levels > 0;
         --levels) {
      const size_t len = watch_parent_folder_len(above);
      if (len == 0) {
        break;
      }
      above.resize(len);
      std::pair<uint64_t, uint64_t> id;
      if (poll_dir_id_(above, id)) {
        if (id == start.id) {
          return false;
        }
        start.above.insert(id);
      }
    }
    start.above.insert(start.id);
    return true;
  }

  /** A followSymlinks walk's stacked folder: the ancestors' depth, its (dev, ino), whether a followed link is on its
   *  path, whether it is one itself. */
  struct PollFrame {
    size_t depth;
    std::pair<uint64_t, uint64_t> id;
    bool belowLink;
    bool link;
  };

  /** One folder entry as a walk listed it: kind, link flag, the id the cycle guard reads and the meta reported, kept
   *  to replay for another path. */
  struct PollListed {
    enum class Kind : uint8_t { NONE, DIRECTORY, REGULAR, OTHER };  // NONE: the stat failed (a dangling link)
    std::string name;
    Kind kind = Kind::NONE;
    bool isLink = false;
    uint64_t dev = 0;
    uint64_t ino =
      0;  // meta.ino, but for a plain Windows entry: its file index there, 0 in meta as poll_stat_ reads it
    FileMeta meta;
  };

#ifndef _WIN32

  /** One name a folder's listing gave, with its d_type. */
  struct PollDirEntry {
    std::string name;
    unsigned char dType;
  };

  /** A stat result into a listing entry: kind, (dev, ino), metas. */
  FSH_FORCE_INLINE void poll_listed_from_stat_(const struct stat & st, PollListed & listed) noexcept {
    // A symlink only lstat reads: one not followed is a file.
    listed.kind = S_ISDIR(st.st_mode)              ? PollListed::Kind::DIRECTORY
      : S_ISREG(st.st_mode) || S_ISLNK(st.st_mode) ? PollListed::Kind::REGULAR
                                                   : PollListed::Kind::OTHER;
    listed.dev = static_cast<uint64_t>(st.st_dev);
    listed.ino = static_cast<uint64_t>(st.st_ino);
    listed.meta = poll_meta_from_stat_(st);
    listed.meta.isDir = listed.kind == PollListed::Kind::DIRECTORY;
  }

#  ifdef __APPLE__

  /** One folder's bulk listing: its folders and regular files, each by its path below the walk's root, and whether
   *  `.git` and `.gitignore` are among its names. `opened` false: the folder could not be opened; `ok` false: the
   * volume refused the bulk read, the entries are to be discarded. */
  struct PollBulkListing : ListAheadSlot {
    static constexpr std::chrono::microseconds AWAKE{0};  // 50 us: 1.1-1.3x the CPU, in the same time
    std::string rel;
    std::string abs;
    std::vector<std::pair<std::string, FileMeta>> staged;
    bool opened = false;
    bool gone = false;  // not opened: nothing is at its path
    bool ok = false;
    bool hasGit = false;
    bool hasGitignore = false;
    std::vector<size_t> mounts;  // the indexes in `staged` of the folders another volume is mounted on, in order

    /** The folder `rel` and `abs` name listed, as ListAhead asks. */
    void list();
  };

  /** List folder `abs`, `rel` below the walk's root, into `out`, opened through a link there only when `follows`. */
  inline void poll_bulk_list_(const std::string & rel, const std::string & abs, bool follows, PollBulkListing & out) {
    out.staged.clear();
    out.mounts.clear();
    out.ok = false;
    out.hasGit = false;
    out.hasGitignore = false;
    const int fd = ::open(abs.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | (follows ? 0 : O_NOFOLLOW));
    out.opened = fd >= 0;
    out.gone = !out.opened && errno == ENOENT;
    if (!out.opened) {
      return;
    }
    out.ok = fsh_bulk_scan_fd(fd, [&](const BulkDirEntry & bulk) {
      if (bulk.nameLen == 4 && memcmp(bulk.name, ".git", 4) == 0) {
        out.hasGit = true;
      } else if (bulk.nameLen == 10 && memcmp(bulk.name, ".gitignore", 10) == 0) {
        out.hasGitignore = true;
      }
      FileMeta meta;
      if (bulk.kind == 3) {
        // A symlink (the listing never follows one) is a file by its lstat, as the other walks read it; specials are
        // skipped.
        struct stat st;
        const std::string name(bulk.name, bulk.nameLen);
        if (::fstatat(fd, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISLNK(st.st_mode)) {
          return;
        }
        meta = poll_meta_from_stat_(st);
      } else {
        meta.mtime_ns = bulk.mtimeNs;
        meta.size = bulk.kind == 2 ? bulk.size : 0;
        meta.ino = bulk.ino;
        meta.isDir = bulk.kind == 1;
        meta.racy = bulk.kind == 2 && watch_racy(bulk.mtimeNs);
      }
      std::string childRel =
        rel.empty() ? std::string(bulk.name, bulk.nameLen) : rel + "/" + std::string(bulk.name, bulk.nameLen);
      if (bulk.mountPoint) [[unlikely]] {
        out.mounts.push_back(out.staged.size());
      }
      out.staged.emplace_back(std::move(childRel), meta);
    });
    ::close(fd);
  }

  inline void PollBulkListing::list() { poll_bulk_list_(this->rel, this->abs, false, *this); }

  using PollBulkAhead = ListAhead<PollBulkListing>;

#  endif

#else  // _WIN32

  /** A listed entry into a walk's entry, as poll_stat_ reads its path: a link (the reparse bit), its target's kind,
   *  id and meta when followed (NONE when it dangles), else a file by its own attributes; a plain one lies on
   *  `dirDev`. */
  inline void poll_listed_from_entry_(
    const PollDirEntry & e, const std::string & childAbs, bool follow, uint64_t dirDev, PollListed & en
  ) {
    const bool reparse = (e.attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    if (reparse) [[unlikely]] {
      en.isLink = true;
      if (follow) {
        if (poll_stat_target_(fsh_win_file_path(childAbs), en.meta, &en.dev)) {
          en.kind = en.meta.isDir ? PollListed::Kind::DIRECTORY : PollListed::Kind::REGULAR;
          en.ino = en.meta.ino;
        }
        return;
      }
      en.meta.link = true;  // not followed: the link itself, a file, as poll_stat_ reads it
      en.meta.ino = e.fileId;  // the listing's id of the link, poll_link_id_'s
    }
    const bool isDir = !reparse && (e.attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
    en.kind = isDir ? PollListed::Kind::DIRECTORY : PollListed::Kind::REGULAR;
    en.dev = dirDev;
    en.ino = e.fileId;
    en.meta.isDir = isDir;
    en.meta.mtime_ns = e.mtime_ns;
    en.meta.size = isDir ? 0 : e.size;
    en.meta.racy = !isDir && !reparse && watch_racy(e.mtime_ns);  // a re-pointed link gets a new file index
  }

#endif  // _WIN32

#ifndef _WIN32
  using PollFolderRef = int;  // what a folder's entries are read through: its descriptor

  /** The names in the folder open at `fd`, which the returned stream closes: null when it cannot be listed. */
  inline DIR * poll_read_names_(int fd, std::vector<PollDirEntry> & names, bool & hasGit, bool & hasGitignore) {
    names.clear();
    hasGit = false;
    hasGitignore = false;
    DIR * dir = ::fdopendir(fd);
    if (dir == nullptr) [[unlikely]] {
      ::close(fd);
      return nullptr;
    }
    for (struct dirent * entry; (entry = ::readdir(dir)) != nullptr;) {
      const char * name = entry->d_name;
      if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
        continue;  // skip "." and ".."
      }
      hasGit = hasGit || std::strcmp(name, ".git") == 0;
      hasGitignore = hasGitignore || std::strcmp(name, ".gitignore") == 0;
      names.push_back(PollDirEntry{.name = name, .dType = entry->d_type});
    }
    return dir;
  }
#else
  using PollFolderRef = uint64_t;  // what a folder's entries are read with: its volume serial
#endif

  /** What a walk judges and reads the entries of all its folders by: its helper threads read it too. */
  struct PollEntryRules {
    const IgnoreSet & ign;
    const std::string & below;  // each entry's path is below + its relative path
    bool follow;
    bool links;  // whether each link is to be told from its target

    /** Whether `set` ignores `abs`, `isDir` its kind; asked with -1 (not known), -1 when its kind decides. */
    FSH_FORCE_INLINE int ignored(const PollWalkBases::Set & set, const std::string & abs, int isDir) const noexcept {
      if (this->ign.empty()) {
        return 0;
      }
      const char * path = abs.c_str();
      const uint32_t * bases = set.bases.data();
      const size_t count = set.bases.size();
      return isDir < 0 ? this->ign.entryIgnoredAnyKind(path, abs.size(), bases, count, set.git.data(), set.git.size())
                       : static_cast<int>(this->ign.entryIgnored(
                           path, abs.size(), bases, count, set.git.data(), set.git.size(), isDir != 0
                         ));
    }

    /** `names` of folder `rel`, each judged by `set`, then read unless ignored: onListed(childRel, childAbs, listed,
     *  skip) per one kept, and, when `whole`, per one ignored (`skip`). */
    template <typename Cb>
    FSH_FORCE_INLINE void each(
      const PollWalkBases::Set & set,
      const std::string & rel,
      const std::vector<PollDirEntry> & names,
      PollFolderRef folder,
      bool whole,
      Cb && onListed
    ) const {
      for (const PollDirEntry & entry : names) {
        std::string childRel = rel.empty() ? entry.name : rel + "/" + entry.name;
        const std::string childAbs = this->below + childRel;
        const int ignoredAnyKind = this->ignored(set, childAbs, -1);
        bool skip = ignoredAnyKind > 0;
        if (skip && !whole) {
          continue;
        }
        PollListed listed;
#ifndef _WIN32
        const char * name = entry.name.c_str();
        struct stat st;
        if (::fstatat(folder, name, &st, this->follow ? 0 : AT_SYMLINK_NOFOLLOW) == 0) {
          poll_listed_from_stat_(st, listed);
        }
        // Following, a folder's link flag decides whether its listing is kept; otherwise only `links` asks.
        if (entry.dType == DT_LNK) {
          listed.isLink = true;
        } else if (
          entry.dType == DT_UNKNOWN && (this->links || (this->follow && listed.kind == PollListed::Kind::DIRECTORY))
        ) {
          struct stat lst;
          listed.isLink = ::fstatat(folder, name, &lst, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(lst.st_mode);
        }
#else
        poll_listed_from_entry_(entry, childAbs, this->follow, folder, listed);
#endif
        if (ignoredAnyKind < 0) [[unlikely]] {
          skip = this->ignored(set, childAbs, listed.kind == PollListed::Kind::DIRECTORY) > 0;
        }
        if (!skip || whole) {
          onListed(std::move(childRel), childAbs, listed, skip);
        }
      }
    }
  };

#ifndef _WIN32  // Windows' walk lists alone (poll_scan_tree)
  /** One folder read ahead of the walk: the entries its parent's set keeps, each named by its path below the walk's
   *  root. `judged` false: a `.git` or `.gitignore` in it may judge them, which only the walk reads. */
  struct PollFolderListing : ListAheadSlot {
    // A sleep and its wake cost more than listing a folder: on Linux a warm walk of 20,000 entries is 1.2x slower than
    // on one thread with none, 2x faster with this.
    static constexpr std::chrono::microseconds AWAKE{50};
    const PollEntryRules * rules = nullptr;
    const PollWalkBases::Set * set = nullptr;
    std::string rel;
    std::vector<PollListed> entries;
    bool opened = false;
    bool judged = false;

    void list() {
      this->entries.clear();
      this->judged = false;
      const std::string abs = this->rules->below + this->rel;
      bool hasGit = false;
      bool hasGitignore = false;
      const int fd = ::open(abs.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW);
      DIR * const dir = fd < 0 ? nullptr : poll_read_names_(fd, this->names_, hasGit, hasGitignore);
      this->opened = dir != nullptr;
      if (!this->opened) {
        return;
      }
      this->judged = !PollWalkBases::ownRules(this->rules->ign.git.get(), *this->set, hasGit, hasGitignore);
      if (this->judged) {
        this->rules->each(
          *this->set,
          this->rel,
          this->names_,
          ::dirfd(dir),
          false,
          [this](std::string && childRel, const std::string &, PollListed & listed, bool) {
            listed.name = std::move(childRel);
            this->entries.push_back(std::move(listed));
          }
        );
      }
      ::closedir(dir);
    }

   private:
    std::vector<PollDirEntry> names_;
  };

  using PollFolderAhead = ListAhead<PollFolderListing, true>;
#endif

  /** A folder a walk is to read, `rel` below its root: the set judging its entries and its listing made ahead. */
  struct PollStacked {
    std::string rel;
    uint32_t bases;
    uint64_t dev = 0;  // POSIX: its volume as the listing it is in read it; 0 not read (a bulk listing's)
#ifndef _WIN32
    PollFolderListing * listing = nullptr;
#endif
#ifdef __APPLE__
    PollBulkListing * bulk = nullptr;
#endif
  };

  /** Iterative walk under `root`; onEntry(absPath, relPath, FileMeta) per regular file, per folder too when `dirs`;
   *  `shallow`: `root`'s direct entries only. Following: `links` gets each link followed or dangling; `start` (its
   *  folders moved from) seeds the cycle guard. */
  template <typename Cb>
  inline void poll_scan_tree(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    // called once per entry: forwarding would move it on the first call
    // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
    Cb && onEntry,
    bool dirs = false,
    const WatchWalkScope & scope = WatchWalkScope(),
    bool shallow = false,
    WalkLinks * links = nullptr,
    PollWalkStart * start = nullptr,  // given when following
    bool startFollows = false  // `root` is a link to follow, else it is listed only while it is no link
  ) {
    std::vector<PollStacked> stack;
    // "" = the root directory itself, set 0 its own
    stack.push_back(PollStacked{.rel = {}, .bases = 0, .dev = start != nullptr ? start->dev : 0});
    const std::string below = watch_below_prefix(root);  // each entry's path is below + its relative path
    PollWalkBases bases(ign, scope, root);
    const PollEntryRules rules{.ign = ign, .below = below, .follow = follow, .links = links != nullptr};

    // Following, a folder is skipped only when on its own path (a cycle), so one two links reach is walked under each:
    // `above` from the outermost root to `root`, `path` from `root` to the folder listed, `frames` each stacked one's.
    PollDirIds above;
    std::vector<std::pair<uint64_t, uint64_t>> path;
    std::vector<PollFrame> frames;
    std::map<std::pair<uint64_t, uint64_t>, std::vector<PollListed>> listings;  // folders below a followed link
    if (follow) {
      above = std::move(start->above);
      frames.push_back(
        PollFrame{.depth = 0, .id = start->id, .belowLink = false, .link = false}
      );  // its dev is its plain entries' on Windows
    }

#ifndef _WIN32
    // The next folders the walk reads are listed ahead by this pool's threads (null: listed here).
    // Windows has none: there it was 1.08x faster over 8,001 folders, 1.12x slower over 2,000, for 2x the CPU.
    ThreadPool * const pool = shallow || ThreadPool::hardware_concurrency() < 2 ? nullptr : scope.helpers;
#  ifdef __APPLE__
    // The bulk listing of a folder the walk lists itself; cleared, not destroyed, between folders, so steady-state
    // staging is allocation-free.
    PollBulkListing inlineListing;
    std::unique_ptr<PollBulkAhead, PollBulkAhead::Close> bulkAhead;  // created once two folders wait in `found`
    // The folders the bulk listings found, walked in the order found, so the helpers list them in the order the walk
    // reads them; the first `offeredFound` are offered to the helpers, at most PollBulkAhead::WINDOW.
    std::deque<PollStacked> found;
    size_t offeredFound = 0;
    ThreadPool * const stackPool = follow ? pool : nullptr;  // not following, only a refused bulk listing stacks any
#  else
    ThreadPool * const stackPool = pool;
#  endif
    std::unique_ptr<PollFolderAhead, PollFolderAhead::Close> ahead;  // created once two folders wait in `stack`
#endif
    // A root that is a symlink is followed, by its own walk: never one of this walk's files.
    const auto rootLink = [&scope](const std::string & abs) {
      return scope.roots != nullptr && std::ranges::binary_search(*scope.roots, abs);
    };
    std::vector<PollDirEntry> names;  // one folder's entries, read before any is judged, cleared per folder
#ifdef _WIN32
    std::vector<uint64_t> listBuf;  // the listing's records, allocated at the first folder
#endif

    for (;;) {
#ifdef __APPLE__
      if (stack.empty() && !found.empty()) {
        stack.push_back(std::move(found.front()));
        found.pop_front();
        offeredFound -= offeredFound > 0 ? 1 : 0;
      }
#endif
      if (stack.empty()) {
        break;
      }
      if (scope.stop != nullptr && scope.stop->load(std::memory_order_relaxed)) [[unlikely]] {
        return;  // the watcher is closing (cancelWalks): what it gathered is never delivered
      }
      const PollStacked folder = std::move(stack.back());
      stack.pop_back();
      const std::string & rel = folder.rel;
      uint32_t dirBases = folder.bases;  // the set stacked with it, then its entries' once its listing is read
      uint64_t dirDev = folder.dev;  // POSIX: its volume, which a folder listed in it may leave
      const std::string dirAbs = rel.empty() ? root : below + rel;
      std::pair<uint64_t, uint64_t> dirId{0, 0};
      bool belowLink = false;
      // Opened as judged (by its parent's listing, the start by its caller): one no link then is listed only while
      // none.
      bool openFollows = rel.empty() && startFollows;
      if (follow) {
        dirId = frames.back().id;
        belowLink = frames.back().belowLink;
        openFollows = openFollows || frames.back().link;
        path.resize(frames.back().depth);
        path.push_back(dirId);
        frames.pop_back();
      }

#ifdef __APPLE__
      // Bulk enumeration carries mtime/size/ino, replacing one lstat per entry.
      // Only when !follow: the cycle guard needs st_dev, which the bulk record
      // does not carry, and following a link needs the target's stat anyway.
      // Entries stage locally so an unsupported volume can fall back cleanly
      // without having already emitted half the directory through `onEntry`.
      if (!follow) {
        PollBulkListing & listing = folder.bulk != nullptr ? *folder.bulk : inlineListing;
        if (folder.bulk != nullptr) {
          bulkAhead->take(listing);
        } else {
          poll_bulk_list_(rel, dirAbs, openFollows, listing);
        }
        if (listing.gone && scope.openAgain != nullptr && (*scope.openAgain)(dirAbs)) [[unlikely]] {
          poll_bulk_list_(rel, dirAbs, openFollows, listing);
        }
        if (!listing.opened) {
          if (folder.bulk != nullptr) {
            bulkAhead->done(listing);
          }
          continue;
        }
        if (listing.ok) {
          dirBases = bases.listed(dirBases, dirAbs, listing.hasGit, listing.hasGitignore);
          size_t mount = 0;  // the next of listing.mounts
          for (size_t k = 0; k < listing.staged.size(); ++k) {
            const auto & entry = listing.staged[k];
            const bool mounted = mount < listing.mounts.size() && listing.mounts[mount] == k;
            mount += mounted ? 1 : 0;
            const std::string & childRel = entry.first;
            const std::string childAbs = below + childRel;
            if (rules.ignored(bases.sets[dirBases], childAbs, entry.second.isDir ? 1 : 0) != 0) {
              continue;
            }
            if (entry.second.isDir) {
              if (dirs) {
                onEntry(childAbs, childRel, entry.second);
              }
              if (!shallow) {
                found.push_back(
                  PollStacked{.rel = childRel, .bases = bases.enter(dirBases, childAbs, 0, entry.second.ino, mounted)}
                );
              }
            } else if (!entry.second.link || !rootLink(childAbs)) [[likely]] {
              onEntry(childAbs, childRel, entry.second);
            }
          }
          if (folder.bulk != nullptr) {
            bulkAhead->done(listing);
          }
          if (pool != nullptr && found.size() > 1) {
            if (bulkAhead == nullptr) {
              bulkAhead.reset(PollBulkAhead::create(*pool));
            }
            for (; offeredFound < found.size() && offeredFound < PollBulkAhead::WINDOW; ++offeredFound) {
              PollStacked & next = found[offeredFound];
              next.bulk = &bulkAhead->slot();
              next.bulk->rel = next.rel;
              next.bulk->abs = below + next.rel;
              bulkAhead->offer(*next.bulk);
            }
            bulkAhead->kick();
          }
          continue;
        }
        if (folder.bulk != nullptr) {
          bulkAhead->done(listing);  // read again below, as a volume refusing bulk reads is
        }
      }
#endif

      // Following: a folder on its own path (a link back to it, a cycle), above the start, or the one no walk enters.
      const auto skippedFolder = [&](const std::pair<uint64_t, uint64_t> & id) {
        return above.contains(id) || std::ranges::find(path, id) != path.end() || id == ign.folder;
      };
      // One entry as the folder's listing gives it, under this folder's path: every per-path decision is here.
      const auto visit = [&](std::string && childRel, const std::string & childAbs, const PollListed & listed) {
        if (listed.kind == PollListed::Kind::NONE) {
          if (links && listed.isLink) {
            links->push_back(
              WalkLink{.path = childAbs, .dev = 0, .ino = 0, .isDir = false}
            );  // dangling: followed once its target appears
          }
        } else if (listed.kind == PollListed::Kind::DIRECTORY) {
          const std::pair<uint64_t, uint64_t> id{listed.dev, listed.ino};
#ifndef _WIN32
          const bool crosses = dirDev != 0 && listed.dev != dirDev;  // st_dev, as git compares them
#else
          const bool crosses = false;  // git for Windows compares no volume
#endif
          if (follow && poll_id_known_(id) && skippedFolder(id)) {
            return;
          }
          if (links && listed.isLink) {
            links->push_back(WalkLink{.path = childAbs, .dev = id.first, .ino = id.second, .isDir = true});
          }
          if (dirs) {
            onEntry(childAbs, childRel, listed.meta);
          }
          if (!shallow) {
            stack.push_back(
              PollStacked{
                .rel = std::move(childRel),
                .bases = bases.enter(dirBases, childAbs, listed.dev, listed.ino, crosses),
                .dev = listed.dev,
              }
            );
            if (follow) {
              frames.push_back(
                PollFrame{
                  .depth = path.size(),
                  .id = id,
                  .belowLink = belowLink || listed.isLink,
                  .link = listed.isLink,
                }
              );
            }
          }
        } else if (listed.kind == PollListed::Kind::REGULAR) {
          if (listed.meta.link && rootLink(childAbs)) [[unlikely]] {
            return;
          }
          if (follow && links && listed.isLink) {
            links->push_back(WalkLink{.path = childAbs, .dev = listed.dev, .ino = listed.ino, .isDir = false});
          }
          onEntry(childAbs, childRel, listed.meta);
        }
        // Other special files are skipped.
      };

#ifndef _WIN32
      if (stackPool != nullptr && stack.size() > 1) {
        // The next folders this walk reads, but those below a followed link: their listings may be kept ones.
        size_t i = stack.size() > PollFolderAhead::WINDOW ? stack.size() - PollFolderAhead::WINDOW : 0;
        bool offered = false;
        for (; i < stack.size(); ++i) {
          PollStacked & next = stack[i];
          if (next.listing != nullptr || (follow && frames[i].belowLink)) {
            continue;
          }
          if (ahead == nullptr) {
            ahead.reset(PollFolderAhead::create(*stackPool));
          }
          PollFolderListing & listing = ahead->slot();
          listing.rules = &rules;
          listing.set = &bases.sets[next.bases];
          listing.rel = next.rel;
          next.listing = &listing;
          ahead->offer(listing);
          offered = true;
        }
        if (offered) {
          ahead->kick();
        }
      }

      if (folder.listing != nullptr) {
        PollFolderListing & listing = *folder.listing;
        ahead->take(listing);
        const bool opened = listing.opened;
        const bool judged = listing.judged;
        if (opened && judged) {
          for (PollListed & listed : listing.entries) {
            const std::string childAbs = below + listed.name;
            visit(std::move(listed.name), childAbs, listed);
          }
        }
        ahead->done(listing);
        if (judged || (!opened && scope.openAgain == nullptr)) {
          continue;
        }
      }
#endif

      // A folder below a followed link may be reached again by another path: its listing is kept, ignored entries
      // too (a glob skipping one on this path may not on another), and replayed then with no syscall.
      const bool keep = follow && belowLink && poll_id_known_(dirId);
      const auto kept = keep ? listings.find(dirId) : listings.end();
      if (kept != listings.end()) {
        bool hasGit = false;
        bool hasGitignore = false;
        for (const PollListed & listed : kept->second) {
          hasGit = hasGit || listed.name == ".git";
          hasGitignore = hasGitignore || listed.name == ".gitignore";
        }
        dirBases = bases.listed(dirBases, dirAbs, hasGit, hasGitignore);
        for (const PollListed & listed : kept->second) {
          std::string childRel = rel.empty() ? listed.name : rel + "/" + listed.name;
          const std::string childAbs = below + childRel;
          if (rules.ignored(bases.sets[dirBases], childAbs, listed.kind == PollListed::Kind::DIRECTORY ? 1 : 0) == 0) {
            visit(std::move(childRel), childAbs, listed);
          }
        }
        continue;
      }

      // The names first: the folder's own `.git` and `.gitignore` decide how its entries are judged.
      bool hasGit = false;
      bool hasGitignore = false;
#ifndef _WIN32
      const auto openDir = [&] {
        return ::open(dirAbs.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | (openFollows ? 0 : O_NOFOLLOW));
      };
      int openFd = openDir();
      if (openFd < 0 && errno == ENOENT && scope.openAgain != nullptr && (*scope.openAgain)(dirAbs)) [[unlikely]] {
        openFd = openDir();
      }
      if (openFd < 0) {
        continue;
      }
      // Following, a path through a link may name another folder than the one judged (a link re-pointed since): the
      // folder opened is judged again, and listed under its own id.
      if (follow && (openFollows || belowLink) && poll_id_known_(dirId)) {
        struct stat openedSt;
        if (::fstat(openFd, &openedSt) != 0) [[unlikely]] {
          ::close(openFd);
          continue;
        }
        const std::pair<uint64_t, uint64_t> opened{
          static_cast<uint64_t>(openedSt.st_dev), static_cast<uint64_t>(openedSt.st_ino)
        };
        if (opened != dirId) [[unlikely]] {
          if (skippedFolder(opened)) {
            ::close(openFd);
            continue;
          }
          dirId = opened;
          dirDev = opened.first;
          path.back() = opened;
        }
      }
      if (dirDev == 0 && bases.volumes) [[unlikely]] {  // a folder a bulk listing found, which this volume refused
        struct stat openedSt;
        dirDev = ::fstat(openFd, &openedSt) == 0 ? static_cast<uint64_t>(openedSt.st_dev) : 0;
      }
      DIR * const dir = poll_read_names_(openFd, names, hasGit, hasGitignore);
      if (dir == nullptr) [[unlikely]] {
        continue;
      }
      const PollFolderRef dirRef = ::dirfd(dir);
#else
      if (!poll_list_dir_(dirAbs, openFollows, listBuf, names, hasGit, hasGitignore)) {
        continue;
      }
      const PollFolderRef dirRef = dirId.first;
#endif
      std::vector<PollListed> * listing = keep ? &listings[dirId] : nullptr;
      dirBases = bases.listed(dirBases, dirAbs, hasGit, hasGitignore);
      size_t nth = 0;
      rules.each(
        bases.sets[dirBases],
        rel,
        names,
        dirRef,
        keep,
        [&](std::string && childRel, const std::string & childAbs, PollListed & listed, bool skip) {
          if (!skip) {
            visit(std::move(childRel), childAbs, listed);
          }
          if (listing) {
            listed.name = names[nth++].name;  // none is left out of a whole listing
            listing->push_back(std::move(listed));
          }
        }
      );
#ifndef _WIN32
      ::closedir(dir);
#endif
    }
  }

  /** A walk's start, read once as stat reads it: its kind and meta (a link's target's, `dev` its device or volume
   *  serial), `link` whether the path itself is a link (also when it dangles: NONE). */
  inline PollListed::Kind poll_stat_start_(const std::string & path, FileMeta & meta, uint64_t & dev, bool & link) {
#ifndef _WIN32
    struct stat st;
    if (::lstat(path.c_str(), &st) != 0) {
      return PollListed::Kind::NONE;
    }
    link = S_ISLNK(st.st_mode);
    if (link && ::stat(path.c_str(), &st) != 0) {
      return PollListed::Kind::NONE;
    }
    meta = poll_meta_from_stat_(st);
    meta.isDir = S_ISDIR(st.st_mode);
    dev = static_cast<uint64_t>(st.st_dev);
    return meta.isDir       ? PollListed::Kind::DIRECTORY
      : S_ISREG(st.st_mode) ? PollListed::Kind::REGULAR
                            : PollListed::Kind::OTHER;
#else
    if (!poll_stat_(path.c_str(), true, meta, &dev, &link)) {
      return PollListed::Kind::NONE;
    }
    return meta.isDir ? PollListed::Kind::DIRECTORY : PollListed::Kind::REGULAR;
#endif
  }

  /** Visit one root (dir or single file) and every entry under it as `onEntry(abs, meta)`, folders too when `dirs`;
   * following, the cycle guard starts with the folders down from its outermost root. `belowRoot`: a folder a walk
   * reached, not a watcher root: a folder link there is entered only when following, and then in `links`; a link to a
   * file is read. Returns whether `root` resolved: false when nothing is at its path (a dangling link too). */
  template <typename Cb>
  inline bool watch_scan_root_each(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    // called once per entry: forwarding would move it on the first call
    // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
    Cb && onEntry,
    bool dirs = false,
    const WatchWalkScope & scope = WatchWalkScope(),
    bool shallow = false,
    WalkLinks * links = nullptr,
    bool belowRoot = false
  ) {
    FileMeta rootMeta;
    uint64_t rdev = 0;
    bool rlink = false;
    const PollListed::Kind kind = poll_stat_start_(root, rootMeta, rdev, rlink);
    if (scope.walked != nullptr) {
      scope.walked->startDev = rdev;
      scope.walked->note(root, rdev, rootMeta.ino);
    }
    if (kind == PollListed::Kind::REGULAR) {
      if (belowRoot && links && rlink) {
        links->push_back(WalkLink{.path = root, .dev = rdev, .ino = rootMeta.ino, .isDir = false});
      }
      onEntry(root, rootMeta);
      return true;
    }
    if (kind != PollListed::Kind::DIRECTORY) {
      const bool resolves = kind != PollListed::Kind::NONE;
      if (belowRoot && follow && links && rlink) {
        links->push_back(
          WalkLink{.path = root, .dev = resolves ? rdev : 0, .ino = resolves ? rootMeta.ino : 0, .isDir = false}
        );
      }
      return resolves;
    }
    const bool startFollows = !belowRoot || (rlink && follow);  // a root is followed whatever it is
    PollWalkStart start;
    if (follow) {
      // Windows reads no file index for a plain folder's attributes: poll_walk_start_ opens it for one.
#ifndef _WIN32
      const bool idRead = true;
#else
      const bool idRead = rlink;
#endif
      const std::pair<uint64_t, uint64_t> id{rdev, rootMeta.ino};
      // Any start below its outermost root (a scoped rescan, a nested root) has the folders down to it on its path.
      if (!poll_walk_start_(
            root, scope.start.at.empty() ? std::string() : root.substr(scope.start.at[0]), idRead ? &id : nullptr, start
          )) {
        return true;  // a link back to a folder above it: the outermost root's walk never enters it
      }
      if (ign.folder.second != 0 && start.id == ign.folder) {
        return true;  // as a walk's listing never visits it
      }
      if (belowRoot && links && rlink) {
        links->push_back(WalkLink{.path = root, .dev = rdev, .ino = rootMeta.ino, .isDir = true});
      }
    }
    if (dirs) {
      onEntry(root, rootMeta);  // the root dir itself, so a modify on it isn't a spurious "create"
    }
    start.dev = rdev;
    poll_scan_tree(
      root,
      ign,
      follow,
      [&](const std::string & abs, const std::string &, const FileMeta & meta) {
        onEntry(abs, meta);
      },
      dirs,
      scope,
      shallow,
      links,
      &start,
      startFollows
    );
    return true;
  }

  /** Scan one root into abs-path → FileMeta (watch_scan_root_each: whether it resolved).
   *  When `dirs` is set, directory entries are included (FileMeta::isDir). */
  inline bool watch_scan_root(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    std::unordered_map<std::string, FileMeta> & out,
    bool dirs = false,
    const WatchWalkScope & scope = WatchWalkScope(),
    bool shallow = false,
    WalkLinks * links = nullptr,
    bool belowRoot = false
  ) {
    return watch_scan_root_each(
      root,
      ign,
      follow,
      [&](const std::string & abs, const FileMeta & meta) {
        out[abs] = meta;
      },
      dirs,
      scope,
      shallow,
      links,
      belowRoot
    );
  }

  /** Scan every root into abs-path → FileMeta (the OS backends' baseline); `missing`: the roots not resolving. */
  inline void watch_scan_roots(
    const std::vector<std::string> & roots,
    const IgnoreSet & ign,
    bool follow,
    std::unordered_map<std::string, FileMeta> & out,
    bool dirs = false,
    bool shallow = false,
    WalkLinks * links = nullptr,
    const std::atomic<bool> * stop = nullptr,
    std::vector<std::string> * missing = nullptr,
    WatchWalkedIds * walked = nullptr,
    const std::function<bool(const std::string &)> * openAgain = nullptr
  ) {
    std::vector<WatchWalkScope> scopes;
    std::vector<char> reached;
    watch_walk_scopes(roots, stop, scopes, reached, walked);
    for (size_t i = 0; i < roots.size(); ++i) {
      if (reached[i] == 0) [[likely]] {  // a root another walk entered has its entries read
        scopes[i].openAgain = openAgain;
        const bool resolved = watch_scan_root(roots[i], ign, follow, out, dirs, scopes[i], shallow, links);
        if (!resolved && missing != nullptr) {
          missing->push_back(roots[i]);
        }
      }
    }
  }

}  // namespace fast_fs_hash

#endif
