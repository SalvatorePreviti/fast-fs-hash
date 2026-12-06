/**
 * count-files-core.h — portable, allocation-light directory entry counter + sizer.
 *
 * Walks a directory (or, when recursive, its whole subtree) using raw dirent
 * (POSIX) / FindFirstFileW (Win32). The entry type comes from readdir's `d_type`
 * (only falling back to lstat on DT_UNKNOWN), so counting never stats per entry.
 * Filtering (basename globs + extension suffixes) and the `max` early-exit are
 * applied inline during the walk.
 *
 * By default every directory entry is counted (files + dirs + symlinks + …,
 * incl. dotfiles), matching `readdir`. `onlyFiles` restricts to regular files
 * (a symlink is not a regular file, matching `Dirent.isFile()`); `skipHidden`
 * drops dot-prefixed names (and, when recursive, dot-directories). Symlinked
 * directories are never descended.
 *
 * macOS fast path: the default (count everything, one level, unfiltered) reads
 * the entry count straight from APFS/HFS+ directory metadata via
 * getattrlist(ATTR_DIR_ENTRYCOUNT) — an O(1) read, no enumeration. Falls back to
 * the walk when the attribute is unavailable (network / FAT / missing dir).
 *
 * `dir_stats_run` additionally breaks the count into files/dirs/others and sums
 * regular-file sizes (a BigInt on the JS side). It stats only regular files for
 * their size (POSIX, relative to the open folder); on Win32 the size is already in WIN32_FIND_DATAW.
 *
 * A subdirectory is opened by name under its parent's open folder, without following a link (POSIX), so neither it nor
 * a folder above it swapped for a link after the listing is walked; a root that is a link is followed.
 *
 * Tolerant: an unreadable root (or subdir, when recursive) contributes 0 rather
 * than throwing. Self-contained: no coupling to the watcher/cache layers.
 */

#ifndef _FAST_FS_HASH_COUNT_FILES_CORE_H
#define _FAST_FS_HASH_COUNT_FILES_CORE_H

#include "includes.h"

#include <algorithm>
#include <memory>
#include <string>
#include <vector>

// Vendored git/rsync-style glob matcher (deps/wildmatch), same as the watcher.
#include "io/bulk-dir-scan.h"
#include "wildmatch.h"

#ifndef _WIN32
#  include <dirent.h>
#  include <fcntl.h>
#  include <sys/stat.h>
#  include <unistd.h>
#endif
#ifdef __APPLE__
#  include <sys/attr.h>
#endif

namespace fast_fs_hash {

  /** Basename globs cross nothing (no `/` in a basename); the watcher's flags but for its leading-folder match. */
  static constexpr int COUNT_GLOB_FLAGS = WM_PATHNAME | WM_WILDSTAR;

  /** Parsed, JS-normalized filter/traversal config (see the JS wrapper). */
  struct CountFilesOptions {
    const std::vector<std::string> * globs;  // basename globs; empty = no glob filter
    const std::vector<std::string> * exts;  // leading-dot extensions (".ts"); empty = no ext filter
    const std::vector<std::string> * excludeGlobs;  // basename globs rejected, and not descended into; empty = none
    uint64_t max;  // 0 = unlimited; else stop once reached
    bool recursive;  // descend into subdirectories
    bool onlyFiles;  // count only regular files (exclude dirs / symlinks / …)
    bool skipHidden;  // drop dot-prefixed names (and don't descend dotdirs)
  };

  struct CountFilesResult {
    uint64_t count = 0;
  };

  struct DirStatsResult {
    uint64_t count = 0;  // total matched entries (files + dirs + others)
    uint64_t files = 0;  // regular files
    uint64_t dirs = 0;  // directories
    uint64_t others = 0;  // symlinks / fifos / sockets / …
    uint64_t bytes = 0;  // sum of regular-file sizes; returned to JS as a BigInt
  };

  /** True when any filter is configured. Hoisted out of scan loops: with no
   *  filter the name length is never needed, which saves a strlen per entry. */
  FSH_FORCE_INLINE bool count_has_filter_(const CountFilesOptions & opts) noexcept {
    return !opts.exts->empty() || !opts.globs->empty() || !opts.excludeGlobs->empty();
  }

#ifndef _WIN32
  /** Basename length. BSD/macOS carry it in the dirent, so no strlen is needed. */
  FSH_FORCE_INLINE size_t count_dirent_namlen_(const struct dirent * entry) noexcept {
#  if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__) || \
    defined(__DragonFly__)
    return entry->d_namlen;
#  else
    return ::strlen(entry->d_name);
#  endif
  }
#endif

