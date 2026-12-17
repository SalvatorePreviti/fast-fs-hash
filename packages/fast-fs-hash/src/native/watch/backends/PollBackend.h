#ifndef _FAST_FS_HASH_WATCH_POLL_BACKEND_H
#define _FAST_FS_HASH_WATCH_POLL_BACKEND_H

/**
 * Portable poll / brute-force scan used by the fallback backend and by the
 * snapshot (`writeWatchSnapshot`/`getWatchEventsSince`) helpers.
 *
 * Two entry points:
 *   - poll_stat_file: stat a single path → FileMeta (used in files-set mode,
 *     which never walks arbitrary trees).
 *   - poll_scan_tree: iterative recursive walk under a root, invoking a
 *     callback per regular file. Iterative (explicit stack) so it fits the
 *     pool thread's stack; prunes ignored subtrees.
 *
 * Self-contained: uses raw stat / dirent (POSIX) and directory handles listed by
 * GetFileInformationByHandleEx (Win32), no coupling to the cache's CacheEntry layout.
 */

#include "core/ListAhead.h"
#include "core/glob.h"
#include "git/GitIgnoreCache.h"
#include "io/FfshFile.h"
#include "io/bulk-dir-scan.h"
#include "io/path-spelling.h"
#include "watch/WatchGitIgnore.h"
#include "watch/WatchSnapshotFormat.h"
#include "watch/WatchTypes.h"
#include "watch/Watcher.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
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

  /** The roots a walk's rules are relative to: `roots` sorted (null: the walk's start alone), and the start's place
   *  among them. */
  struct WatchWalkScope {
    const std::vector<std::string> * roots = nullptr;
    IgnoreBases start;
    const std::atomic<bool> * stop = nullptr;  // once true, the walk ends before its next folder: the backend stops
    // Set when a root lies under another: the roots this walk entered, by index in `roots`, whose own walks it covers.
    std::vector<char> * reached = nullptr;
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
    std::vector<char> & reached
  ) {
    scopes.clear();
    scopes.reserve(roots.size());
    bool nested = false;
    for (const auto & root : roots) {
      scopes.push_back(watch_walk_scope(roots, root));
      scopes.back().stop = stop;
      nested = nested || !scopes.back().start.at.empty();
    }
    reached.assign(roots.size(), 0);
    if (nested) [[unlikely]] {
      for (auto & scope : scopes) {
        scope.reached = &reached;
      }
    }
  }

  /** An `update` for each file of `files` under a work tree top that came or went (`tops`) and under no top below
   *  it: its git answer moved, though the file did not; one created in the same batch stays a create. These updates
   *  and each delete there in `out` are marked topMoved. */
  inline void watch_report_moved_tops(
    const std::vector<GitIgnoreCache::MovedTop> & tops,
    const std::unordered_map<std::string, FileMeta> & files,
    const std::vector<std::string> & treeRoots,
    std::vector<RawEvent> & out
  ) {
    for (const GitIgnoreCache::MovedTop & moved : tops) {
      const auto under = [&](const std::string & path) {
        return path.starts_with(moved.below) && std::ranges::none_of(moved.deeper, [&](const std::string & top) {
                 return path.starts_with(top);
               });
      };
      for (RawEvent & event : out) {
        if (event.type == WatchEventType::Delete && !event.isDir && under(event.path)) {
          event.topMoved = true;
        }
      }
      for (const auto & [path, meta] : files) {
        if (meta.isDir || !under(path) || std::ranges::none_of(treeRoots, [&](const std::string & root) {
              return watch_root_covers(root, path);
            })) {
          continue;  // a folder; outside the moved top; a deeper repository's; a listed file outside the trees, whose
                     // folder's `.git` no event of theirs sees
        }
        out.push_back(
          RawEvent{
            .path = path,
            .type = WatchEventType::Update,
            .topMoved = true,
            .size = meta.size,
            .mtime_ns = meta.mtime_ns,
          }
        );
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
    GitIgnoreCache * git = nullptr;
    const IgnoreSet * ignoreSet = nullptr;

    PollWalkBases(const IgnoreSet & ign, const WatchWalkScope & scope, const std::string & start) : ignoreSet(&ign) {
      Set & first = this->sets.emplace_back();
      first.bases = scope.start.at;
      if (scope.start.isRoot || (scope.roots == nullptr)) {
        first.bases.push_back(static_cast<uint32_t>(start.size() + (start.back() == '/' ? 0 : 1)));
      }
      if (
        (scope.roots != nullptr) && scope.roots->size() > 1 && ((scope.reached != nullptr) || ign.rootsMoveVerdicts())
      ) [[unlikely]] {
        const std::vector<std::string> & all = *scope.roots;
        const std::string below = watch_below_prefix(start);
        const auto first = std::ranges::lower_bound(all, below);
        if (first != all.end() && first->starts_with(below)) {
          this->roots = scope.roots;
          this->stack = ign.rootsMoveVerdicts();
          this->reached = scope.reached;
        }
      }
      this->git = ign.git.get();
      if (this->git != nullptr) {
        this->git->checkTopsFrom(start);
      }
      const size_t slash = start.rfind('/');
      if ((this->git != nullptr) && slash != std::string::npos && slash != 0) {
        this->git->folderFrames(start.substr(0, slash), first.git);  // the start's own files come with its listing
      }
    }

    /** The set stacked for `child`, a folder the walk enters listed under one of set `parent`. */
    uint32_t enter(uint32_t parent, const std::string & child) {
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
      if (!this->stack) {
        return parent;
      }
      Set next = this->sets[parent];
      next.bases.push_back(static_cast<uint32_t>(child.size() + 1));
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
      if (this->git->listed(folder, hasGit, hasGitignore, next.git)) {
        next.bases = this->sets[set].bases;
        this->sets.push_back(std::move(next));
        set = static_cast<uint32_t>(this->sets.size() - 1);
      }
      const Set & baseSet = this->sets[set];
      if (hasGitignore && !baseSet.git.empty()) {
        const std::string file = folder + "/.gitignore";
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

  /** UTF-16 → UTF-8. */
  inline std::string poll_narrow_(const wchar_t * w, int wlen) noexcept {
    if (wlen <= 0) {
      return std::string();
    }
    const int n = ::WideCharToMultiByte(CP_UTF8, 0, w, wlen, nullptr, 0, nullptr, nullptr);
    if (n <= 0) {
      return std::string();
    }
    std::string s(static_cast<size_t>(n), '\0');
    ::WideCharToMultiByte(CP_UTF8, 0, w, wlen, &s[0], n, nullptr, nullptr);
    return s;
  }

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
    bool ok = false;
    bool hasGit = false;
    bool hasGitignore = false;

    /** The folder `rel` and `abs` name listed, as ListAhead asks. */
    void list();
  };

  /** List folder `abs`, `rel` below the walk's root, into `out`, opened through a link there only when `follows`. */
  inline void poll_bulk_list_(const std::string & rel, const std::string & abs, bool follows, PollBulkListing & out) {
    out.staged.clear();
    out.ok = false;
    out.hasGit = false;
    out.hasGitignore = false;
    const int fd = ::open(abs.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | (follows ? 0 : O_NOFOLLOW));
    out.opened = fd >= 0;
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
      out.staged.emplace_back(std::move(childRel), meta);
    });
    ::close(fd);
  }

  inline void PollBulkListing::list() { poll_bulk_list_(this->rel, this->abs, false, *this); }

  using PollBulkAhead = ListAhead<PollBulkListing>;

#  endif

#else  // _WIN32

  /** One entry a folder's listing gave: its name, attributes, size, mtime and file index (0 when the volume gives
   *  none; a reparse point's is the link's own). */
  struct PollDirEntry {
    std::string name;
    uint32_t attrs;  // FILE_ATTRIBUTE_*, the reparse bit only on a link (fsh_win_link_tag)
    uint64_t size;
    uint64_t mtime_ns;
    uint64_t fileId;
  };

  /** The entries of `dirAbs` ("." and ".." left out) read through a handle on it into `out`, `buf` the records'
   *  scratch; `.git` and `.gitignore` noted. False when the folder cannot be opened. Unless `follow`, a link at
   *  `dirAbs` is not followed: it lists nothing. `whole`: whether no read failed midway. */
  inline bool poll_list_dir_(
    const std::string & dirAbs,
    bool follow,
    std::vector<uint64_t> & buf,
    std::vector<PollDirEntry> & out,
    bool & hasGit,
    bool & hasGitignore,
    bool * whole = nullptr
  ) {
    out.clear();
    hasGit = false;
    hasGitignore = false;
    const std::wstring w = fsh_win_file_path(dirAbs);
    if (w.empty()) {
      return false;
    }
    const HANDLE h = ::CreateFileW(
      w.c_str(),
      FILE_LIST_DIRECTORY,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | (follow ? 0 : FILE_FLAG_OPEN_REPARSE_POINT),
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    if (buf.empty()) {
      buf.resize(8192);  // 64 KB, 8-byte aligned as the records are
    }
    const auto take = [&](const auto * e, uint64_t fileId) {
      const wchar_t * wname = e->FileName;
      const int wlen = static_cast<int>(e->FileNameLength / sizeof(wchar_t));
      if (wname[0] == L'.' && (wlen == 1 || (wlen == 2 && wname[1] == L'.'))) {
        return;
      }
      hasGit = hasGit || (wlen == 4 && std::wmemcmp(wname, L".git", 4) == 0);
      hasGitignore = hasGitignore || (wlen == 10 && std::wmemcmp(wname, L".gitignore", 10) == 0);
      std::string name = poll_narrow_(wname, wlen);
      if (name.empty()) [[unlikely]] {
        return;
      }
      // A reparse point's tag is in EaSize (MS-FSCC): only a link's keeps the reparse bit.
      uint32_t attrs = static_cast<uint32_t>(e->FileAttributes);
      if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && !fsh_win_link_tag(e->EaSize)) [[unlikely]] {
        attrs &= ~static_cast<uint32_t>(FILE_ATTRIBUTE_REPARSE_POINT);
      }
      out.push_back(
        PollDirEntry{
          std::move(name),
          attrs,
          static_cast<uint64_t>(e->EndOfFile.QuadPart),
          static_cast<uint64_t>(e->LastWriteTime.QuadPart) * 100ULL,
          fileId
        }
      );
    };
    // The class with file ids, or, on a volume refusing it, the one without (ids unknown).
    bool ids = true;
    bool first = true;
    for (;;) {
      const FILE_INFO_BY_HANDLE_CLASS cls = ids ? (first ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo)
                                                : (first ? FileFullDirectoryRestartInfo : FileFullDirectoryInfo);
      if (!::GetFileInformationByHandleEx(h, cls, buf.data(), static_cast<DWORD>(buf.size() * sizeof(uint64_t)))) {
        if (first && ids && ::GetLastError() != ERROR_NO_MORE_FILES) [[unlikely]] {
          ids = false;
          continue;
        }
        if (whole != nullptr) {
          *whole = ::GetLastError() == ERROR_NO_MORE_FILES;
        }
        break;  // ERROR_NO_MORE_FILES, or a read failing midway, as FindNextFileW ends
      }
      first = false;
      const unsigned char * p = reinterpret_cast<const unsigned char *>(buf.data());
      for (;;) {
        DWORD next;
        if (ids) {
          const auto * e = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO *>(p);
          take(e, static_cast<uint64_t>(e->FileId.QuadPart));
          next = e->NextEntryOffset;
        } else {
          const auto * e = reinterpret_cast<const FILE_FULL_DIR_INFO *>(p);
          take(e, 0);
          next = e->NextEntryOffset;
        }
        if (next == 0) {
          break;
        }
        p += next;
      }
    }
    ::CloseHandle(h);
    return true;
  }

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
    stack.push_back(PollStacked{.rel = {}, .bases = 0});  // "" = the root directory itself, set 0 its own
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
        if (!listing.opened) {
          if (folder.bulk != nullptr) {
            bulkAhead->done(listing);
          }
          continue;
        }
        if (listing.ok) {
          dirBases = bases.listed(dirBases, dirAbs, listing.hasGit, listing.hasGitignore);
          for (const auto & entry : listing.staged) {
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
                found.push_back(PollStacked{.rel = childRel, .bases = bases.enter(dirBases, childAbs)});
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
            stack.push_back(PollStacked{.rel = std::move(childRel), .bases = bases.enter(dirBases, childAbs)});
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
        if (!opened || judged) {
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
      const int openFd = ::open(dirAbs.c_str(), O_RDONLY | O_CLOEXEC | O_DIRECTORY | (openFollows ? 0 : O_NOFOLLOW));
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
          path.back() = opened;
        }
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
    std::vector<std::string> * missing = nullptr
  ) {
    std::vector<WatchWalkScope> scopes;
    std::vector<char> reached;
    watch_walk_scopes(roots, stop, scopes, reached);
    for (size_t i = 0; i < roots.size(); ++i) {
      if (reached[i] == 0) [[likely]] {  // a root another walk entered has its entries read
        const bool resolved = watch_scan_root(roots[i], ign, follow, out, dirs, scopes[i], shallow, links);
        if (!resolved && missing != nullptr) {
          missing->push_back(roots[i]);
        }
      }
    }
  }

  /** git's racy-clean answer where a write after a read cannot be told from one before it (poll sees none; FSEvents'
   *  write flag may be of an earlier write or a mode change): a racy record (FileMeta::racy) keeps its content's hash
   *  (a link's: its target path); an equal stat over it is judged by content, past readUpTo it reports. One handed
   *  to poll at a swap has none until poll's first scan reads it, or an unknown one (unknown). */
  class RacyContent final {
   public:
    /** `readUpTo`: the largest file read to compare; a larger one's equal racy stat reports, a write or not. */
    explicit RacyContent(uint64_t readUpTo = UINT64_MAX) noexcept : readUpTo_(readUpTo) {}

    /** `now`, just read for `abs` over the record `old` (null: none): an update into `out` when the stat is equal
     *  and the content moved, cannot be read to tell, or is past readUpTo; the hash kept while `now` is racy. */
    void judge(const std::string & abs, const FileMeta * old, const FileMeta & now, std::vector<RawEvent> & out) {
      const bool compare = old != nullptr && old->racy && !old->isDir && !now.isDir && !old->differs(now);
      if (!compare && !now.racy) {
        if (old != nullptr && old->racy) [[unlikely]] {
          this->hashes_.erase(abs);  // a hash outlives no racy file record
        }
        return;
      }
      bool moved = compare;
      if (now.size <= this->readUpTo_) [[likely]] {
        moved = this->moved_(abs, compare, now.racy, now.link);
      } else {
        this->forget(abs);  // too large to read per record or scan: unread, as cannot be read to tell
      }
      if (moved) [[unlikely]] {
        out.push_back(
          RawEvent{
            .path = abs,
            .type = WatchEventType::Update,
            .isDir = false,
            .size = now.size,
            .mtime_ns = now.mtime_ns,
          }
        );
      }
    }

    /** `path`'s racy record may hold a write no event of which was read (WatchBaseline::unsure): its next equal stat
     *  reports an update, as a zero hash matches no content. */
    void unknown(const std::string & path) { this->hashes_.insert_or_assign(path, Hash128{}); }

    /** Each entry of `fresh` judged against its record in `before`: a rescan's diff. */
    void judgeAll(
      const std::unordered_map<std::string, FileMeta> & before,
      const std::unordered_map<std::string, FileMeta> & fresh,
      std::vector<RawEvent> & out
    ) {
      for (const auto & [path, meta] : fresh) {
        if (!meta.racy && this->hashes_.empty()) [[likely]] {
          continue;  // a compare needs a kept hash
        }
        const auto old = before.find(path);
        this->judge(path, old == before.end() ? nullptr : &old->second, meta, out);
      }
    }

    /** A deleted path's hash. */
    void forget(const std::string & path) {
      if (!this->hashes_.empty()) [[unlikely]] {
        this->hashes_.erase(path);
      }
    }

    /** `meta`, recorded for `path` silently (a baseline, no judge): hashed when it is a readable racy file record up
     *  to readUpTo without a hash. */
    void keep(const std::string & path, const FileMeta & meta) {
      if (meta.racy && !meta.isDir && meta.size <= this->readUpTo_ && !this->hashes_.contains(path)) [[unlikely]] {
        this->moved_(path, false, true, meta.link);
      }
    }

    /** Each record of a baseline no diff judges (a backend's start) kept. */
    void keepAll(const std::unordered_map<std::string, FileMeta> & known) {
      for (const auto & [path, meta] : known) {
        this->keep(path, meta);
      }
    }

    /** A hash outlives no racy record of `known`. */
    void prune(const std::unordered_map<std::string, FileMeta> & known) {
      for (auto it = this->hashes_.begin(); it != this->hashes_.end();) {
        const auto entry = known.find(it->first);
        it = entry == known.end() || !entry->second.racy ? this->hashes_.erase(it) : std::next(it);
      }
    }

   private:
    std::unordered_map<std::string, Hash128> hashes_;  // each racy file record's content
    uint64_t readUpTo_;

    /** True when `compare` and the content moved from the kept hash, or cannot be read to tell. The new hash is kept
     *  while `racy`. A `link`'s content is its target path (POSIX: Windows keeps no link racy). */
    bool moved_(const std::string & abs, bool compare, bool racy, [[maybe_unused]] bool link) {
      static constexpr size_t BUF_SIZE = 16 * 1024;  // a racy file is rare: no buffer outlives the read
      unsigned char buf[BUF_SIZE];
      Hash128 hash;
      bool read = false;
#ifdef _WIN32
      FfshFile file(abs.c_str());
      // A writer holding it without read sharing: unread now, readable later, so its next equal stat reports.
      const bool held = !file && GetLastError() == ERROR_SHARING_VIOLATION;
#else
      constexpr bool held = false;
      FfshFile file;
      if (link) [[unlikely]] {
        const ssize_t n = ::readlink(abs.c_str(), reinterpret_cast<char *>(buf), BUF_SIZE);
        if (n > 0) {
          // Seeded: a link whose target path spells a file's content never compares equal to that file.
          hash.from_xxh128_canonical(XXH3_128bits_withSeed(buf, static_cast<size_t>(n), 1));
          read = true;
        }
      } else {
        // Never blocks: the path may have become a FIFO or a device since its stat.
        file.fd = ::open(abs.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
      }
      struct stat st;
      if (file && (::fstat(file.fd, &st) != 0 || !S_ISREG(st.st_mode))) [[unlikely]] {
        file = FfshFile();
      }
#endif
      if (file) [[likely]] {
        hash_open_file(file, hash, buf, BUF_SIZE);
        read = !hash.is_zero();
      }
      const auto kept = this->hashes_.find(abs);
      const bool moved = compare && kept != this->hashes_.end() && (!read || kept->second != hash);
      if (racy && (read || held)) {
        this->hashes_.insert_or_assign(abs, held ? Hash128{} : hash);
      } else if (kept != this->hashes_.end()) {
        this->hashes_.erase(kept);
      }
      return moved;
    }
  };

  /** Classify a file `path` against `known` from an already-fetched stat result (`exists`/`meta`), meta-gating
   *  no-op modifies (`written`: the backend saw a write, watch_emit_present): create/update/delete into `out`, `known`
   *  kept in sync. */
  inline void watch_classify_meta(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool exists,
    const FileMeta & meta,
    std::vector<RawEvent> & out,
    bool written = false
  ) {
    const auto it = known.find(path);
    if (!exists) {
      if (it != known.end()) {
        out.push_back(RawEvent{.path = path, .type = WatchEventType::Delete, .isDir = it->second.isDir});
        known.erase(it);
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(
        RawEvent{
          .path = path,
          .type = WatchEventType::Create,
          .isDir = false,
          .size = meta.size,
          .mtime_ns = meta.mtime_ns,
        }
      );
    } else {
      watch_emit_present(path, it->second, meta, out, written);
      it->second = meta;
    }
  }

  /** Classify a directory `path` against `known` from an already-fetched stat
   *  result — create/delete only (dirs never "update"). */
  inline void watch_classify_dir_meta(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool exists,
    const FileMeta & meta,
    std::vector<RawEvent> & out
  ) {
    const auto it = known.find(path);
    if (!exists) {
      if (it != known.end()) {
        known.erase(it);
        out.push_back(RawEvent{.path = path, .type = WatchEventType::Delete, .isDir = true});
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(RawEvent{.path = path, .type = WatchEventType::Create, .isDir = true});
    } else {
      watch_emit_present(path, it->second, meta, out);
      it->second = meta;
    }
  }

  /** Classify a directory `path` against `known` — create/delete only (dirs never "update"). */
  inline void watch_classify_dir(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool follow,
    std::vector<RawEvent> & out
  ) {
    FileMeta meta;
    const bool exists = poll_stat_dir(path.c_str(), meta, follow);
    watch_classify_dir_meta(known, path, exists, meta, out);
  }

#ifndef _WIN32
  /** What a files-mode member's stat makes it: a file, or a folder when `directories` (meta filled); else none. */
  FSH_FORCE_INLINE bool poll_member_meta(const struct stat & st, bool directories, FileMeta & meta) noexcept {
    if (!S_ISREG(st.st_mode) && (!directories || !S_ISDIR(st.st_mode))) {
      return false;
    }
    meta = poll_meta_from_stat_(st);
    meta.isDir = S_ISDIR(st.st_mode);
    meta.listedOnly = true;
    return true;
  }
#endif

  /** Stat a files-mode member: a file, or a folder when `directories`, as the snapshot backends' baseline. A member
   *  the caller listed is followed when a symlink, as a root is. */
  inline bool poll_stat_member(const std::string & member, bool directories, FileMeta & meta) noexcept {
#ifndef _WIN32
    struct stat st;
    const bool found = ::stat(member.c_str(), &st) == 0 && poll_member_meta(st, directories, meta);
#else
    const bool found =
      poll_stat_file(member.c_str(), meta, true) || (directories && poll_stat_dir(member.c_str(), meta, true));
#endif
    meta.listedOnly = true;
    return found;
  }

  /** Whether the walks of `treeRoots` (sorted) reach `path`, `isDir` its kind, as its events are judged: the rules
   *  leave it and each folder from its innermost root down in, and, links not followed, none of them is a link (a
   *  walk lists names by lstat). Asked for listed files only: nothing else the walks miss enters a backend's data. */
  inline bool watch_tree_reaches(
    const IgnoreSet & ign, bool follow, const std::vector<std::string> & treeRoots, const std::string & path, bool isDir
  ) {
    IgnoreBases bases;
    watch_ignore_bases(treeRoots, path.c_str(), path.size(), bases);
    if (bases.isRoot) {
      return true;
    }
    if (bases.at.empty()) {
      return false;
    }
    std::vector<GitFrame> git;
    if (watch_path_ignored(ign, path.c_str(), path.size(), bases.at.data(), bases.at.size(), false, isDir, git)) {
      return false;
    }
    if (!follow) {
      std::string part;
      for (size_t i = bases.at.back(); i <= path.size(); ++i) {
        if (i == path.size() || path[i] == '/') {
          part.assign(path, 0, i);
#ifndef _WIN32
          struct stat st;
          if (::lstat(part.c_str(), &st) != 0 || S_ISLNK(st.st_mode)) {
            return false;
          }
#else
          const std::wstring wpart = fsh_win_file_path(part);
          const DWORD attrs = ::GetFileAttributesW(wpart.c_str());
          if (attrs == INVALID_FILE_ATTRIBUTES || watch_win_is_link(wpart, attrs)) {
            return false;
          }
#endif
        }
      }
    }
    return true;
  }

  /** Whether `tree` and `members` watch the entry `path`, `meta` its meta: watch_targets_cover, and for an entry a
   * listed file's stat made (`listedOnly`), under a tree root but not listed there, whether the tree reaches it. */
  inline bool watch_targets_cover_entry(
    const IgnoreSet & ign,
    bool follow,
    const std::shared_ptr<const std::vector<std::string>> & tree,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::string & path,
    const FileMeta & meta
  ) {
    if (!watch_targets_cover(tree, members, path)) {
      return false;
    }
    return !meta.listedOnly || (members && members->contains(path)) ||
      watch_tree_reaches(ign, follow, *tree, path, meta.isDir);
  }

  /** `known` against `old`, another target set's baseline (a retarget's, a restored snapshot's), over the paths both
   *  watch: create and update where old covered the path, delete where both cover it; the rest is silent. Consumes
   *  old.known: each entry matched is erased, so what is left is what `known` lost, in one pass over each side. */
  inline void watch_diff_kept(
    WatchBaseline & old,
    const std::unordered_map<std::string, FileMeta> & known,
    const IgnoreSet & ign,
    bool follow,
    const std::shared_ptr<const std::vector<std::string>> & treeRoots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    std::vector<RawEvent> & out
  ) {
    for (const auto & kv : known) {
      const auto it = old.known.find(kv.first);
      const bool covered = watch_targets_cover_entry(ign, follow, old.treeRoots, old.members, kv.first, kv.second);
      if (it == old.known.end()) {
        if (covered) {
          out.push_back(
            RawEvent{
              .path = kv.first,
              .type = WatchEventType::Create,
              .isDir = kv.second.isDir,
              .size = kv.second.size,
              .mtime_ns = kv.second.mtime_ns,
            }
          );
        }
        continue;
      }
      if (covered) {
        watch_emit_present(kv.first, it->second, kv.second, out);
      }
      old.known.erase(it);
    }
    for (const auto & kv : old.known) {
      if (
        watch_targets_cover_entry(ign, follow, treeRoots, members, kv.first, kv.second) &&
        watch_targets_cover_entry(ign, follow, old.treeRoots, old.members, kv.first, kv.second)
      ) {
        out.push_back(RawEvent{.path = kv.first, .type = WatchEventType::Delete, .isDir = kv.second.isDir});
      }
    }
  }

  /**
   * Portable poll/brute-force backend (fallback + `backend: "poll"`).
   *
   * Each scan, on a pool thread, walks the tree roots, stats each listed file the walk did not reach (never its
   * folder), diffs against the previous snapshot, then wakes the loop by its own uv_async to hand events to the core
   * and coordinate close. A start's, a swap's first and one any call waits for list folders ahead (ListAhead), but on
   * Windows; the timer's and the core's own walk alone.
   */
  class PollBackend final : public IWatchBackend {
   public:
    explicit PollBackend(Watcher * watcher) noexcept : w_(watcher) {
      uv_loop_t * loop = watcher->loop();
      uv_timer_init(loop, &this->pollTimer_);
      this->pollTimer_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->pollTimer_));

      uv_async_init(loop, &this->scanDoneAsync_, scan_done_cb_);
      this->scanDoneAsync_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->scanDoneAsync_));

      this->scanTask_.b = this;
      this->scanTask_.walk = true;
    }

    void start() override {
      this->scan_(true);  // the baseline (no events: no root was scanned before)
      this->scanEvents_.clear();
      this->w_->reportStart(this->snapshot_, this->scannedTreeRoots_, this->scannedMembers_);
    }

    void started() override {
      const uint32_t interval = this->w_->pollIntervalMs();
      uv_timer_start(&this->pollTimer_, poll_timer_cb_, interval, interval);
    }

    /** The snapshot is read under scanMu_: a scan on the pool may be writing it. */
    void writeBaseline(const std::string & key, std::string & out) override {
      const std::scoped_lock lk(this->scanMu_);
      watch_snapshot_serialize(key, this->scannedTreeRoots_, this->scannedMembers_, this->snapshot_, out);
    }

    /** Start from another backend's baseline at a swap (Watcher::swapToPoll_): the first scan, on the
     *  pool, diffs against it, so a change since that baseline is delivered; a racy record that may hold a write no
     *  event of which was read (WatchBaseline::unsure) reports an update at its first equal stat. */
    void startFrom(WatchBaseline from) {
      for (const std::string & path : from.unsure) {
        this->racy_.unknown(path);
      }
      this->snapshot_ = std::move(from.known);  // gen 0, older than every scan's: the first sweep sees each entry
      this->scannedTreeRoots_ =
        std::move(from.treeRoots);  // targets changed since are diffed as onTargetsChanged would
      this->scannedMembers_ = std::move(from.members);
      this->kickScan_(true);
      const uint32_t interval = this->w_->pollIntervalMs();
      uv_timer_start(&this->pollTimer_, poll_timer_cb_, interval, interval);
    }

    /** Nothing to rewatch: each scan reads every root by its path. */
    void onPresenceChanged(const std::vector<std::string> & /*moved*/, bool targetsChanged) override {
      if (targetsChanged) {
        this->onTargetsChanged();
      }
    }

    /** Baseline what the new targets add before the call returns, as every backend does,
     *  so a change made right after is diffed by the next scan; forget what they drop. */
    void onTargetsChanged() override {
      std::vector<RawEvent> handed;  // a finished scan's results, judged by the old targets
      {
        const std::scoped_lock lk(this->scanMu_);  // waits out a scan in flight on the pool
        handed.swap(this->scanEvents_);
        const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
        const auto oldTree = this->scannedTreeRoots_;
        const auto oldMembers = this->scannedMembers_;
        auto baseline = [&](const std::string & abs, const FileMeta & meta) {
          if (!covers_(cfg, oldTree, oldMembers, abs, meta)) {
            FileMeta fresh = meta;
            fresh.gen = this->scanGen_;
            // absent only: a path the old targets watched keeps its meta
            if (this->snapshot_.emplace(abs, fresh).second) {
              this->racy_.judge(abs, nullptr, fresh, this->scanEvents_);
            }
          }
        };
        const std::vector<std::string> & roots = *cfg.treeRoots;
        std::vector<WatchWalkScope> scopes;
        std::vector<char> reached;
        watch_walk_scopes(roots, &this->walksStopped_, scopes, reached);
        for (size_t i = 0; i < roots.size(); ++i) {
          // An old root's subtree has its baseline; an entered root's entries came with its top's walk.
          if (!watch_targets_cover(oldTree, nullptr, roots[i]) && (reached[i] == 0)) {
            watch_scan_root_each(roots[i], ignoreOf_(cfg), cfg.followSymlinks, baseline, cfg.directories, scopes[i]);
          }
        }
        if (cfg.members) {
          for (const auto & member : *cfg.members) {
            FileMeta meta;
            if ((!oldMembers || !oldMembers->contains(member)) && poll_stat_member(member, cfg.directories, meta)) {
              baseline(member, meta);
            }
          }
        }
        for (auto it = this->snapshot_.begin(); it != this->snapshot_.end();) {
          it =
            covers_(cfg, cfg.treeRoots, cfg.members, it->first, it->second) ? std::next(it) : this->snapshot_.erase(it);
        }
        this->scannedTreeRoots_ = cfg.treeRoots;
        this->scannedMembers_ = cfg.members;
      }
      // They join pending_ before the core prunes it, outside scanMu_: the batch may move tracked_, whose re-target
      // comes back here.
      this->w_->ingestSoon(handed);
    }

    /** A scan started after the request covers every change before it. */
    void requestBarrier(uint64_t) override {
      if (!this->scanBusy_ && !this->stopRequested_) {
        this->kickScan_(this->callWaits_());
      }  // else the running scan, done, starts the one covering it
    }

    void cancelWalks() noexcept override { this->walksStopped_.store(true, std::memory_order_relaxed); }

    bool beginStop() override {
      this->stopRequested_ = true;
      uv_timer_stop(&this->pollTimer_);
      return !this->scanBusy_;  // defer teardown if a scan is in flight on the pool
    }

    int handleCount() const override { return 2; }

    void closeHandles() override {
      uv_close(reinterpret_cast<uv_handle_t *>(&this->pollTimer_), handle_closed_);
      uv_close(reinterpret_cast<uv_handle_t *>(&this->scanDoneAsync_), handle_closed_);
    }

    /** Close callback for the poll backend's own handles (`.data` == this backend);
     *  recovers the Watcher and notifies it (the generic Watcher close cb can't be
     *  used — it would misread `.data` as a Watcher*). */
    static void handle_closed_(uv_handle_t * handle) {
      auto * self = static_cast<PollBackend *>(handle->data);
      self->w_->onHandleClosed(self);
    }

   private:
    struct ScanTask : AddonTask {
      PollBackend * b = nullptr;
      bool awaited = false;
      void run() noexcept override {
        this->b->scan_(this->awaited);
        uv_async_send(&this->b->scanDoneAsync_);
      }
    };

    static void poll_timer_cb_(uv_timer_t * handle) {
      auto * self = static_cast<PollBackend *>(handle->data);
      if (self->stopRequested_ || self->scanBusy_) {
        return;
      }
      self->kickScan_(false);
    }

    /** Whether a call waits for a scan after the last one: the core asks barriers of its own too. */
    bool callWaits_() const noexcept { return this->w_->barrierCalled() > this->scanCovers_; }

    /** `awaited`: someone waits for this scan (scan_). */
    void kickScan_(bool awaited) {
      this->scanBusy_ = true;
      this->scanTask_.awaited = awaited;
      this->scanCovers_ = this->w_->barrierAsked();
      this->w_->addon()->pool.enqueue(this->scanTask_);
    }

    static void scan_done_cb_(uv_async_t * handle) {
      auto * self = static_cast<PollBackend *>(handle->data);
      self->scanBusy_ = false;
      const std::vector<RawEvent> evs = std::move(self->scanEvents_);
      self->scanEvents_.clear();
      if (self->stopRequested_) {
        self->w_->onBackendStopped();  // deferred close now that the scan settled
        return;
      }
      const uint64_t covers = self->scanCovers_;  // before ingest: its JS may start another scan
      if (covers != 0 && self->w_->barrierOutstanding() != 0) {
        // Before ingest's JS can start another scan: a snapshot asked is copied as this scan left it. Delivered at the
        // next loop turn, with what ingest merges now.
        self->w_->barrierMet(covers, self);
      }
      if (!evs.empty()) {
        self->w_->ingest(evs);  // a leading-edge onChange may close us, or ask another barrier, here; an empty scan
                                // never restarts the debounce of what is pending
      }
      if (!self->stopRequested_ && !self->scanBusy_ && self->w_->barrierOutstanding() > covers) {
        self->kickScan_(self->callWaits_());  // asked while this scan ran
      }
    }

    /** `awaited`: someone waits for this scan, so its walks list ahead; another's cost no other thread's time. */
    void scan_(bool awaited) {
      const std::scoped_lock lk(this->scanMu_);
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      this->scanEvents_.clear();
      bool sameTargets = cfg.members == this->scannedMembers_ && cfg.treeRoots == this->scannedTreeRoots_;
      const bool trees = !cfg.treeRoots->empty();
      GitIgnoreCache * git = trees && cfg.ignore ? cfg.ignore->git.get() : nullptr;
      if (git != nullptr) {
        std::vector<std::string> governed;  // every tree is walked: the rules a changed file gave are read anew there
        git->checkRuleFiles(*cfg.treeRoots, governed);
      }
      for (size_t from = 0;;) {
        const uint32_t gen = ++this->scanGen_;
        if (trees) {
          this->scanTree_(cfg, sameTargets, gen, awaited ? ThreadPool::current() : nullptr);
        }
        if (cfg.members) {
          this->scanFiles_(cfg, sameTargets, trees, gen);
        }
        if (!sameTargets || trees) {
          // Mark-and-sweep: an entry no scan stamped is deleted where both target sets watch it, else forgotten.
          for (auto it = this->snapshot_.begin(); it != this->snapshot_.end();) {
            if (it->second.gen != gen) {
              if (sameTargets || covers_(cfg, cfg.treeRoots, cfg.members, it->first, it->second)) {
                this->scanEvents_.push_back(
                  RawEvent{.path = it->first, .type = WatchEventType::Delete, .isDir = it->second.isDir}
                );
              }
              it = this->snapshot_.erase(it);
            } else {
              ++it;
            }
          }
        }
        this->scannedTreeRoots_ = cfg.treeRoots;
        this->scannedMembers_ = cfg.members;
        // A `.gitignore` changed: the walk judged its folder by the old rules, so it walks again under the new.
        if ((git == nullptr) || !git_forget_changed(*git, this->scanEvents_, from, *cfg.treeRoots, nullptr))
          [[likely]] {
          break;
        }
        from = this->scanEvents_.size();
        sameTargets = true;
      }
      if (git != nullptr) {
        if (git->topsMoved()) [[unlikely]] {
          watch_report_moved_tops(git->takeMovedTops(), this->snapshot_, *cfg.treeRoots, this->scanEvents_);
        }
      }
      this->racy_.prune(this->snapshot_);
    }

    /** Stamp `abs` live with `gen`, emitting create/update against the snapshot: a path new to
     *  it is a create only where the last scan's targets watched it, else a silent baseline. `listed`: `read` came from
     *  the tree walk, a folder's listing for most entries. */
    void visit_(
      const WatchConfigSnapshot & cfg,
      const std::string & abs,
      const FileMeta & read,
      bool sameTargets,
      uint32_t gen,
      [[maybe_unused]] bool listed = false
    ) {
      const auto it = this->snapshot_.find(abs);
      const bool known = it != this->snapshot_.end();
      const bool creates =
        !known && (sameTargets || covers_(cfg, this->scannedTreeRoots_, this->scannedMembers_, abs, read));
#ifdef _WIN32
      // A listing keeps a file's size and mtime from before a write whose handle is open (NTFS catches up within about
      // 30 ms, FAT at the close): a listed file that would report (a create, a differing or racy record) is read by its
      // own stat, as the walk reads it; a silent baseline keeps the listing's, as onTargetsChanged's does. A followed
      // link or a root file was read by its own stat already, which the re-stat repeats.
      FileMeta stated;
      const bool restat = listed && !read.isDir && !read.link &&
        (creates || (known && (it->second.racy || it->second.differs(read)))) &&
        poll_stat_(abs.c_str(), cfg.followSymlinks, stated) && !stated.isDir && !stated.link;
      const FileMeta & meta = restat ? stated : read;
#else
      const FileMeta & meta = read;
#endif
      if (!known) {
        FileMeta fresh = meta;
        fresh.gen = gen;
        this->snapshot_.emplace(abs, fresh);
        this->racy_.judge(abs, nullptr, meta, this->scanEvents_);
        if (creates) {
          this->scanEvents_.push_back(
            RawEvent{
              .path = abs,
              .type = WatchEventType::Create,
              .isDir = meta.isDir,
              .size = meta.size,
              .mtime_ns = meta.mtime_ns,
            }
          );
        }
        return;
      }
      this->racy_.judge(abs, &it->second, meta, this->scanEvents_);
      watch_emit_present(abs, it->second, meta, this->scanEvents_);  // nothing for an equal stat
      it->second = meta;
      it->second.gen = gen;
    }

    /** Stat only the members: a missing one is deleted here, so an unchanged set needs no sweep. `afterWalk`: one the
     *  tree walk just stamped keeps the walk's meta (one source per scan). */
    void scanFiles_(const WatchConfigSnapshot & cfg, bool sameTargets, bool afterWalk, uint32_t gen) {
      for (const auto & member : *cfg.members) {
        if (afterWalk) {
          const auto it = this->snapshot_.find(member);
          if (it != this->snapshot_.end() && it->second.gen == gen) {
            continue;
          }
        }
        FileMeta meta;
        if (poll_stat_member(member, cfg.directories, meta)) {
          this->visit_(cfg, member, meta, sameTargets, gen);
        } else if (sameTargets) {
          const auto it = this->snapshot_.find(member);
          if (it != this->snapshot_.end()) {
            this->scanEvents_.push_back(
              RawEvent{.path = member, .type = WatchEventType::Delete, .isDir = it->second.isDir}
            );
            this->snapshot_.erase(it);
          }
        }
      }
    }

    /** Walk the roots, reusing the snapshot's key strings across ticks (and each root's walk scope until the
     *  roots change). */
    void scanTree_(const WatchConfigSnapshot & cfg, bool sameTargets, uint32_t gen, ThreadPool * helpers) {
      const std::shared_ptr<const std::vector<std::string>> & rootsPtr = cfg.treeRoots;
      const std::vector<std::string> & roots = *rootsPtr;
      if (this->scopesOf_ != rootsPtr) {
        watch_walk_scopes(roots, &this->walksStopped_, this->scopes_, this->reached_);
        this->scopesOf_ = rootsPtr;
      }
      std::ranges::fill(this->reached_, 0);
      auto visit = [&](const std::string & abs, const FileMeta & meta) {
        if (meta.link && cfg.members && cfg.members->contains(abs)) [[unlikely]] {
          return;  // a listed link is followed: scanFiles_ reads it
        }
        this->visit_(cfg, abs, meta, sameTargets, gen, true);
      };
      const IgnoreSet & ignore = ignoreOf_(cfg);
      for (size_t i = 0; i < roots.size(); ++i) {
        if (this->reached_[i] == 0) [[likely]] {  // an entered root's entries are visited
          this->scopes_[i].helpers = helpers;
          watch_scan_root_each(roots[i], ignore, cfg.followSymlinks, visit, cfg.directories, this->scopes_[i]);
        }
      }
    }

    static const IgnoreSet & ignoreOf_(const WatchConfigSnapshot & cfg) {
      static const IgnoreSet empty;
      return cfg.ignore ? *cfg.ignore : empty;
    }

    static bool covers_(
      const WatchConfigSnapshot & cfg,
      const std::shared_ptr<const std::vector<std::string>> & tree,
      const std::shared_ptr<const std::unordered_set<std::string>> & members,
      const std::string & path,
      const FileMeta & meta
    ) {
      return watch_targets_cover_entry(ignoreOf_(cfg), cfg.followSymlinks, tree, members, path, meta);
    }

    Watcher * w_;
    uv_timer_t pollTimer_;
    uv_async_t scanDoneAsync_;
    ScanTask scanTask_;

    std::unordered_map<std::string, FileMeta> snapshot_;
    RacyContent racy_;  // under scanMu_
    uint32_t scanGen_ = 0;  // bumped each tree scan; stamps live entries for mark-and-sweep
    std::mutex scanMu_;  // held by scan_ (pool or loop) and onTargetsChanged: one writer of the snapshot at a time
    // The targets the snapshot was last taken for: config snapshots are immutable, so identity means unchanged.
    std::shared_ptr<const std::vector<std::string>> scannedTreeRoots_;
    std::shared_ptr<const std::unordered_set<std::string>> scannedMembers_;
    std::vector<WatchWalkScope> scopes_;  // each root's walk scope among scopesOf_, which keeps them valid (scanTree_)
    std::vector<char> reached_;  // the roots a tick's walks entered, one per root (watch_walk_scopes)
    std::shared_ptr<const std::vector<std::string>> scopesOf_;
    uint64_t scanCovers_ = 0;  // the barrier asked when the running scan started
    std::vector<RawEvent> scanEvents_;
    bool scanBusy_ = false;
    bool stopRequested_ = false;
    /** cancelWalks: the scan on the pool ends before its next folder (the watcher is closing). */
    std::atomic<bool> walksStopped_{false};
  };

  /** What is at `path` now: roots are followed, as every backend follows them. */
  inline WatchRootPresence watch_root_presence_(const std::string & path) {
#ifndef _WIN32
    struct stat st;
    if (::stat(path.c_str(), &st) != 0 || (!S_ISDIR(st.st_mode) && !S_ISREG(st.st_mode))) {
      return {};
    }
    return {
      .kind = S_ISDIR(st.st_mode) ? WatchRootKind::Dir : WatchRootKind::File,
      .dev = static_cast<uint64_t>(st.st_dev),
      .ino = static_cast<uint64_t>(st.st_ino),
    };
#else
    FileMeta m;  // dev and ino only for a link root: another root's change of identity is seen only by its kind
    uint64_t dev = 0;
    if (!poll_stat_(path.c_str(), true, m, &dev)) {
      return {};
    }
    return {m.isDir ? WatchRootKind::Dir : WatchRootKind::File, dev, m.ino};
#endif
  }

  /** Re-stat a root: whether it moved since `last` (updated). Its own path's events are the backends', as any
   *  path's: a move only makes the backend rewatch it. */
  inline bool watch_presence_step_(const std::string & root, WatchRootPresence & last) {
    const WatchRootPresence now = watch_root_presence_(root);
    if (!last.lost && now.kind == last.kind && now.dev == last.dev && now.ino == last.ino) {
      return false;
    }
    last = now;
    return true;
  }

  inline bool Watcher::handedOver_(const RawEvent & event, size_t & merged) {
    const auto it = std::ranges::lower_bound(this->handing_, event.path, {}, &Handing::path);
    if (event.isDir || it == this->handing_.end() || it->path != event.path) [[likely]] {
      return false;
    }
    if (event.type != WatchEventType::Delete) {
      if (event.topMoved) {
        this->handing_.erase(it);  // the tree held it: poll's keeps a member it lists, so no delete comes
      }
      return false;  // else the member's own event: it says nothing of the tree
    }
    this->handing_.erase(it);  // its one delete
    FileMeta meta;
    if (!poll_stat_member(event.path, false, meta)) {
      return false;
    }
    if (event.topMoved) {
      this->merge_(
        RawEvent{.path = event.path, .type = WatchEventType::Update, .size = meta.size, .mtime_ns = meta.mtime_ns}
      );
      ++merged;
    }
    return true;
  }

  inline bool Watcher::refreshTracked_(
    bool treesMoved, const std::shared_ptr<const std::vector<std::string>> & tree, std::vector<RawEvent> * events
  ) {
    const uint64_t rulesId = this->ignore_->git->id();
    const bool rootsMoved = !this->trackedRoots_ || *this->trackedRoots_ != *tree;
    if (!treesMoved && !rootsMoved && rulesId == this->trackedRulesId_) [[likely]] {
      return false;
    }
    this->trackedRulesId_ = rulesId;
    const std::shared_ptr<const std::vector<std::string>> oldRoots = this->trackedRoots_;  // `tree` may be this field
    this->trackedRoots_ = tree;
    const std::vector<std::string> & treeRoots = *tree;
    std::vector<std::string> next = this->trackedIgnored_(treeRoots);
    if (next == this->tracked_) [[likely]] {
      return false;
    }
    std::erase_if(this->handing_, [&](const Handing & handing) {
      return !std::ranges::binary_search(next, handing.path);
    });
    bool unsure = false;
    const auto kept =
      static_cast<std::ptrdiff_t>(this->handing_.size());  // still tracked: their delete may be on its way
    FileMeta meta;
    std::vector<std::string> gained;
    std::ranges::set_difference(next, this->tracked_, std::back_inserter(gained));
    const auto * listed = this->callerMembers_.get();  // watched all along: no news
    for (std::string & path : gained) {
      const bool listedHere = listed != nullptr && listed->contains(path);
      const bool held = listedHere || (oldRoots && watch_targets_cover(oldRoots, nullptr, path));
      if (held) {
        // Whichever refresh sees it: FSEvents moves the rules on its queue before it pushes the tree's delete. Watched
        // by the tree until the rules moved, or by neither (a forced add): only that delete tells (settleUnsure_).
        const bool decides = events != nullptr && !listedHere;
        this->handing_.push_back(Handing{.path = path, .unsure = decides});  // ascending; none was tracked, so kept
        unsure = unsure || decides;
      }
      if (events == nullptr || listedHere || held) {
        continue;
      }
      if (poll_stat_member(path, false, meta)) {
        events->push_back(
          RawEvent{
            .path = std::move(path),
            .type = WatchEventType::Create,
            .isDir = false,
            .size = meta.size,
            .mtime_ns = meta.mtime_ns,
          }
        );
      }
    }
    std::ranges::inplace_merge(this->handing_, this->handing_.begin() + kept, {}, &Handing::path);
    if (unsure) [[unlikely]] {
      this->unsureSeq_ = this->barrierAsked_.load(std::memory_order_relaxed) + 1;  // every OS event before it
      this->barrierAsked_.store(this->unsureSeq_, std::memory_order_release);
      this->unsureAsk_ = true;  // asked by drainInbox_: a loop-fd backend's barrier drains into takeBatch_
      uv_async_send(&this->deliverAsync_);
    }
    if (events != nullptr) {
      std::vector<std::string> lost;
      std::ranges::set_difference(this->tracked_, next, std::back_inserter(lost));
      IgnoreBases bases;
      std::vector<GitFrame> frames;
      for (std::string & path : lost) {
        if (listed != nullptr && listed->contains(path)) {
          continue;
        }
        bool gone = !poll_stat_member(path, false, meta);  // its backend, no longer watching it, may not tell
        if (!gone) {
          watch_ignore_bases(treeRoots, path.c_str(), path.size(), bases);
          gone = watch_path_ignored(
            *this->ignore_, path.c_str(), path.size(), bases.at.data(), bases.at.size(), bases.isRoot, false, frames
          );
        }
        if (gone) {
          events->push_back(RawEvent{.path = std::move(path), .type = WatchEventType::Delete, .isDir = false});
        }
      }
    }
    this->tracked_ = std::move(next);
    return true;
  }

  inline void Watcher::settleUnsure_() {
    if (this->unsureSeq_ == 0 || this->barrierMet_ < this->unsureSeq_) [[likely]] {
      return;
    }
    this->unsureSeq_ = 0;
    FileMeta meta;
    std::vector<RawEvent> created;
    std::erase_if(this->handing_, [&](Handing & handing) {
      if (!handing.unsure) {
        return false;
      }
      if (poll_stat_member(handing.path, false, meta)) {  // no delete of the tree's came: watched by neither
        created.push_back(
          RawEvent{
            .path = std::move(handing.path),
            .type = WatchEventType::Create,
            .isDir = false,
            .size = meta.size,
            .mtime_ns = meta.mtime_ns,
          }
        );
      }
      return true;
    });
    this->mergeSoon_(created);
  }

  /** Re-key presence to the current roots: an added root recorded silently, a kept one re-stated as a check does.
   *  Returns the kept roots that moved. */
  inline std::vector<std::string> Watcher::refreshPresence_() {
    const WatchConfigSnapshot cfg = this->snapshotConfig();
    std::unordered_map<std::string, WatchRootPresence> next;
    std::vector<std::string> moved;
    if (cfg.roots) {
      for (const auto & root : *cfg.roots) {
        const auto it = this->presence_.find(root);
        if (it == this->presence_.end()) {
          next.emplace(root, watch_root_presence_(root));
        } else if (watch_presence_step_(root, next.emplace(root, it->second).first->second)) {
          moved.push_back(root);
        }
      }
    }
    this->presence_.swap(next);
    return moved;
  }

  inline void Watcher::takeRootsAway_() {
    std::vector<std::string> away;
    {
      const std::scoped_lock lk(this->inboxMu_);
      away.swap(this->rootsAway_);
    }
    for (const std::string & root : away) {
      const auto it = this->presence_.find(root);
      if (it != this->presence_.end() && it->second.kind != WatchRootKind::Absent) {
        it->second.lost = true;
      }
    }
  }

  inline void Watcher::checkPresence_(bool barrier) {
    if (this->closing_) {
      return;
    }
    if (this->backend_) {
      this->backend_->checkResolutions(barrier);
    }
    this->takeRootsAway_();
    std::vector<std::string> moved;
    for (auto & kv : this->presence_) {
      if (watch_presence_step_(kv.first, kv.second)) {
        moved.push_back(kv.first);
      }
    }
    if (!moved.empty() && this->backend_) {
      this->backend_->onPresenceChanged(moved, false);  // the files the roots took or brought
    }
    this->checkTracked_(this->checkGitState_());
  }

  inline void Watcher::takeSnapshots_(uint64_t seq, IWatchBackend * backend) {
    {
      const std::scoped_lock lk(this->inboxMu_);
      if (std::ranges::none_of(this->snapshotAsks_, [seq](const SnapshotAsk & ask) {
            return ask.bytes.empty() && ask.seq <= seq;
          })) [[likely]] {
        return;
      }
    }
    std::string bytes;
    backend->writeBaseline(this->snapshotKey_, bytes);
    const std::scoped_lock lk(this->inboxMu_);
    for (auto & ask : this->snapshotAsks_) {
      if (ask.bytes.empty() && ask.seq <= seq) {
        ask.bytes = bytes;  // never empty: a snapshot starts with its magic
      }
    }
  }

  inline void Watcher::settleSnapshots_(Napi::Env env, std::vector<SnapshotAsk> & due) const {
    for (auto & ask : due) {
      if (ask.bytes.empty() || this->closing_) {
        ask.deferred.Reject(Napi::Error::New(env, "Watcher is closed").Value());
      } else if (ask.list) {
        ask.deferred.Resolve(watch_snapshot_paths(env, ask.bytes));
      } else {
        ask.deferred.Resolve(Napi::Buffer<char>::Copy(env, ask.bytes.data(), ask.bytes.size()));
      }
    }
  }

  inline void Watcher::loadSnapshot_() {
    if (!this->snapshotPath_.empty()) {
      FfshFile file(this->snapshotPath_.c_str());
      const int64_t size = file ? file.fsize() : -1;
      if (size >= 0) {
        this->snapshotBytes_.resize(static_cast<size_t>(size));
        if (file.read_at_most(this->snapshotBytes_.data(), static_cast<size_t>(size)) != size) {
          this->snapshotBytes_.clear();
        }
      }
      if (this->snapshotBytes_.empty()) {
        this->reportError("cannot read the watch snapshot " + this->snapshotPath_, "ESNAPSHOT");
        return;
      }
    }
    std::string key;
    auto restore = std::make_unique<WatchBaseline>();
    const bool parsed = watch_snapshot_parse(this->snapshotBytes_.data(), this->snapshotBytes_.size(), key, *restore);
    std::string().swap(this->snapshotBytes_);
    if (!parsed) {
      this->reportError("not a watch snapshot, or written by another version", "ESNAPSHOT");
      return;
    }
    // The rules and options decide which entries a baseline holds and what each means: under others, an entry the old
    // rules left out would come as created.
    if (key != this->snapshotKey_) {
      this->reportError(
        "the watch snapshot was taken with other ignore, followSymlinks or directories options", "ESNAPSHOT"
      );
      return;
    }
    this->restore_ = std::move(restore);
  }

  inline void Watcher::reportRestore_(
    const std::unordered_map<std::string, FileMeta> & baseline,
    const std::shared_ptr<const std::vector<std::string>> & treeRoots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members
  ) {
    const WatchConfigSnapshot cfg = this->snapshotConfig();  // its ignore and follow: fixed for the watcher's life
    std::vector<RawEvent> evs;
    watch_diff_kept(*this->restore_, baseline, *cfg.ignore, cfg.followSymlinks, treeRoots, members, evs);
    this->restore_.reset();
    if (!evs.empty()) {
      this->pushEventsFromBackendThread(std::move(evs));
    }
  }

  inline void Watcher::swapToPoll_() {
    std::unique_ptr<IWatchBackend> old = std::move(this->backend_);
    // Stopped (synchronous on every native backend: nothing writes its baseline after), what its unread events changed
    // the first scan's diff reports.
    WatchBaseline baseline = old->handOver();
    this->fallbackWanted_.store(false, std::memory_order_release);
    auto poll = std::make_unique<PollBackend>(this);
    PollBackend * backend = poll.get();
    this->backend_ = std::move(poll);
    this->backendName_ = "poll";
    const int handles = old->handleCount();
    if (handles != 0) {
      old->closeHandles();  // onHandleClosed(old) frees it once they close
      this->retired_.emplace_back(std::move(old), handles);
    }
    backend->startFrom(std::move(baseline));
  }

}  // namespace fast_fs_hash

#endif
