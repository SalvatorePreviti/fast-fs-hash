/**
 * prune-files-core.h — portable, allocation-light directory pruner.
 *
 * Enumerates the direct regular files of a directory (or directories), groups
 * them into units, orders units newest-first by mtime, and deletes the surplus
 * per a retention policy (keep at most N, drop older than a cutoff, keep under a
 * byte budget — most-restrictive wins). Only regular files are ever candidates;
 * directories/symlinks are never touched and subdirs are never entered.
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
 * Eviction order: units sort newest-first for the retention policy, but deletion
 * runs oldest-first so a `maxDeletes` cap sheds the stalest files, not the freshest.
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_CORE_H
#define _FAST_FS_HASH_PRUNE_FILES_CORE_H

// Reuses CountFilesOptions, count_name_matches_, the Win32 widen/narrow helpers,
// and count_dir_entrycount_apple_ (the macOS O(1) entry count).
#include "count-files-core.h"

#include <algorithm>
#include <string>
#include <unordered_map>
#include <vector>

#ifndef _WIN32
#  include <sys/statvfs.h>
#endif

namespace fast_fs_hash {

  /** Parsed, JS-normalized prune policy (see the JS wrapper). */
  struct PruneOptions {
    const std::vector<std::string> * globs;  // candidate basename globs; empty = no glob filter
    const std::vector<std::string> * exts;  // candidate leading-dot extensions; empty = no ext filter
    const std::vector<std::string> * groupSuffixes;  // unit-defining suffixes; empty = one file per unit
    uint64_t maxCount;  // keep at most N newest units; 0 = disabled
    uint64_t olderThanMs;  // evict units whose newest mtime < this (unix ms); 0 = disabled
    uint64_t maxTotalBytes;  // keep newest units until cumulative bytes would exceed; 0 = disabled
    uint64_t minFreeBytes;  // evict oldest until the volume has ≥ this many bytes free; 0 = disabled
    uint64_t maxDeletes;  // cap files deleted per call (bound latency); 0 = unlimited
    uint64_t minEntries;  // skip unless the dir holds ≥ this many entries; 0 = auto (maxCount+1 in count-only)
    bool dryRun;  // tally what would be deleted, delete nothing
    bool skipHidden;  // dot-prefixed names are not candidates (defaults ON in JS — deleting dotfiles is unrecoverable)
    bool removeAll;  // no retention: every candidate is evicted (the removeFiles{,Sync} entry point)
  };

  struct PruneResult {
    uint64_t scanned = 0;  // candidate files examined (0 when the guard skipped the scan)
    uint64_t deleted = 0;  // files unlinked (or, in dryRun, that would be)
    uint64_t deletedBytes = 0;  // sum of deleted files' sizes; returned to JS as a BigInt
    uint64_t errors = 0;  // files slated for deletion that could not be unlinked (in-use / permission)
    uint64_t kept = 0;  // candidate files deliberately retained (survivors + maxDeletes leftovers)
  };

  /** One candidate file. mtime/size are filled lazily (free from FindData on Win32). */
  struct PruneEntry {
    std::string path;  // full path (for stat / unlink)
    uint64_t mtimeMs;  // unix ms
    uint64_t size;  // bytes
    size_t nameOff;  // index in `path` where the basename begins (for suffix-strip grouping)
  };

  /** Group key = the full path with the LONGEST matching `groupSuffixes` entry removed
   *  (so `.mjs.map` wins over `.map`); no match ⇒ the path is its own key. The directory
   *  is part of the key so equal basenames under different roots stay distinct units. */
  inline std::string prune_group_key_(const std::string & path, size_t nameOff, const std::vector<std::string> & suffixes) {
    const size_t len = path.size();
    const size_t nameLen = len - nameOff;  // a suffix must fit inside the basename
    size_t best = 0;
    for (const auto & s : suffixes) {
      const size_t sl = s.size();
      if (sl > best && nameLen >= sl && memcmp(path.data() + (len - sl), s.data(), sl) == 0) {
        best = sl;
      }
    }
    return std::string(path, 0, len - best);
  }

#ifndef _WIN32

  inline uint64_t prune_mtime_ms_(const struct stat & st) noexcept {
#  if defined(__APPLE__)
    return static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000ULL +
      static_cast<uint64_t>(st.st_mtimespec.tv_nsec) / 1000000ULL;
#  else
    return static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000ULL + static_cast<uint64_t>(st.st_mtim.tv_nsec) / 1000000ULL;
#  endif
  }

  /** Gather candidate regular files (names only — no mtime/size stat yet). */
  inline void prune_enumerate_(
    const std::string & dir, const CountFilesOptions & filter, std::vector<PruneEntry> & out
  ) noexcept {
    DIR * d = ::opendir(dir.c_str());
    if (!d) {
      return;
    }
    struct dirent * e;
    while ((e = ::readdir(d)) != nullptr) {
      const char * name = e->d_name;
      if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
        continue;  // "." / ".."
      }
      if (filter.skipHidden && name[0] == '.') {
        continue;
      }
      int kind = 0;  // 2 = regular file, other = skip, 0 = ask lstat
#  ifdef DT_DIR
      switch (e->d_type) {
        case DT_REG: kind = 2; break;
        case DT_UNKNOWN: kind = 0; break;
        default: kind = 1; break;  // dir / symlink / … → not a candidate
      }
#  endif
      if (kind == 1) {
        continue;  // d_type already says "not a file"
      }
      // Filter on the name before building the path: a rejected entry then costs
      // no allocation at all (the Win32 branch below is ordered the same way).
      if (!count_name_matches_(name, ::strlen(name), filter)) {
        continue;
      }
      std::string full = dir + "/" + name;
      if (kind == 0) {
        struct stat st;
        if (::lstat(full.c_str(), &st) != 0 || !S_ISREG(st.st_mode)) {
          continue;
        }
      }
      out.push_back(PruneEntry{std::move(full), 0, 0, dir.size() + 1});
    }
    ::closedir(d);
  }