  /** Does `name` match an `exclude` glob? Its own function because an excluded directory is not
   *  descended into either: carving a subtree out is what the option is for, and skipping the
   *  walk is also the cheaper answer. Callers hoist `!excludeGlobs->empty()` out of their loop. */
  inline bool count_name_excluded_(const char * name, const CountFilesOptions & opts) noexcept {
    return std::ranges::any_of(*opts.excludeGlobs, [name](const std::string & glob) {
      return ::wildmatch(glob.c_str(), name, COUNT_GLOB_FLAGS) == WM_MATCH;
    });
  }

  /** Does `name` (length `len`) pass the extension + glob filters? `exclude` wins over `globs`,
   *  so a name can be selected broadly and carved out precisely. */
  inline bool count_name_matches_(const char * name, size_t len, const CountFilesOptions & opts) noexcept {
    const auto & exts = *opts.exts;
    if (!exts.empty()) {
      bool ok = false;
      for (const auto & ext : exts) {
        const size_t extLen = ext.size();
        if (len >= extLen && memcmp(name + (len - extLen), ext.data(), extLen) == 0) {
          ok = true;
          break;
        }
      }
      if (!ok) {
        return false;
      }
    }
    if (count_name_excluded_(name, opts)) {
      return false;
    }
    const auto & globs = *opts.globs;
    if (!globs.empty()) {
      return std::ranges::any_of(globs, [name](const std::string & glob) {
        return ::wildmatch(glob.c_str(), name, COUNT_GLOB_FLAGS) == WM_MATCH;
      });
    }
    return true;
  }

#ifndef _WIN32

#  ifdef __APPLE__

  /** macOS O(1) entry count via getattrlist(ATTR_DIR_ENTRYCOUNT). Returns false
   *  (→ caller enumerates) when the path is missing or the volume doesn't supply
   *  the attribute (network / FAT / …). Counts every entry except "."/"..". */
  inline bool count_dir_entrycount_apple_(const char * path, uint32_t & out) noexcept {
    struct attrlist attrs;
    memset(&attrs, 0, sizeof(attrs));
    attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
    attrs.commonattr = ATTR_CMN_RETURNED_ATTRS;  // must be requested first; always returned
    attrs.dirattr = ATTR_DIR_ENTRYCOUNT;

    struct __attribute__((aligned(4), packed)) {
      uint32_t length;
      attribute_set_t returned;
      uint32_t entrycount;
    } buf;

    if (::getattrlist(path, &attrs, &buf, sizeof(buf), 0) != 0) {
      return false;  // missing / inaccessible
    }
    if ((buf.returned.dirattr & ATTR_DIR_ENTRYCOUNT) == 0) {
      return false;  // volume didn't supply the entry count
    }
    out = buf.entrycount;
    return true;
  }

#  endif

  /** A listed folder its queued subfolders open under; closed once the last of them is opened. */
  struct CountOpenDir {
    int fd;
    DIR * dir = nullptr;  // owns `fd` once set
    explicit CountOpenDir(int openFd) noexcept : fd(openFd) {}
    CountOpenDir(const CountOpenDir &) = delete;
    CountOpenDir & operator=(const CountOpenDir &) = delete;
    ~CountOpenDir() {
      if (this->dir != nullptr) {
        ::closedir(this->dir);
      } else {
        ::close(this->fd);
      }
    }
  };

  /** A folder to walk: a root by its path (`parent` null; a link is followed), or a subfolder by its name under its
   *  parent's open folder, never by path: one swapped for a link after the listing, or any folder above it, is never
   *  followed. */
  struct CountQueued {
    std::shared_ptr<CountOpenDir> parent;
    std::string name;
  };

