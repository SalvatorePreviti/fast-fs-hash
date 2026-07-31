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
#include "../WatchGlob.h"
#include "../WatchTypes.h"
#include "../Watcher.h"

#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#ifndef _WIN32
#  include <dirent.h>
#  include <sys/stat.h>
#endif

namespace fast_fs_hash {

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

  /** Prepend `relBase` (a path relative to the watcher root) to `childRel` for
   *  glob matching — so a scan rooted at a subtree still matches ignore globs
   *  against the watcher-root-relative path. Empty `relBase` returns `childRel`
   *  untouched (no allocation). */
  FSH_FORCE_INLINE const char * poll_glob_rel_(
    const std::string & relBase, const std::string & childRel, std::string & scratch
  ) {
    if (relBase.empty()) {
      return childRel.c_str();
    }
    scratch = relBase;
    scratch += '/';
    scratch += childRel;
    return scratch.c_str();
  }

  /** Iterative recursive walk under `root`; cb(absPath, relPath, FileMeta) per regular file.
   *  When `dirs` is set, directories are also reported (with FileMeta::isDir). `relBase`
   *  (default empty) is the path of `root` relative to the watcher root — prefixed onto
   *  each entry for ignore-glob matching when `root` is a subtree, not a watcher root.
   *  When `shallow` is set the walk visits only `root`'s direct entries and never
   *  descends — files-set mode knows its members' exact parent dirs, so recursing
   *  would scan (and baseline) an entire tree to watch a handful of files. */
  template <typename Cb>
  inline void poll_scan_tree(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    Cb && cb,
    bool dirs = false,
    const std::string & relBase = std::string(),
    bool shallow = false
  ) {
    std::vector<std::string> stack;
    stack.emplace_back();  // "" = the root directory itself

    // When following symlinks, guard against cycles by remembering the (dev,ino)
    // of every directory entered — a symlink back to an ancestor re-enters a
    // visited inode and is skipped instead of looping forever.
    std::set<std::pair<uint64_t, uint64_t>> visitedDirs;
    if (follow) {
      struct stat rst;
      if (::stat(root.c_str(), &rst) == 0) {
        visitedDirs.insert({static_cast<uint64_t>(rst.st_dev), static_cast<uint64_t>(rst.st_ino)});
      }
    }

#  if defined(__APPLE__)
    // Staging buffer for one directory's bulk records: appended once, iterated
    // once, never looked up — so a vector, not a map. Cleared (not destroyed)
    // between directories, which keeps its capacity and makes steady-state
    // staging allocation-free.
    std::vector<std::pair<std::string, FileMeta>> staged;  // childRel + meta
#  endif

    while (!stack.empty()) {
      const std::string rel = std::move(stack.back());
      stack.pop_back();
      const std::string dirAbs = rel.empty() ? root : root + "/" + rel;

#  if defined(__APPLE__)
      // Bulk enumeration carries mtime/size/ino, replacing one lstat per entry.
      // Only when !follow: the cycle guard needs st_dev, which the bulk record
      // does not carry, and following a link needs the target's stat anyway.
      // Entries stage locally so an unsupported volume can fall back cleanly
      // without having already emitted half the directory through `cb`.
      if (!follow) {
        staged.clear();
        const bool ok = fsh_bulk_scan_dir(dirAbs.c_str(), [&](const BulkDirEntry & be) {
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
          for (auto & entry : staged) {
            const std::string & childRel = entry.first;
            const std::string childAbs = root + "/" + childRel;
            if (!ign.empty()) {
              std::string scratch;
              if (ign.matches(childAbs.c_str(), childAbs.size(), poll_glob_rel_(relBase, childRel, scratch))) {
                continue;
              }
            }
            if (entry.second.isDir) {
              if (dirs) {
                cb(childAbs, childRel, entry.second);
              }
              if (!shallow) {
                stack.push_back(childRel);
              }
            } else {
              cb(childAbs, childRel, entry.second);
            }
          }
          continue;
        }
      }
#  endif

      DIR * d = ::opendir(dirAbs.c_str());
      if (!d) {
        continue;
      }
      struct dirent * e;
      while ((e = ::readdir(d)) != nullptr) {
        const char * name = e->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
          continue;  // skip "." and ".."
        }
        std::string childRel = rel.empty() ? std::string(name) : rel + "/" + name;
        const std::string childAbs = root + "/" + childRel;
        if (!ign.empty()) {
          std::string scratch;
          if (ign.matches(childAbs.c_str(), childAbs.size(), poll_glob_rel_(relBase, childRel, scratch))) {
            continue;
          }
        }

        struct stat st;
        const int rc = follow ? ::stat(childAbs.c_str(), &st) : ::lstat(childAbs.c_str(), &st);
        if (rc != 0) {
          continue;
        }
        if (S_ISDIR(st.st_mode)) {
          if (follow && !visitedDirs.insert({static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)}).second) {
            continue;  // symlink cycle: this directory was already scanned
          }
          if (dirs) {
            FileMeta dm = poll_meta_from_stat_(st);
            dm.isDir = true;
            cb(childAbs, childRel, dm);
          }
          if (!shallow) {
            stack.push_back(std::move(childRel));
          }
        } else if (S_ISREG(st.st_mode)) {
          cb(childAbs, childRel, poll_meta_from_stat_(st));
        }
        // Symlinks (when !follow) and other special files are skipped.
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

  FSH_FORCE_INLINE const char * poll_glob_rel_(
    const std::string & relBase, const std::string & childRel, std::string & scratch
  ) {
    if (relBase.empty()) {
      return childRel.c_str();
    }
    scratch = relBase;
    scratch += '/';
    scratch += childRel;
    return scratch.c_str();
  }

  template <typename Cb>
  inline void poll_scan_tree(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    Cb && cb,
    bool dirs = false,
    const std::string & relBase = std::string(),
    bool shallow = false
  ) {
    std::vector<std::string> stack;
    stack.emplace_back();
    while (!stack.empty()) {
      const std::string rel = std::move(stack.back());
      stack.pop_back();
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

      WIN32_FIND_DATAW fd;
      HANDLE h = ::FindFirstFileW(search.c_str(), &fd);
      if (h == INVALID_HANDLE_VALUE) {
        continue;
      }
      do {
        const wchar_t * wname = fd.cFileName;
        if (wname[0] == L'.' && (wname[1] == L'\0' || (wname[1] == L'.' && wname[2] == L'\0'))) {
          continue;
        }
        int wlen = 0;
        while (wname[wlen]) {
          ++wlen;
        }
        const std::string name = poll_narrow_(wname, wlen);
        std::string childRel = rel.empty() ? name : rel + "/" + name;
        const std::string childAbs = root + "/" + childRel;
        if (!ign.empty()) {
          std::string scratch;
          if (ign.matches(childAbs.c_str(), childAbs.size(), poll_glob_rel_(relBase, childRel, scratch))) {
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
          }
        } else {
          FileMeta m;
          m.mtime_ns = poll_filetime_ns_(fd.ftLastWriteTime);
          m.size = (static_cast<uint64_t>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
          m.ino = 0;
          cb(childAbs, childRel, m);
        }
      } while (::FindNextFileW(h, &fd));
      ::FindClose(h);
    }
  }

#endif  // _WIN32

  /** Visit one root (dir or single file) and every entry under it as `cb(abs, meta)`.
   *  When `dirs` is set, directory entries are included (FileMeta::isDir). `relBase`
   *  (default empty) is `root` relative to the watcher root, for ignore-glob matching
   *  when `root` is a subtree rather than a watcher root. */
  template <typename Cb>
  inline void watch_scan_root_each(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    Cb && cb,
    bool dirs = false,
    const std::string & relBase = std::string(),
    bool shallow = false
  ) {
    FileMeta rm;
    if (poll_stat_file(root.c_str(), rm, follow)) {
      cb(root, rm);
      return;
    }
    if (dirs) {
      FileMeta dm;
      if (poll_stat_dir(root.c_str(), dm, follow)) {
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
      relBase,
      shallow
    );
  }

  /** Scan one root into abs-path → FileMeta.
   *  When `dirs` is set, directory entries are included (FileMeta::isDir).
   *  `relBase` (default empty): `root` relative to the watcher root, for glob matching. */
  inline void watch_scan_root(
    const std::string & root,
    const IgnoreSet & ign,
    bool follow,
    std::unordered_map<std::string, FileMeta> & out,
    bool dirs = false,
    const std::string & relBase = std::string(),
    bool shallow = false
  ) {
    watch_scan_root_each(
      root,
      ign,
      follow,
      [&](const std::string & abs, const FileMeta & m) {
        out[abs] = m;
      },
      dirs,
      relBase,
      shallow
    );
  }

  /** Scan every root into abs-path → FileMeta (the OS backends' baseline). */
  inline void watch_scan_roots(
    const std::vector<std::string> & roots,
    const IgnoreSet & ign,
    bool follow,
    std::unordered_map<std::string, FileMeta> & out,
    bool dirs = false,
    bool shallow = false
  ) {
    for (const auto & root : roots) {
      watch_scan_root(root, ign, follow, out, dirs, std::string(), shallow);
    }
  }

  /** Classify a file `path` against `known` from an already-fetched stat result
   *  (`exists`/`meta`) — the re-stat-free core of {@link watch_classify}. */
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
        known.erase(it);
        out.push_back(RawEvent{path, WatchEventType::Delete});
      }
      return;
    }
    if (it == known.end()) {
      known.emplace(path, meta);
      out.push_back(RawEvent{path, WatchEventType::Create});
    } else if (it->second.differs(meta)) {
      it->second = meta;
      out.push_back(RawEvent{path, WatchEventType::Update});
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
    }
  }

  /**
   * Re-stat `path` and classify it against `known` (abs-path → FileMeta),
   * meta-gating no-op modifies: emit Create/Update/Delete into `out` and keep
   * `known` in sync. Shared by the FSEvents / inotify / Win32 backends.
   */
  inline void watch_classify(
    std::unordered_map<std::string, FileMeta> & known, const std::string & path, bool follow, std::vector<RawEvent> & out
  ) {
    FileMeta meta;
    const bool exists = poll_stat_file(path.c_str(), meta, follow);
    watch_classify_meta(known, path, exists, meta, out);
  }

  /** Classify a directory `path` against `known` — create/delete only (dirs never "update"). */
  inline void watch_classify_dir(
    std::unordered_map<std::string, FileMeta> & known, const std::string & path, bool follow, std::vector<RawEvent> & out
  ) {
    FileMeta meta;
    const bool exists = poll_stat_dir(path.c_str(), meta, follow);
    watch_classify_dir_meta(known, path, exists, meta, out);
  }

  /**
   * Portable poll/brute-force backend (fallback + forced `backend: "poll"`).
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

    bool start() override {
      this->rebaselineAll_.store(true, std::memory_order_relaxed);
      this->scan_();  // synchronous baseline (no events)
      this->scanEvents_.clear();
      const uint32_t iv = this->w_->pollIntervalMs();
      uv_timer_start(&this->pollTimer_, poll_timer_cb_, iv, iv);
      return true;
    }

    void onTargetsChanged() override {
      // Tree mode re-baselines the next scan; files mode diffs by member set.
      this->rebaselineAll_.store(true, std::memory_order_relaxed);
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
    static void handle_closed_(uv_handle_t * h) { static_cast<PollBackend *>(h->data)->w_->onHandleClosed(); }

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
      b->scanBusy_ = true;
      b->w_->addon()->pool.enqueue(b->scanTask_);
    }

    static void scan_done_cb_(uv_async_t * h) {
      auto * b = static_cast<PollBackend *>(h->data);
      b->scanBusy_ = false;
      std::vector<RawEvent> evs = std::move(b->scanEvents_);
      b->scanEvents_.clear();
      if (b->stopRequested_) {
        b->w_->onBackendStopped();  // deferred close now that the scan settled
      } else {
        b->w_->ingest(evs);
      }
    }

    void scan_() {
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      this->scanEvents_.clear();
      if (cfg.members) {
        this->scanFiles_(cfg.members, cfg.followSymlinks);
      } else if (cfg.roots) {
        static const IgnoreSet emptyIgnore;
        this->scanTree_(*cfg.roots, cfg.ignore ? *cfg.ignore : emptyIgnore, cfg.followSymlinks, cfg.directories);
      }
    }

    void scanFiles_(const std::shared_ptr<const std::unordered_set<std::string>> & membersPtr, bool follow) {
      const std::unordered_set<std::string> & members = *membersPtr;
      // Fast path: the membership set is the same object as last tick, so nothing
      // was added/removed — skip the prev-set diff and the O(n) copy entirely.
      const bool sameSet = this->prevMembersPtr_ == membersPtr;
      for (const auto & m : members) {
        FileMeta meta;
        const bool exists = poll_stat_file(m.c_str(), meta, follow);
        const bool wasMember = sameSet || this->prevMembers_.count(m) != 0;
        auto it = this->snapshot_.find(m);
        const bool hadMeta = it != this->snapshot_.end();
        if (!wasMember) {
          if (exists) {
            this->snapshot_[m] = meta;  // baseline a newly-added member silently
          }
          continue;
        }
        if (!hadMeta && exists) {
          this->emit_(m, WatchEventType::Create);
          this->snapshot_[m] = meta;
        } else if (hadMeta && !exists) {
          this->emit_(m, WatchEventType::Delete);
          this->snapshot_.erase(it);
        } else if (hadMeta && exists && it->second.differs(meta)) {
          this->emit_(m, WatchEventType::Update);
          it->second = meta;
        }
      }
      if (!sameSet) {
        for (const auto & m : this->prevMembers_) {
          if (!members.count(m)) {
            this->snapshot_.erase(m);  // dropped from the set → forget silently
          }
        }
        this->prevMembers_ = members;  // copy only when the set actually changed
        this->prevMembersPtr_ = membersPtr;
      }
    }

    /** Mark-and-sweep the persistent snapshot in place: bump a generation, stamp
     *  every scanned entry with it (emitting create/update on the way), then drop
     *  (delete) any entry left with a stale generation. Reuses the map's key
     *  strings across ticks instead of reallocating the whole snapshot each scan. */
    void scanTree_(const std::vector<std::string> & roots, const IgnoreSet & ignore, bool follow, bool directories) {
      const bool rebaseline = this->rebaselineAll_.exchange(false, std::memory_order_relaxed);
      const uint32_t gen = ++this->scanGen_;
      auto visit = [&](const std::string & abs, const FileMeta & m) {
        auto it = this->snapshot_.find(abs);
        if (it == this->snapshot_.end()) {
          FileMeta nm = m;
          nm.gen = gen;
          this->snapshot_.emplace(abs, nm);
          if (!rebaseline) {
            this->scanEvents_.push_back(RawEvent{abs, WatchEventType::Create, m.isDir});
          }
          return;
        }
        if (!rebaseline && !it->second.isDir && it->second.differs(m)) {
          this->scanEvents_.push_back(RawEvent{abs, WatchEventType::Update});  // dirs never emit update
        }
        it->second = m;
        it->second.gen = gen;
      };
      for (const auto & root : roots) {
        watch_scan_root_each(root, ignore, follow, visit, directories);
      }
      for (auto it = this->snapshot_.begin(); it != this->snapshot_.end();) {
        if (it->second.gen != gen) {
          if (!rebaseline) {
            this->scanEvents_.push_back(RawEvent{it->first, WatchEventType::Delete, it->second.isDir});
          }
          it = this->snapshot_.erase(it);
        } else {
          ++it;
        }
      }
    }

    FSH_FORCE_INLINE void emit_(const std::string & path, WatchEventType type) {
      this->scanEvents_.push_back(RawEvent{path, type});
    }

    Watcher * w_;
    uv_timer_t pollTimer_;
    uv_async_t scanDoneAsync_;
    ScanTask scanTask_;

    std::unordered_map<std::string, FileMeta> snapshot_;
    uint32_t scanGen_ = 0;  // bumped each tree scan; stamps live entries for mark-and-sweep
    std::unordered_set<std::string> prevMembers_;
    std::shared_ptr<const std::unordered_set<std::string>> prevMembersPtr_;  // identity of prevMembers_
    std::atomic<bool> rebaselineAll_{true};
    std::vector<RawEvent> scanEvents_;
    bool scanBusy_ = false;
    bool stopRequested_ = false;
  };

}  // namespace fast_fs_hash

#endif