#  if defined(__APPLE__)
  /** Bulk variant of {@link prune_enumerate_}: getattrlistbulk hands back name,
   *  type, size AND mtime together, so this fills each entry completely and the
   *  caller can skip the per-file lstat pass entirely. False (caller falls back
   *  to readdir + stat) when the volume has no bulk support. */
  inline bool prune_enumerate_bulk_(
    const std::string & dir, const CountFilesOptions & filter, std::vector<PruneEntry> & out
  ) noexcept {
    return fsh_bulk_scan_dir(dir.c_str(), [&](const BulkDirEntry & e) {
      if (e.kind != 2) {
        return;  // regular files only, same as the readdir path
      }
      if (filter.skipHidden && e.name[0] == '.') {
        return;
      }
      if (!count_name_matches_(e.name, e.nameLen, filter)) {
        return;
      }
      out.push_back(PruneEntry{dir + "/" + std::string(e.name, e.nameLen), e.mtimeNs / 1000000ULL, e.size, dir.size() + 1});
    });
  }
#  endif

  /** Fill mtime/size; false if the file vanished or is no longer a regular file. */
  inline bool prune_stat_entry_(PruneEntry & e) noexcept {
    struct stat st;
    if (::lstat(e.path.c_str(), &st) != 0 || !S_ISREG(st.st_mode)) {
      return false;
    }
    e.size = static_cast<uint64_t>(st.st_size);
    e.mtimeMs = prune_mtime_ms_(st);
    return true;
  }

  inline bool prune_unlink_(const std::string & p) noexcept { return ::unlink(p.c_str()) == 0; }

  /** Free bytes on `path`'s filesystem (available to an unprivileged user). */
  inline bool prune_free_bytes_(const std::string & path, uint64_t & out) noexcept {
    struct statvfs s;
    if (::statvfs(path.c_str(), &s) != 0) {
      return false;
    }
    out = static_cast<uint64_t>(s.f_bavail) * static_cast<uint64_t>(s.f_frsize);
    return true;
  }