  /** `queued`'s folder opened; its hold on the parent dropped. */
  inline int count_open_queued_(CountQueued & queued) noexcept {
    const int fd = queued.parent
      ? ::openat(queued.parent->fd, queued.name.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
      : ::open(queued.name.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    queued.parent.reset();
    return fd;
  }

  /** The roots, the first on top. */
  inline std::vector<CountQueued> count_queue_roots_(const std::vector<std::string> & roots) {
    std::vector<CountQueued> stack;
    stack.reserve(roots.size());
    for (auto it = roots.rbegin(); it != roots.rend(); ++it) {
      stack.push_back(CountQueued{.parent = nullptr, .name = *it});
    }
    return stack;
  }

  inline void count_files_run(
    const std::vector<std::string> & roots, const CountFilesOptions & opts, CountFilesResult & res
  ) noexcept {
#  ifdef __APPLE__
    // Fast path: the default (count every entry of a single level, unfiltered) →
    // read the count straight from directory metadata. Any miss (missing dir /
    // unsupported volume) drops through to the enumeration, which is always correct.
    if (!opts.recursive && !opts.onlyFiles && !opts.skipHidden && !count_has_filter_(opts)) {
      uint64_t total = 0;
      bool ok = true;
      for (const auto & root : roots) {
        uint32_t n;
        if (!count_dir_entrycount_apple_(root.c_str(), n)) {
          ok = false;
          break;
        }
        total += n;
        if (opts.max != 0 && total >= opts.max) {
          total = opts.max;
          break;
        }
      }
      if (ok) {
        res.count = total;
        return;
      }
    }
#  endif

    const bool hasFilter = count_has_filter_(opts);
    const bool hasExclude = !opts.excludeGlobs->empty();
    std::vector<CountQueued> stack = count_queue_roots_(roots);  // scan roots left-to-right

    while (!stack.empty()) {
      CountQueued queued = std::move(stack.back());
      stack.pop_back();
      const int fd = count_open_queued_(queued);
      if (fd < 0) {
        continue;
      }
      DIR * dirStream = ::fdopendir(fd);
      if (dirStream == nullptr) {
        ::close(fd);
        continue;
      }
      std::shared_ptr<CountOpenDir> self;  // made at the first subfolder queued, which it outlives this listing for

      struct dirent * entry;
      while ((entry = ::readdir(dirStream)) != nullptr) {
        const char * name = entry->d_name;
        if (name[0] == '.') {
          if (name[1] == '\0' || (name[1] == '.' && name[2] == '\0')) {
            continue;  // "." / ".."
          }
          if (opts.skipHidden) {
            continue;  // dotfile / dotdir
          }
        }

        // 1 = dir, 2 = regular file, 3 = other (symlink/fifo/…), 0 = ask lstat
        int kind = 0;
#  ifdef DT_DIR
        switch (entry->d_type) {
          case DT_DIR: kind = 1; break;
          case DT_REG: kind = 2; break;
          case DT_UNKNOWN: kind = 0; break;
          default: kind = 3; break;
        }
#  endif
        if (kind == 0) {
          struct stat st;
          if (::fstatat(::dirfd(dirStream), name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            continue;
          }
          kind = S_ISDIR(st.st_mode) ? 1 : (S_ISREG(st.st_mode) ? 2 : 3);
        }

        if (kind == 1 && opts.recursive && !(hasExclude && count_name_excluded_(name, opts))) {
          if (!self) {
            self = std::make_shared<CountOpenDir>(fd);
            self->dir = dirStream;
          }
          stack.push_back(CountQueued{.parent = self, .name = name});  // descend real dirs only
        }
        if (opts.onlyFiles && kind != 2) {
          continue;  // restrict to regular files
        }

        if (!hasFilter || count_name_matches_(name, count_dirent_namlen_(entry), opts)) {
          ++res.count;
          if (opts.max != 0 && res.count >= opts.max) {
            if (!self) {
              ::closedir(dirStream);
            }
            return;
          }
        }
      }
      if (!self) {
        ::closedir(dirStream);
      }
    }
  }

  /** Like count_files_run but also breaks the count into files/dirs/others and
   *  sums regular-file sizes. Only regular files are stat'd for their size. */
  inline void dir_stats_run(
    const std::vector<std::string> & roots, const CountFilesOptions & opts, DirStatsResult & res
  ) noexcept {
    const bool hasFilter = count_has_filter_(opts);
    const bool hasExclude = !opts.excludeGlobs->empty();
    std::vector<CountQueued> stack = count_queue_roots_(roots);

    while (!stack.empty()) {
      CountQueued queued = std::move(stack.back());
      stack.pop_back();
      const int fd = count_open_queued_(queued);
      if (fd < 0) {
        continue;
      }

#  ifdef __APPLE__
      // Bulk enumeration replaces one lstat per file with a shared syscall, stopping at `max`. Accumulate locally so
      // a mid-iteration failure can be discarded, the folder then read again by readdir from its start.
      const uint64_t budget = opts.max == 0 ? 0 : opts.max - res.count;  // res.count < opts.max while the walk runs
      DirStatsResult bulk;
      std::vector<std::string> subdirs;
      const bool ok = fsh_bulk_scan_fd(fd, [&](const BulkDirEntry & entry) -> bool {
        const char * name = entry.name;
        const size_t nlen = entry.nameLen;
        const int kind = entry.kind;
        if (opts.skipHidden && name[0] == '.') {
          return true;
        }
        if (kind == 1 && opts.recursive && !(hasExclude && count_name_excluded_(name, opts))) {
          subdirs.emplace_back(name, nlen);
        }
        if (opts.onlyFiles && kind != 2) {
          return true;
        }
        if (hasFilter && !count_name_matches_(name, nlen, opts)) {
          return true;
        }
        if (kind == 2) {
          ++bulk.files;
          bulk.bytes += entry.size;
        } else if (kind == 1) {
          ++bulk.dirs;
        } else {
          ++bulk.others;
        }
        ++bulk.count;
        return budget == 0 || bulk.count < budget;
      });
      if (ok) {
        res.count += bulk.count;
        res.files += bulk.files;
        res.dirs += bulk.dirs;
        res.others += bulk.others;
        res.bytes += bulk.bytes;
        if (budget != 0 && bulk.count >= budget) {
          ::close(fd);
          return;
        }
        if (subdirs.empty()) {
          ::close(fd);
          continue;
        }
        const auto self = std::make_shared<CountOpenDir>(fd);
        for (auto & subdir : subdirs) {
          stack.push_back(CountQueued{.parent = self, .name = std::move(subdir)});
        }
        continue;
      }
#  endif

      DIR * dirStream = ::fdopendir(fd);
      if (dirStream == nullptr) {
        ::close(fd);
        continue;
      }
#  ifdef __APPLE__
      ::rewinddir(dirStream);  // the failed bulk read moved the offset
#  endif
      std::shared_ptr<CountOpenDir> self;  // made at the first subfolder queued, which it outlives this listing for

      struct dirent * entry;
      while ((entry = ::readdir(dirStream)) != nullptr) {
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
          if (::fstatat(::dirfd(dirStream), name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            continue;
          }
          haveStat = true;
          kind = S_ISDIR(st.st_mode) ? 1 : (S_ISREG(st.st_mode) ? 2 : 3);
        }

        if (kind == 1 && opts.recursive && !(hasExclude && count_name_excluded_(name, opts))) {
          if (!self) {
            self = std::make_shared<CountOpenDir>(fd);
            self->dir = dirStream;
          }
          stack.push_back(CountQueued{.parent = self, .name = name});  // descend real dirs only
        }
        if (opts.onlyFiles && kind != 2) {
          continue;
        }
        if (hasFilter && !count_name_matches_(name, count_dirent_namlen_(entry), opts)) {
          continue;
        }

        if (kind == 2) {
          if (!haveStat && ::fstatat(::dirfd(dirStream), name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            continue;  // vanished mid-scan → skip (tolerant)
          }
          ++res.files;
          res.bytes += static_cast<uint64_t>(st.st_size);
        } else if (kind == 1) {
          ++res.dirs;
        } else {
          ++res.others;
        }
        ++res.count;
        if (opts.max != 0 && res.count >= opts.max) {
          if (!self) {
            ::closedir(dirStream);
          }
          return;
        }
      }
      if (!self) {
        ::closedir(dirStream);
      }
    }
  }

#else  // _WIN32

  /** UTF-16 → UTF-8. */
  inline std::string count_narrow_(const wchar_t * w, int wlen) noexcept {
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

  /** UTF-8 → UTF-16 with `/` lowered to `\`. Returns empty on failure. */
  inline std::wstring count_widen_(const std::string & s) noexcept {
    if (s.empty()) {
      return std::wstring();
    }
    const int n = ::MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) {
      return std::wstring();
    }
    std::wstring w(static_cast<size_t>(n), L'\0');
    ::MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &w[0], n);
    for (auto & ch : w) {
      if (ch == L'/') {
        ch = L'\\';
      }
    }
    return w;
  }

  inline void count_files_run(
    const std::vector<std::string> & roots, const CountFilesOptions & o, CountFilesResult & res
  ) noexcept {
    const bool hasFilter = count_has_filter_(o);
    const bool hasExclude = !o.excludeGlobs->empty();
    std::vector<std::string> stack(roots.rbegin(), roots.rend());  // scan roots left-to-right

    while (!stack.empty()) {
      const std::string dir = std::move(stack.back());
      stack.pop_back();

      std::wstring search = count_widen_(dir);
      if (search.empty()) {
        continue;
      }
      search += L"\\*";

      WIN32_FIND_DATAW fd;
      HANDLE h = ::FindFirstFileW(search.c_str(), &fd);
      if (h == INVALID_HANDLE_VALUE) {
        continue;
      }
      do {
        const wchar_t * wname = fd.cFileName;
        if (wname[0] == L'.') {
          if (wname[1] == L'\0' || (wname[1] == L'.' && wname[2] == L'\0')) {
            continue;  // "." / ".."
          }
          if (o.skipHidden) {
            continue;
          }
        }

        // A listing's dwReserved0 holds a reparse point's tag: only a link is neither descended nor a file, as Node's
        // lstat reads it.
        const bool isDir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        const bool isLink =
          (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fsh_win_link_tag(fd.dwReserved0);
        const bool isFile = !isDir && !isLink;
        const bool descend = isDir && !isLink && o.recursive;

        // UTF-16 → UTF-8 allocates, so only convert when the name is really used:
        // to build a subdirectory path, or to run a filter over it.
        if (!descend && !hasFilter) {
          if (o.onlyFiles && !isFile) {
            continue;
          }
          ++res.count;
          if (o.max != 0 && res.count >= o.max) {
            ::FindClose(h);
            return;
          }
          continue;
        }

        int wlen = 0;
        while (wname[wlen]) {
          ++wlen;
        }
        const std::string name = count_narrow_(wname, wlen);

        // `hasExclude` implies `hasFilter`, so `name` is always converted by the time we get here.
        if (descend && !(hasExclude && count_name_excluded_(name.c_str(), o))) {
          stack.push_back(dir + "/" + name);  // descend real dirs only, never reparse points
        }
        if (o.onlyFiles && !isFile) {
          continue;
        }

        if (!hasFilter || count_name_matches_(name.c_str(), name.size(), o)) {
          ++res.count;
          if (o.max != 0 && res.count >= o.max) {
            ::FindClose(h);
            return;
          }
        }
      } while (::FindNextFileW(h, &fd));
      ::FindClose(h);
    }
  }

  /** Like count_files_run but also breaks the count into files/dirs/others and
   *  sums regular-file sizes — free from WIN32_FIND_DATAW, no extra stat. */
  inline void dir_stats_run(
    const std::vector<std::string> & roots, const CountFilesOptions & o, DirStatsResult & res
  ) noexcept {
    const bool hasFilter = count_has_filter_(o);
    const bool hasExclude = !o.excludeGlobs->empty();
    std::vector<std::string> stack(roots.rbegin(), roots.rend());

    while (!stack.empty()) {
      const std::string dir = std::move(stack.back());
      stack.pop_back();

      std::wstring search = count_widen_(dir);
      if (search.empty()) {
        continue;
      }
      search += L"\\*";

      WIN32_FIND_DATAW fd;
      HANDLE h = ::FindFirstFileW(search.c_str(), &fd);
      if (h == INVALID_HANDLE_VALUE) {
        continue;
      }
      do {
        const wchar_t * wname = fd.cFileName;
        if (wname[0] == L'.') {
          if (wname[1] == L'\0' || (wname[1] == L'.' && wname[2] == L'\0')) {
            continue;
          }
          if (o.skipHidden) {
            continue;
          }
        }

        const bool isDir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        const bool isLink =
          (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fsh_win_link_tag(fd.dwReserved0);
        const bool isFile = !isDir && !isLink;

        int wlen = 0;
        while (wname[wlen]) {
          ++wlen;
        }
        const std::string name = count_narrow_(wname, wlen);

        if (isDir && !isLink && o.recursive && !(hasExclude && count_name_excluded_(name.c_str(), o))) {
          stack.push_back(dir + "/" + name);
        }
        if (o.onlyFiles && !isFile) {
          continue;
        }
        if (hasFilter && !count_name_matches_(name.c_str(), name.size(), o)) {
          continue;
        }

        if (isFile) {
          ++res.files;
          res.bytes += (static_cast<uint64_t>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
        } else if (isLink) {
          ++res.others;  // a link (fsh_win_link_tag)
        } else {
          ++res.dirs;  // real directory
        }
        ++res.count;
        if (o.max != 0 && res.count >= o.max) {
          ::FindClose(h);
          return;
        }
      } while (::FindNextFileW(h, &fd));
      ::FindClose(h);
    }
  }

#endif  // _WIN32

}  // namespace fast_fs_hash

#endif
