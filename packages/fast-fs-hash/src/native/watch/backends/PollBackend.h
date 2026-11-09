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
 * Self-contained: uses raw stat / dirent (POSIX) and FindFirstFileW (Win32),
 * no coupling to the cache's CacheEntry layout.
 */

#include "../../io/bulk-dir-scan.h"
#include "../WatchGitIgnore.h"
#include "../WatchGlob.h"
#include "../WatchTypes.h"
#include "../Watcher.h"

#include <algorithm>
#include <cstdint>
#include <cstring>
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
  };

  inline WatchWalkScope watch_walk_scope(const std::vector<std::string> & roots, const std::string & start) {
    WatchWalkScope scope;
    scope.roots = &roots;
    watch_ignore_bases(roots, start.c_str(), start.size(), scope.start);
    return scope;
  }

  /** What judges the entries of each folder a walk lists, by index: the root bases (the start's, one more under each
   *  root it enters) and the git frames of the folder's work tree (one more under each `.gitignore` it lists, anew
   *  under each `.git`). */
  struct PollWalkBases {
    struct Set {
      std::vector<uint32_t> bases;
      std::vector<GitFrame> git;
    };
    std::vector<Set> sets;
    const std::vector<std::string> * roots = nullptr;  // null: no root below the start moves a verdict
    GitIgnoreCache * git = nullptr;

    PollWalkBases(const IgnoreSet & ign, const WatchWalkScope & scope, const std::string & start) {
      Set & first = this->sets.emplace_back();
      first.bases = scope.start.at;
      if (scope.start.isRoot || !scope.roots) {
        first.bases.push_back(static_cast<uint32_t>(start.size() + (start.back() == '/' ? 0 : 1)));
      }
      if (scope.roots && scope.roots->size() > 1 && ign.hasAnchored()) {
        this->roots = scope.roots;
      }
      this->git = ign.git.get();
      const size_t up = start.rfind('/');
      if (this->git && up != std::string::npos && up != 0) {
        this->git->folderFrames(start.substr(0, up), first.git);  // the start's own files come with its listing
      }
    }

    /** The set stacked for `child`, a folder listed under one of set `parent`. */
    uint32_t enter(uint32_t parent, const std::string & child) {
      if (!this->roots || !std::binary_search(this->roots->begin(), this->roots->end(), child)) [[likely]] {
        return parent;
      }
      Set next = this->sets[parent];
      next.bases.push_back(static_cast<uint32_t>(child.size() + 1));
      this->sets.push_back(std::move(next));
      return static_cast<uint32_t>(this->sets.size() - 1);
    }

    /** The set judging `folder`'s entries, stacked with `set`, once its listing showed `.git` or `.gitignore` in it
     *  (a `.gitignore` outside every work tree is not git's). */
    uint32_t listed(uint32_t set, const std::string & folder, bool hasGit, bool hasGitignore) {
      if (!this->git || (!hasGit && (!hasGitignore || this->sets[set].git.empty()))) [[likely]] {
        return set;
      }
      Set next;
      next.git = this->sets[set].git;
      if (!this->git->listed(folder, hasGit, hasGitignore, next.git)) {
        return set;
      }
      next.bases = this->sets[set].bases;
      this->sets.push_back(std::move(next));
      return static_cast<uint32_t>(this->sets.size() - 1);
    }
  };