#else  // _WIN32

  /** Gather candidate regular files with mtime/size filled (both free from FindData). */
  inline void prune_enumerate_(
    const std::string & dir, const CountFilesOptions & filter, std::vector<PruneEntry> & out
  ) noexcept {
    std::wstring search = count_widen_(dir);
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
      // Regular files only — never directories or reparse points (symlinks/junctions).
      if (fd.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) {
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
      pe.path = dir + "/" + name;
      pe.nameOff = dir.size() + 1;
      pe.size = (static_cast<uint64_t>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
      pe.mtimeMs = ft.QuadPart / 10000ULL - 11644473600000ULL;  // 100ns since 1601 → ms since 1970
      out.push_back(std::move(pe));
    } while (::FindNextFileW(h, &fd));
    ::FindClose(h);
  }

  inline bool prune_unlink_(const std::string & p) noexcept {
    std::wstring w = count_widen_(p);
    return !w.empty() && ::DeleteFileW(w.c_str()) != 0;
  }

  /** Free bytes on `path`'s volume (available to the caller). */
  inline bool prune_free_bytes_(const std::string & path, uint64_t & out) noexcept {
    std::wstring w = count_widen_(path);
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

#endif  // _WIN32

  /** One prune unit: a file, or a suffix-strip group of files that prune together. */
  struct PruneUnit {
    uint64_t mtimeMs = 0;  // newest member's mtime
    uint64_t size = 0;  // sum of member sizes
    std::vector<uint32_t> members;
  };

  inline void prune_files_run(const std::vector<std::string> & roots, const PruneOptions & o, PruneResult & res) noexcept {
    const bool countOnly =
      !o.removeAll && o.maxCount != 0 && o.olderThanMs == 0 && o.maxTotalBytes == 0 && o.minFreeBytes == 0;
    // In count-only mode nothing can exceed the budget below maxCount+1 entries.
    uint64_t guard = o.minEntries;
    if (guard == 0 && countOnly) {
      guard = o.maxCount + 1;
    }

#if defined(__APPLE__)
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
        return;
      }
    }
#endif

    const CountFilesOptions filter{o.globs, o.exts, 0, false, true, o.skipHidden};
    std::vector<PruneEntry> entries;
    bool statsFilled = false;  // true when enumeration already supplied mtime/size

#if defined(__APPLE__)
    // Bulk enumeration carries mtime/size, so it replaces the readdir pass AND
    // the per-file lstat below in one go. All-or-nothing across roots: a volume
    // without bulk support must not leave half the entries filled.
    statsFilled = true;
    for (const auto & root : roots) {
      if (!prune_enumerate_bulk_(root, filter, entries)) {
        statsFilled = false;
        entries.clear();
        break;
      }
    }
#endif
    if (!statsFilled) {
      for (const auto & root : roots) {
        prune_enumerate_(root, filter, entries);
      }
    }

    // Cheap guard (post-enumeration, names only): below threshold → nothing to prune.
    if (guard != 0 && entries.size() < guard) {
      return;
    }

#ifndef _WIN32
    // Fill mtime/size now that we know pruning is worthwhile; drop vanished files.
    if (!statsFilled) {
      size_t w = 0;
      for (size_t i = 0, n = entries.size(); i < n; ++i) {
        if (prune_stat_entry_(entries[i])) {
          if (w != i) {
            entries[w] = std::move(entries[i]);
          }
          ++w;
        }
      }
      entries.resize(w);
    }
#endif

    res.scanned = entries.size();
    if (entries.empty()) {
      return;
    }

    // Build units — one per file, or grouped by suffix-strip key.
    std::vector<PruneUnit> units;
    if (o.groupSuffixes->empty()) {
      units.reserve(entries.size());
      for (uint32_t i = 0, n = static_cast<uint32_t>(entries.size()); i < n; ++i) {
        units.push_back(PruneUnit{entries[i].mtimeMs, entries[i].size, {i}});
      }
    } else {
      std::unordered_map<std::string, uint32_t> byKey;
      byKey.reserve(entries.size());
      for (uint32_t i = 0, n = static_cast<uint32_t>(entries.size()); i < n; ++i) {
        const PruneEntry & e = entries[i];
        std::string key = prune_group_key_(e.path, e.nameOff, *o.groupSuffixes);
        auto it = byKey.find(key);
        uint32_t ui;
        if (it == byKey.end()) {
          ui = static_cast<uint32_t>(units.size());
          byKey.emplace(std::move(key), ui);
          units.emplace_back();
        } else {
          ui = it->second;
        }
        PruneUnit & u = units[ui];
        u.members.push_back(i);
        u.size += e.size;
        if (e.mtimeMs > u.mtimeMs) {
          u.mtimeMs = e.mtimeMs;
        }
      }
    }

    // Newest-first, then flag keep/evict per policy (most-restrictive wins).
    std::sort(units.begin(), units.end(), [](const PruneUnit & a, const PruneUnit & b) noexcept {
      return a.mtimeMs > b.mtimeMs;
    });

    std::vector<char> evict(units.size(), 0);
    uint64_t running = 0;  // cumulative size of kept units (for the byte budget)
    uint64_t freed = 0;  // bytes that eviction will free (for the free-space target)
    for (size_t i = 0, n = units.size(); i < n; ++i) {
      const PruneUnit & u = units[i];
      bool ev = o.removeAll || (o.maxCount != 0 && i >= o.maxCount) || (o.olderThanMs != 0 && u.mtimeMs < o.olderThanMs) ||
        (o.maxTotalBytes != 0 && running + u.size > o.maxTotalBytes);
      if (ev) {
        evict[i] = 1;
        freed += u.size;
      } else {
        running += u.size;
      }
    }

    // Disk-pressure: evict additional oldest units until the volume would have
    // enough free space (measured on the first root's filesystem).
    if (o.minFreeBytes != 0) {
      uint64_t freeNow;
      if (prune_free_bytes_(roots[0], freeNow)) {
        for (size_t k = units.size(); k-- > 0 && freeNow + freed < o.minFreeBytes;) {
          if (!evict[k]) {
            evict[k] = 1;
            freed += units[k].size;
          }
        }
      }
    }

    for (size_t i = 0, n = units.size(); i < n; ++i) {
      if (!evict[i]) {
        res.kept += units[i].members.size();
      }
    }

    // Delete evicted units OLDEST-first — `units` is newest-first, so a maxDeletes
    // budget spent from the front would retain the stalest files, the opposite of
    // what every retention policy here asks for.
    for (size_t i = units.size(); i-- > 0;) {
      if (!evict[i]) {
        continue;
      }
      for (uint32_t idx : units[i].members) {
        const PruneEntry & e = entries[idx];
        if (o.maxDeletes != 0 && res.deleted >= o.maxDeletes) {
          ++res.kept;  // hit the per-call delete cap → leave the rest for next time
        } else if (o.dryRun || prune_unlink_(e.path)) {
          ++res.deleted;
          res.deletedBytes += e.size;
        } else {
          ++res.errors;  // in-use / permission → left in place, flagged as a failure
        }
      }
    }
  }

}  // namespace fast_fs_hash

#endif