#ifndef _WIN32

  FSH_FORCE_INLINE FileMeta poll_meta_from_stat_(const struct stat & st) noexcept {
    FileMeta m;
#  if defined(__APPLE__)
    m.mtime_ns =
      static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL + static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
    m.mtime_ns = static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
    m.size = static_cast<uint64_t>(st.st_size);
    m.ino = static_cast<uint64_t>(st.st_ino);
    return m;
  }

  /** Stat one path. Returns true if it is a regular file (meta filled). */
  inline bool poll_stat_file(const char * absPath, FileMeta & meta, bool follow) noexcept {
    struct stat st;
    const int rc = follow ? ::stat(absPath, &st) : ::lstat(absPath, &st);
    if (rc != 0) {
      return false;
    }
    if (!S_ISREG(st.st_mode)) {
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

  /** The ids of `root` and of each folder above it up to its outermost root (`relBase` levels up) into `ids`:
   *  false when `root` is one of those folders (a link back to an ancestor). */
  inline bool poll_dirs_to_(const std::string & root, const std::string & relBase, PollDirIds & ids) {
    struct stat st;
    if (::stat(root.c_str(), &st) != 0) {
      return true;  // gone: the walk finds nothing
    }
    const std::pair<uint64_t, uint64_t> self{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
    std::string up = root;
    for (size_t n = relBase.empty() ? 0 : std::count(relBase.begin(), relBase.end(), '/') + 1; n > 0; --n) {
      const size_t slash = up.rfind('/');
      if (slash == std::string::npos || slash == 0) {
        break;
      }
      up.resize(slash);
      if (::stat(up.c_str(), &st) == 0) {
        const std::pair<uint64_t, uint64_t> id{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
        if (id == self) {
          return false;
        }
        ids.insert(id);
      }
    }
    ids.insert(self);
    return true;
  }

  /** A followSymlinks walk's stacked folder: the ancestors' depth, its (dev, ino), whether a followed link is on its
   *  path. */
  struct PollFrame {
    size_t depth;
    std::pair<uint64_t, uint64_t> id;
    bool belowLink;
  };

  /** One folder entry as a walk listed it: kind, link flag and stat, kept to replay for another path. */
  struct PollListed {
    enum Kind : uint8_t { NONE, DIRECTORY, REGULAR, OTHER };  // NONE: the stat failed (a dangling link)
    std::string name;
    Kind kind = NONE;
    bool isLink = false;
    uint64_t dev = 0;
    FileMeta meta;
  };

  /** A stat result into a listing entry: kind, (dev, ino), metas. */
  FSH_FORCE_INLINE void poll_listed_from_stat_(const struct stat & st, PollListed & en) noexcept {
    en.kind = S_ISDIR(st.st_mode) ? PollListed::DIRECTORY : S_ISREG(st.st_mode) ? PollListed::REGULAR : PollListed::OTHER;
    en.dev = static_cast<uint64_t>(st.st_dev);
    en.meta = poll_meta_from_stat_(st);
    en.meta.isDir = en.kind == PollListed::DIRECTORY;
  }

  /** Iterative walk under `root`; cb(absPath, relPath, FileMeta) per regular file, per folder too when `dirs`;
   *  `shallow`: `root`'s direct entries only. Following: `links` gets each link followed or dangling; `entered`
   *  (moved from), the folders from the outermost root down to `root`, seeds the cycle guard. */
  template <typename Cb>
  inline void poll_scan_tree(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    Cb && cb,
    bool dirs = false,
    const WatchWalkScope & scope = WatchWalkScope(),
    bool shallow = false,
    WalkLinks * links = nullptr,
    PollDirIds * entered = nullptr
  ) {
    std::vector<std::string> stack;
    stack.emplace_back();  // "" = the root directory itself
    PollWalkBases bases(ign, scope, root);
    std::vector<uint32_t> stackBases{0};  // each stacked folder's set in `bases`

    // Following, a folder is skipped only when on its own path (a cycle), so one two links reach is walked under each:
    // `above` from the outermost root to `root`, `path` from `root` to the folder listed, `frames` each stacked one's.
    PollDirIds above;
    std::vector<std::pair<uint64_t, uint64_t>> path;
    std::vector<PollFrame> frames;
    std::map<std::pair<uint64_t, uint64_t>, std::vector<PollListed>> listings;  // folders below a followed link
    if (entered) {
      above = std::move(*entered);
    } else if (follow) {
      struct stat rst;
      if (::stat(root.c_str(), &rst) == 0) {
        above.insert({static_cast<uint64_t>(rst.st_dev), static_cast<uint64_t>(rst.st_ino)});
      }
    }
    if (follow) {
      frames.push_back(PollFrame{0, {0, 0}, false});  // the root's own id is in `above`
    }

#  if defined(__APPLE__)
    // Staging buffer for one directory's bulk records: appended once, iterated
    // once, never looked up — so a vector, not a map. Cleared (not destroyed)
    // between directories, which keeps its capacity and makes steady-state
    // staging allocation-free.
    std::vector<std::pair<std::string, FileMeta>> staged;  // childRel + meta
#  endif
    std::vector<std::pair<std::string, unsigned char>> names;  // one folder's names and d_type, cleared per folder

    while (!stack.empty()) {
      const std::string rel = std::move(stack.back());
      stack.pop_back();
      uint32_t dirBases = stackBases.back();  // the set stacked with it, then its entries' once its listing is read
      stackBases.pop_back();
      const std::string dirAbs = rel.empty() ? root : root + "/" + rel;
      std::pair<uint64_t, uint64_t> dirId{0, 0};
      bool belowLink = false;
      if (follow) {
        dirId = frames.back().id;
        belowLink = frames.back().belowLink;
        path.resize(frames.back().depth);
        path.push_back(dirId);
        frames.pop_back();
      }

#  if defined(__APPLE__)
      // Bulk enumeration carries mtime/size/ino, replacing one lstat per entry.
      // Only when !follow: the cycle guard needs st_dev, which the bulk record
      // does not carry, and following a link needs the target's stat anyway.
      // Entries stage locally so an unsupported volume can fall back cleanly
      // without having already emitted half the directory through `cb`.
      if (!follow) {
        staged.clear();
        bool hasGit = false;
        bool hasGitignore = false;
        const bool ok = fsh_bulk_scan_dir(dirAbs.c_str(), [&](const BulkDirEntry & be) {
          if (be.nameLen == 4 && memcmp(be.name, ".git", 4) == 0) {
            hasGit = true;
          } else if (be.nameLen == 10 && memcmp(be.name, ".gitignore", 10) == 0) {
            hasGitignore = true;
          }
          if (be.kind != 1 && be.kind != 2) {
            return;  // symlinks and specials are skipped, as lstat + S_ISREG does
          }
          std::string childRel =
            rel.empty() ? std::string(be.name, be.nameLen) : rel + "/" + std::string(be.name, be.nameLen);
          FileMeta m;
          m.mtime_ns = be.mtimeNs;
          m.size = be.kind == 2 ? be.size : 0;
          m.ino = be.ino;
          m.isDir = be.kind == 1;
          staged.emplace_back(std::move(childRel), m);
        });
        if (ok) {
          dirBases = bases.listed(dirBases, dirAbs, hasGit, hasGitignore);
          for (auto & entry : staged) {
            const std::string & childRel = entry.first;
            const std::string childAbs = root + "/" + childRel;
            if (!ign.empty()) {
              const PollWalkBases::Set & b = bases.sets[dirBases];
              if (
                ign.entryIgnored(
                  childAbs.c_str(),
                  childAbs.size(),
                  b.bases.data(),
                  b.bases.size(),
                  b.git.data(),
                  b.git.size(),
                  entry.second.isDir
                )
              ) {
                continue;
              }
            }
            if (entry.second.isDir) {
              if (dirs) {
                cb(childAbs, childRel, entry.second);
              }
              if (!shallow) {
                stack.push_back(childRel);
                stackBases.push_back(bases.enter(dirBases, childAbs));
              }
            } else {
              cb(childAbs, childRel, entry.second);
            }
          }
          continue;
        }
      }
#  endif

      // One entry as the folder's listing gives it, under this folder's path: every per-path decision is here.
      const auto visit = [&](std::string && childRel, const std::string & childAbs, const PollListed & en) {
        if (en.kind == PollListed::NONE) {
          if (links && en.isLink) {
            links->push_back(WalkLink{childAbs, 0, 0, false});  // dangling: followed once its target appears
          }
        } else if (en.kind == PollListed::DIRECTORY) {
          const std::pair<uint64_t, uint64_t> id{en.dev, en.meta.ino};
          if (follow && (above.count(id) || std::find(path.begin(), path.end(), id) != path.end())) {
            return;  // a symlink back to a folder on its own path: a cycle
          }
          if (follow && id == ign.folder) {
            return;
          }
          if (links && en.isLink) {
            links->push_back(WalkLink{childAbs, id.first, id.second, true});
          }
          if (dirs) {
            cb(childAbs, childRel, en.meta);
          }
          if (!shallow) {
            stack.push_back(std::move(childRel));
            stackBases.push_back(bases.enter(dirBases, childAbs));
            if (follow) {
              frames.push_back(PollFrame{path.size(), id, belowLink || en.isLink});
            }
          }
        } else if (en.kind == PollListed::REGULAR) {
          if (links && en.isLink) {
            links->push_back(WalkLink{childAbs, en.dev, en.meta.ino, false});
          }
          cb(childAbs, childRel, en.meta);
        }
        // Symlinks (when !follow) and other special files are skipped.
      };
      const auto ignored = [&](const std::string & childAbs, int isDir) {
        if (ign.empty()) {
          return 0;
        }
        const PollWalkBases::Set & b = bases.sets[dirBases];
        const char * a = childAbs.c_str();
        return isDir < 0
          ? ign.entryIgnoredAnyKind(a, childAbs.size(), b.bases.data(), b.bases.size(), b.git.data(), b.git.size())
          : static_cast<int>(
              ign.entryIgnored(a, childAbs.size(), b.bases.data(), b.bases.size(), b.git.data(), b.git.size(), isDir != 0)
            );
      };

      // A folder below a followed link may be reached again by another path: its listing is kept, ignored entries
      // too (a glob skipping one on this path may not on another), and replayed then with no syscall.
      const bool keep = follow && belowLink;
      const auto kept = keep ? listings.find(dirId) : listings.end();
      if (kept != listings.end()) {
        bool hasGit = false;
        bool hasGitignore = false;
        for (const PollListed & en : kept->second) {
          hasGit = hasGit || en.name == ".git";
          hasGitignore = hasGitignore || en.name == ".gitignore";
        }
        dirBases = bases.listed(dirBases, dirAbs, hasGit, hasGitignore);
        for (const PollListed & en : kept->second) {
          std::string childRel = rel.empty() ? en.name : rel + "/" + en.name;
          const std::string childAbs = root + "/" + childRel;
          if (!ignored(childAbs, en.kind == PollListed::DIRECTORY)) {
            visit(std::move(childRel), childAbs, en);
          }
        }
        continue;
      }

      DIR * d = ::opendir(dirAbs.c_str());
      if (!d) {
        continue;
      }
      const int dfd = ::dirfd(d);
      std::vector<PollListed> * listing = keep ? &listings[dirId] : nullptr;
      // The names first: the folder's own `.git` and `.gitignore` decide how its entries are judged.
      names.clear();
      bool hasGit = false;
      bool hasGitignore = false;
      for (struct dirent * e; (e = ::readdir(d)) != nullptr;) {
        const char * name = e->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
          continue;  // skip "." and ".."
        }
        hasGit = hasGit || std::strcmp(name, ".git") == 0;
        hasGitignore = hasGitignore || std::strcmp(name, ".gitignore") == 0;
        names.emplace_back(name, e->d_type);
      }
      dirBases = bases.listed(dirBases, dirAbs, hasGit, hasGitignore);
      for (const auto & listed : names) {
        const char * name = listed.first.c_str();
        const unsigned char dType = listed.second;
        std::string childRel = rel.empty() ? std::string(name) : rel + "/" + name;
        const std::string childAbs = root + "/" + childRel;
        const int ignoredAnyKind = ignored(childAbs, -1);
        bool skip = ignoredAnyKind > 0;
        if (skip && !listing) {
          continue;
        }

        PollListed en;
        struct stat st;
        if (::fstatat(dfd, name, &st, follow ? 0 : AT_SYMLINK_NOFOLLOW) == 0) {
          poll_listed_from_stat_(st, en);
        }
        // Following, a folder's link flag decides whether its listing is kept; otherwise only `links` asks.
        if (dType == DT_LNK) {
          en.isLink = true;
        } else if (dType == DT_UNKNOWN && (links || (follow && en.kind == PollListed::DIRECTORY))) {
          struct stat lst;
          en.isLink = ::fstatat(dfd, name, &lst, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(lst.st_mode);
        }
        if (ignoredAnyKind < 0) [[unlikely]] {
          skip = ignored(childAbs, en.kind == PollListed::DIRECTORY) > 0;
        }
        if (!skip) {
          visit(std::move(childRel), childAbs, en);
        }
        if (listing) {
          en.name = name;
          listing->push_back(std::move(en));
        }
      }
      ::closedir(d);
    }
  }

#else  // _WIN32

  /** UTF-8 → UTF-16. Returns empty on failure. */
  inline std::wstring poll_widen_(const std::string & s) noexcept {
    if (s.empty()) {
      return std::wstring();
    }
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) {
      return std::wstring();
    }
    std::wstring w(static_cast<size_t>(n), L'\0');
    ::MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &w[0], n);
    return w;
  }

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

  inline bool poll_stat_file(const char * absPath, FileMeta & meta, bool /*follow*/) noexcept {
    const std::wstring w = poll_widen_(std::string(absPath));
    if (w.empty()) {
      return false;
    }
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (!::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &fad)) {
      return false;
    }
    if (fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
      return false;
    }
    meta.mtime_ns = poll_filetime_ns_(fad.ftLastWriteTime);
    meta.size = (static_cast<uint64_t>(fad.nFileSizeHigh) << 32) | fad.nFileSizeLow;
    meta.ino = 0;
    return true;
  }

  /** Stat one path. Returns true if it is a directory (meta filled, isDir=true). */
  inline bool poll_stat_dir(const char * absPath, FileMeta & meta, bool /*follow*/) noexcept {
    const std::wstring w = poll_widen_(std::string(absPath));
    if (w.empty()) {
      return false;
    }
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (!::GetFileAttributesExW(w.c_str(), GetFileExInfoStandard, &fad)) {
      return false;
    }
    if (!(fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
      return false;
    }
    meta.mtime_ns = poll_filetime_ns_(fad.ftLastWriteTime);
    meta.size = 0;
    meta.ino = 0;
    meta.isDir = true;
    return true;
  }

  template <typename Cb>
  inline void poll_scan_tree(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    Cb && cb,
    bool dirs = false,
    const WatchWalkScope & scope = WatchWalkScope(),
    bool shallow = false,
    WalkLinks * /*links*/ = nullptr,  // only FSEvents asks
    PollDirIds * /*entered*/ = nullptr  // no cycle guard here: a cycle of followed reparse folders is not detected
  ) {
    std::vector<std::string> stack;
    stack.emplace_back();
    PollWalkBases bases(ign, scope, root);
    std::vector<uint32_t> stackBases{0};
    std::vector<WIN32_FIND_DATAW> found;  // one folder's entries, read before any is judged
    while (!stack.empty()) {
      const std::string rel = std::move(stack.back());
      stack.pop_back();
      uint32_t dirBases = stackBases.back();
      stackBases.pop_back();
      const std::string dirAbs = rel.empty() ? root : root + "/" + rel;

      std::wstring search = poll_widen_(dirAbs);
      if (search.empty()) {
        continue;
      }
      for (auto & ch : search) {
        if (ch == L'/') {
          ch = L'\\';
        }
      }
      search += L"\\*";

      WIN32_FIND_DATAW first;
      HANDLE h = ::FindFirstFileW(search.c_str(), &first);
      if (h == INVALID_HANDLE_VALUE) {
        continue;
      }
      found.clear();
      bool hasGit = false;
      bool hasGitignore = false;
      do {
        const wchar_t * wname = first.cFileName;
        if (wname[0] == L'.' && (wname[1] == L'\0' || (wname[1] == L'.' && wname[2] == L'\0'))) {
          continue;
        }
        hasGit = hasGit || std::wcscmp(wname, L".git") == 0;
        hasGitignore = hasGitignore || std::wcscmp(wname, L".gitignore") == 0;
        found.push_back(first);
      } while (::FindNextFileW(h, &first));
      ::FindClose(h);
      dirBases = bases.listed(dirBases, dirAbs, hasGit, hasGitignore);
      for (const WIN32_FIND_DATAW & fd : found) {
        const wchar_t * wname = fd.cFileName;
        int wlen = 0;
        while (wname[wlen]) {
          ++wlen;
        }
        const std::string name = poll_narrow_(wname, wlen);
        std::string childRel = rel.empty() ? name : rel + "/" + name;
        const std::string childAbs = root + "/" + childRel;
        if (!ign.empty()) {
          const PollWalkBases::Set & b = bases.sets[dirBases];
          const bool isDir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
          if (
            ign.entryIgnored(
              childAbs.c_str(), childAbs.size(), b.bases.data(), b.bases.size(), b.git.data(), b.git.size(), isDir
            )
          ) {
            continue;
          }
        }

        // Symlinks/junctions, files as well as dirs: the POSIX branch skips these
        // via lstat's S_ISREG test, so skipping only reparse *directories* here made
        // followSymlinks:false watch symlinked files on Windows and nowhere else.
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && !follow) {
          continue;
        }
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
          if (dirs) {
            FileMeta dm;
            dm.mtime_ns = poll_filetime_ns_(fd.ftLastWriteTime);
            dm.size = 0;
            dm.ino = 0;
            dm.isDir = true;
            cb(childAbs, childRel, dm);
          }
          if (!shallow) {
            stack.push_back(std::move(childRel));
            stackBases.push_back(bases.enter(dirBases, childAbs));
          }
        } else {
          FileMeta m;
          m.mtime_ns = poll_filetime_ns_(fd.ftLastWriteTime);
          m.size = (static_cast<uint64_t>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
          m.ino = 0;
          cb(childAbs, childRel, m);
        }
      }
    }
  }

#endif  // _WIN32

#ifndef _WIN32
  /** A walk's start below its outermost root that is a link goes to `links` (when given), with its target's id. */
  inline void poll_note_start_link_(const std::string & start, WalkLinks * links) {
    struct stat st;
    if (links && ::lstat(start.c_str(), &st) == 0 && S_ISLNK(st.st_mode)) {
      const bool resolves = ::stat(start.c_str(), &st) == 0;
      links->push_back(
        WalkLink{
          start,
          resolves ? static_cast<uint64_t>(st.st_dev) : 0,
          resolves ? static_cast<uint64_t>(st.st_ino) : 0,
          resolves && S_ISDIR(st.st_mode)
        }
      );
    }
  }
#endif

  /** Visit one root (dir or single file) and every entry under it as `cb(abs, meta)`, folders too when `dirs`; following,
   *  the cycle guard starts with the folders down from its outermost root. `root` itself is followed when a link;
   *  `belowRoot`: it is a folder a walk reached, not a watcher root: when a link, it is in `links`. */
  template <typename Cb>
  inline void watch_scan_root_each(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    Cb && cb,
    bool dirs = false,
    const WatchWalkScope & scope = WatchWalkScope(),
    bool shallow = false,
    WalkLinks * links = nullptr,
    bool belowRoot = false
  ) {
    FileMeta rm;
    if (poll_stat_file(root.c_str(), rm, true)) {
#ifndef _WIN32
      poll_note_start_link_(root, belowRoot ? links : nullptr);
#endif
      cb(root, rm);
      return;
    }
    PollDirIds entered;
#ifndef _WIN32
    // Any start below its outermost root (a scoped rescan, a nested root) has the folders down to it on its path.
    if (follow && !scope.start.at.empty() && !poll_dirs_to_(root, root.substr(scope.start.at[0]), entered)) {
      return;  // a link back to a folder above it: the outermost root's walk never enters it
    }
    struct stat fst;
    if (
      follow && ign.folder.second != 0 && ::stat(root.c_str(), &fst) == 0 &&
      std::pair<uint64_t, uint64_t>{static_cast<uint64_t>(fst.st_dev), static_cast<uint64_t>(fst.st_ino)} == ign.folder
    ) {
      return;  // as a walk's listing never visits it
    }
    if (belowRoot && follow) {
      poll_note_start_link_(root, links);
    }
#endif
    if (dirs) {
      FileMeta dm;
      if (poll_stat_dir(root.c_str(), dm, true)) {
        cb(root, dm);  // the root dir itself, so a modify on it isn't a spurious "create"
      }
    }
    poll_scan_tree(
      root,
      ign,
      follow,
      [&](const std::string & abs, const std::string &, const FileMeta & m) {
        cb(abs, m);
      },
      dirs,
      scope,
      shallow,
      links,
      entered.empty() ? nullptr : &entered
    );
  }

  /** Scan one root into abs-path → FileMeta.
   *  When `dirs` is set, directory entries are included (FileMeta::isDir). */
  inline void watch_scan_root(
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
    watch_scan_root_each(
      root,
      ign,
      follow,
      [&](const std::string & abs, const FileMeta & m) {
        out[abs] = m;
      },
      dirs,
      scope,
      shallow,
      links,
      belowRoot
    );
  }

  /** Scan every root into abs-path → FileMeta (the OS backends' baseline). */
  inline void watch_scan_roots(
    const std::vector<std::string> & roots,
    const IgnoreSet & ign,
    bool follow,
    std::unordered_map<std::string, FileMeta> & out,
    bool dirs = false,
    bool shallow = false,
    WalkLinks * links = nullptr
  ) {
    for (const auto & root : roots) {
      watch_scan_root(root, ign, follow, out, dirs, watch_walk_scope(roots, root), shallow, links);
    }
  }

  /** Classify a file `path` against `known` from an already-fetched stat result (`exists`/`meta`), meta-gating
   *  no-op modifies: create/update/delete into `out`, `known` kept in sync. */
  inline void watch_classify_meta(
    std::unordered_map<std::string, FileMeta> & known,
    const std::string & path,
    bool exists,
    const FileMeta & meta,
    std::vector<RawEvent> & out
  ) {
    auto it = known.find(path);
    if (!exists) {
      if (it != known.end()) {
        out.push_back(RawEvent{path, WatchEventType::Delete, it->second.isDir});
        known.erase(it);
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(RawEvent{path, WatchEventType::Create});
    } else {
      watch_emit_present(path, it->second, meta, out);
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
    auto it = known.find(path);
    if (!exists) {
      if (it != known.end()) {
        known.erase(it);
        out.push_back(RawEvent{path, WatchEventType::Delete, true});
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(RawEvent{path, WatchEventType::Create, true});
    } else {
      watch_emit_present(path, it->second, meta, out);
      it->second = meta;
    }
  }

  /** Classify a directory `path` against `known` — create/delete only (dirs never "update"). */
  inline void watch_classify_dir(
    std::unordered_map<std::string, FileMeta> & known, const std::string & path, bool follow, std::vector<RawEvent> & out
  ) {
    FileMeta meta;
    const bool exists = poll_stat_dir(path.c_str(), meta, follow);
    watch_classify_dir_meta(known, path, exists, meta, out);
  }

#ifndef _WIN32
  /** What a files-mode member's stat makes it: a file, or a folder when `directories` (meta filled); else none. */
  FSH_FORCE_INLINE bool poll_member_meta(const struct stat & st, bool directories, FileMeta & meta) noexcept {
    if (!S_ISREG(st.st_mode) && !(directories && S_ISDIR(st.st_mode))) {
      return false;
    }
    meta = poll_meta_from_stat_(st);
    meta.isDir = S_ISDIR(st.st_mode);
    return true;
  }
#endif

  /** Stat a files-mode member: a file, or a folder when `directories`, as the snapshot backends' baseline. A member
   *  the caller listed is followed when a symlink, as a root is. */
  inline bool poll_stat_member(const std::string & m, bool directories, FileMeta & meta) noexcept {
#ifndef _WIN32
    struct stat st;
    return ::stat(m.c_str(), &st) == 0 && poll_member_meta(st, directories, meta);
#else
    return poll_stat_file(m.c_str(), meta, true) || (directories && poll_stat_dir(m.c_str(), meta, true));
#endif
  }

  /**
   * Portable poll/brute-force backend (fallback + `backend: "poll"`).
   *
   * A repeating uv_timer schedules bounded scan bursts on the ThreadPool (never
   * parked — the scan returns promptly). Each scan diffs against the previous
   * snapshot on a pool thread, then wakes the loop via its own uv_async to hand
   * events to the core and coordinate close. Files-set mode stats only the known
   * members (no tree walk); tree mode walks the roots.
   */
  class PollBackend final : public IWatchBackend {
   public:
    explicit PollBackend(Watcher * w) noexcept : w_(w) {
      uv_loop_t * loop = w->loop();
      uv_timer_init(loop, &this->pollTimer_);
      this->pollTimer_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->pollTimer_));

      uv_async_init(loop, &this->scanDoneAsync_, scan_done_cb_);
      this->scanDoneAsync_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->scanDoneAsync_));

      this->scanTask_.b = this;
    }

    void start() override {
      this->scan_();  // the baseline (no events: no root was scanned before)
      this->scanEvents_.clear();
    }

    void started() override {
      const uint32_t iv = this->w_->pollIntervalMs();
      uv_timer_start(&this->pollTimer_, poll_timer_cb_, iv, iv);
    }

    /** Start from another backend's baseline at a swap (Watcher::swapToPoll_): the first scan, on the
     *  pool, diffs against it, so a change since that baseline is delivered. */
    void startFrom(WatchBaseline from) {
      this->snapshot_ = std::move(from.known);  // gen 0, older than every scan's: the first sweep sees each entry
      this->scannedRoots_ = std::move(from.roots);  // targets changed since are diffed as onTargetsChanged would
      this->scannedMembers_ = std::move(from.members);
      this->kickScan_();
      const uint32_t iv = this->w_->pollIntervalMs();
      uv_timer_start(&this->pollTimer_, poll_timer_cb_, iv, iv);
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
      std::lock_guard<std::mutex> lk(this->scanMu_);  // waits out a scan in flight on the pool
      // A finished scan's results, which may be judged by the old targets, join pending_ before the core prunes it.
      std::vector<RawEvent> handed;
      handed.swap(this->scanEvents_);
      this->w_->ingestSoon(handed);
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      const auto oldRoots = this->scannedRoots_;
      const auto oldMembers = this->scannedMembers_;
      auto baseline = [&](const std::string & abs, const FileMeta & m) {
        if (!watch_targets_cover(oldRoots, oldMembers, abs)) {
          FileMeta nm = m;
          nm.gen = this->scanGen_;
          this->snapshot_.emplace(abs, nm);  // absent only: a path the old targets watched keeps its meta
        }
      };
      if (cfg.members) {
        for (const auto & m : *cfg.members) {
          FileMeta meta;
          if (!watch_targets_cover(oldRoots, oldMembers, m) && poll_stat_member(m, cfg.directories, meta)) {
            baseline(m, meta);
          }
        }
      } else if (cfg.roots) {
        static const IgnoreSet emptyIgnore;
        const IgnoreSet & ignore = cfg.ignore ? *cfg.ignore : emptyIgnore;
        for (const auto & root : *cfg.roots) {
          if (!watch_targets_cover(oldRoots, nullptr, root)) {  // an old root's subtree has its baseline
            watch_scan_root_each(
              root, ignore, cfg.followSymlinks, baseline, cfg.directories, watch_walk_scope(*cfg.roots, root)
            );
          }
        }
      }
      for (auto it = this->snapshot_.begin(); it != this->snapshot_.end();) {
        it = watch_targets_cover(cfg.roots, cfg.members, it->first) ? std::next(it) : this->snapshot_.erase(it);
      }
      this->scannedRoots_ = cfg.roots;
      this->scannedMembers_ = cfg.members;
    }

    /** A scan started after the request covers every change before it. */
    void requestBarrier(uint64_t) override {
      if (!this->scanBusy_ && !this->stopRequested_) {
        this->kickScan_();
      }  // else the running scan, done, starts the one covering it
    }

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
    static void handle_closed_(uv_handle_t * h) {
      auto * b = static_cast<PollBackend *>(h->data);
      b->w_->onHandleClosed(b);
    }

   private:
    struct ScanTask : AddonTask {
      PollBackend * b = nullptr;
      void run() noexcept override {
        this->b->scan_();
        uv_async_send(&this->b->scanDoneAsync_);
      }
    };

    static void poll_timer_cb_(uv_timer_t * h) {
      auto * b = static_cast<PollBackend *>(h->data);
      if (b->stopRequested_ || b->scanBusy_) {
        return;
      }
      b->kickScan_();
    }

    void kickScan_() {
      this->scanBusy_ = true;
      this->scanCovers_ = this->w_->barrierAsked();
      this->w_->addon()->pool.enqueue(this->scanTask_);
    }

    static void scan_done_cb_(uv_async_t * h) {
      auto * b = static_cast<PollBackend *>(h->data);
      b->scanBusy_ = false;
      std::vector<RawEvent> evs = std::move(b->scanEvents_);
      b->scanEvents_.clear();
      if (b->stopRequested_) {
        b->w_->onBackendStopped();  // deferred close now that the scan settled
        return;
      }
      const uint64_t covers = b->scanCovers_;  // before ingest: its JS may start another scan
      if (!evs.empty()) {
        b->w_->ingest(evs);  // a leading-edge onChange may close us, or ask another barrier, here; an empty scan
                             // never restarts the debounce of what is pending
      }
      if (covers != 0 && b->w_->barrierOutstanding() != 0) {
        b->w_->barrierMet(covers);
      }
      if (!b->stopRequested_ && !b->scanBusy_ && b->w_->barrierOutstanding() > covers) {
        b->kickScan_();  // asked while this scan ran
      }
    }

    void scan_() {
      std::lock_guard<std::mutex> lk(this->scanMu_);
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      this->scanEvents_.clear();
      const bool sameTargets = cfg.members == this->scannedMembers_ && cfg.roots == this->scannedRoots_;
      const uint32_t gen = ++this->scanGen_;
      if (cfg.members) {
        this->scanFiles_(*cfg.members, cfg.directories, sameTargets, gen);
      } else if (cfg.roots) {
        static const IgnoreSet emptyIgnore;
        this->scanTree_(
          cfg.roots, cfg.ignore ? *cfg.ignore : emptyIgnore, cfg.followSymlinks, cfg.directories, sameTargets, gen
        );
      }
      if (!sameTargets || !cfg.members) {
        // Mark-and-sweep: an entry no scan stamped is deleted where both target sets watch it, else forgotten.
        for (auto it = this->snapshot_.begin(); it != this->snapshot_.end();) {
          if (it->second.gen != gen) {
            if (sameTargets || watch_targets_cover(cfg.roots, cfg.members, it->first)) {
              this->scanEvents_.push_back(RawEvent{it->first, WatchEventType::Delete, it->second.isDir});
            }
            it = this->snapshot_.erase(it);
          } else {
            ++it;
          }
        }
      }
      this->scannedRoots_ = cfg.roots;
      this->scannedMembers_ = cfg.members;
    }

    /** Stamp `abs` live with `gen`, emitting create/update against the snapshot: a path new to
     *  it is a create only where the last scan's targets watched it, else a silent baseline. */
    void visit_(const std::string & abs, const FileMeta & m, bool sameTargets, uint32_t gen) {
      auto it = this->snapshot_.find(abs);
      if (it == this->snapshot_.end()) {
        FileMeta nm = m;
        nm.gen = gen;
        this->snapshot_.emplace(abs, nm);
        if (sameTargets || watch_targets_cover(this->scannedRoots_, this->scannedMembers_, abs)) {
          this->scanEvents_.push_back(RawEvent{abs, WatchEventType::Create, m.isDir});
        }
        return;
      }
      watch_emit_present(abs, it->second, m, this->scanEvents_);
      it->second = m;
      it->second.gen = gen;
    }

    /** Stat only the members: a missing one is deleted here, so an unchanged set needs no sweep. */
    void scanFiles_(const std::unordered_set<std::string> & members, bool directories, bool sameTargets, uint32_t gen) {
      for (const auto & m : members) {
        FileMeta meta;
        if (poll_stat_member(m, directories, meta)) {
          this->visit_(m, meta, sameTargets, gen);
        } else if (sameTargets) {
          auto it = this->snapshot_.find(m);
          if (it != this->snapshot_.end()) {
            this->scanEvents_.push_back(RawEvent{m, WatchEventType::Delete, it->second.isDir});
            this->snapshot_.erase(it);
          }
        }
      }
    }

    /** Walk the roots, reusing the snapshot's key strings across ticks (and each root's walk scope until the
     *  roots change). */
    void scanTree_(
      const std::shared_ptr<const std::vector<std::string>> & rootsPtr,
      const IgnoreSet & ignore,
      bool follow,
      bool directories,
      bool sameTargets,
      uint32_t gen
    ) {
      const std::vector<std::string> & roots = *rootsPtr;
      if (this->scopesOf_ != rootsPtr) {
        this->scopes_.clear();
        this->scopes_.reserve(roots.size());
        for (const auto & root : roots) {
          this->scopes_.push_back(watch_walk_scope(roots, root));
        }
        this->scopesOf_ = rootsPtr;
      }
      auto visit = [&](const std::string & abs, const FileMeta & m) {
        this->visit_(abs, m, sameTargets, gen);
      };
      for (size_t i = 0; i < roots.size(); ++i) {
        watch_scan_root_each(roots[i], ignore, follow, visit, directories, this->scopes_[i]);
      }
    }

    Watcher * w_;
    uv_timer_t pollTimer_;
    uv_async_t scanDoneAsync_;
    ScanTask scanTask_;

    std::unordered_map<std::string, FileMeta> snapshot_;
    uint32_t scanGen_ = 0;  // bumped each tree scan; stamps live entries for mark-and-sweep
    std::mutex scanMu_;  // held by scan_ (pool or loop) and onTargetsChanged: one writer of the snapshot at a time
    // The targets the snapshot was last taken for: config snapshots are immutable, so identity means unchanged.
    std::shared_ptr<const std::vector<std::string>> scannedRoots_;
    std::shared_ptr<const std::unordered_set<std::string>> scannedMembers_;
    std::vector<WatchWalkScope> scopes_;  // each root's walk scope among scopesOf_, which keeps them valid (scanTree_)
    std::shared_ptr<const std::vector<std::string>> scopesOf_;
    uint64_t scanCovers_ = 0;  // the barrier asked when the running scan started
    std::vector<RawEvent> scanEvents_;
    bool scanBusy_ = false;
    bool stopRequested_ = false;
  };

  /** What is at `path` now: roots are followed, as every backend follows them. */
  inline WatchRootPresence watch_root_presence_(const std::string & path) {
#ifndef _WIN32
    struct stat st;
    if (::stat(path.c_str(), &st) != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
      return {};
    }
    return {
      S_ISDIR(st.st_mode) ? WatchRootKind::Dir : WatchRootKind::File,
      static_cast<uint64_t>(st.st_dev),
      static_cast<uint64_t>(st.st_ino)
    };
#else
    FileMeta m;  // ino is 0 here: only a change of kind is seen
    if (poll_stat_dir(path.c_str(), m, true)) {
      return {WatchRootKind::Dir, 0, m.ino};
    }
    return poll_stat_file(path.c_str(), m, true) ? WatchRootPresence{WatchRootKind::File, 0, m.ino} : WatchRootPresence{};
#endif
  }

  /** Re-stat a root: whether it moved since `last` (updated). Its own path's events are the backends', as any
   *  path's: a move only makes the backend rewatch it. */
  inline bool watch_presence_step_(const std::string & root, WatchRootPresence & last) {
    const WatchRootPresence now = watch_root_presence_(root);
    if (now.kind == last.kind && now.dev == last.dev && now.ino == last.ino) {
      return false;
    }
    last = now;
    return true;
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

  inline void Watcher::checkPresence_(bool barrier) {
    if (this->closing_) {
      return;
    }
    if (this->backend_) {
      this->backend_->checkResolutions(barrier);
    }
    std::vector<std::string> moved;
    for (auto & kv : this->presence_) {
      if (watch_presence_step_(kv.first, kv.second)) {
        moved.push_back(kv.first);
      }
    }
    if (!moved.empty() && this->backend_) {
      this->backend_->onPresenceChanged(moved, false);  // the files the roots took or brought
    }
  }

  inline void Watcher::swapToPoll_() {
    std::unique_ptr<IWatchBackend> old = std::move(this->backend_);
    old->beginStop();  // synchronous on every native backend: nothing writes its baseline after this
    WatchBaseline baseline = old->takeBaseline();  // what its unread events changed, the first scan's diff reports
    this->fallbackWanted_.store(false, std::memory_order_release);
    auto poll = std::make_unique<PollBackend>(this);
    PollBackend * p = poll.get();
    this->backend_ = std::move(poll);
    this->backendName_ = "poll";
    const int handles = old->handleCount();
    if (handles != 0) {
      old->closeHandles();  // onHandleClosed(old) frees it once they close
      this->retired_.emplace_back(std::move(old), handles);
    }
    p->startFrom(std::move(baseline));
  }

}  // namespace fast_fs_hash

#endif
