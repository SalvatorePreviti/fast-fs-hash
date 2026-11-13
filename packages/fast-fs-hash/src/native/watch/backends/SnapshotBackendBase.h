#ifndef _FAST_FS_HASH_WATCH_SNAPSHOT_BACKEND_BASE_H
#define _FAST_FS_HASH_WATCH_SNAPSHOT_BACKEND_BASE_H

/**
 * Shared base for the snapshot-style OS backends (FSEvents / inotify / kqueue / Win32).
 *
 * Each of these keeps an abs-path → FileMeta "known" set as the baseline that
 * per-event classification meta-gates against, diffs it across a target change,
 * and recovers dropped events by re-scanning + diffing it. In files mode it holds
 * only members. kqueue fills it from its fd-per-node walk instead of `baselineKnown_`.
 */

#include "PollBackend.h"  // watch_scan_roots / watch_classify_meta / watch_diff
#include "WatchBackendBase.h"

#ifndef _WIN32
#  include <sys/stat.h>
#endif
#ifdef __APPLE__
#  include <fcntl.h>
#  include <sys/param.h>  // MAXPATHLEN
#  include <unistd.h>
#  include <cerrno>
#endif

#include <algorithm>
#include <climits>  // IWYU pragma: keep (PATH_MAX)
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** `path`'s realpath into `out` (empty, and false, when it does not resolve), one spelling per object: on macOS a
   *  firmlink's long spelling (under /System/Volumes/Data), which realpath keeps, becomes the one FSEvents reports;
   *  on Windows the final path of what it opens (links and junctions followed), with `/` separators. */
  inline bool watch_realpath(const char * path, std::string & out) {
#ifdef _WIN32
    out.clear();
    const HANDLE h = ::CreateFileW(
      poll_widen_(path).c_str(),
      0,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,  // a folder too
      nullptr
    );
    if (h == INVALID_HANDLE_VALUE) {
      return false;
    }
    std::wstring w(::GetFinalPathNameByHandleW(h, nullptr, 0, FILE_NAME_NORMALIZED), L'\0');
    const DWORD n =
      w.empty() ? 0 : ::GetFinalPathNameByHandleW(h, &w[0], static_cast<DWORD>(w.size()), FILE_NAME_NORMALIZED);
    ::CloseHandle(h);
    if (n == 0 || n >= w.size()) {
      return false;
    }
    w.resize(n);
    if (w.compare(0, 8, L"\\\\?\\UNC\\") == 0) {
      w.replace(0, 8, L"\\\\");  // \\?\UNC\server\share → \\server\share
    } else if (w.compare(0, 4, L"\\\\?\\") == 0) {
      w.erase(0, 4);
    }
    out = poll_narrow_(w.data(), static_cast<int>(w.size()));
    std::replace(out.begin(), out.end(), '\\', '/');
    watch_native_path(out);  // a drive root's final path keeps its separator
    return !out.empty();
#else
    char resolved[PATH_MAX];
    if (::realpath(path, resolved) == nullptr) {
      out.clear();
      return false;
    }
    out.assign(resolved);
#  ifdef __APPLE__
    static constexpr char kDataVolume[] = "/System/Volumes/Data/";
    if (out.compare(0, sizeof(kDataVolume) - 1, kDataVolume) == 0) {
      // A folder's own path; a file's folder's, plus its name: a file's inode may have several names (hard links).
      size_t name = std::string::npos;
      int fd = ::open(out.c_str(), O_EVTONLY | O_DIRECTORY | O_CLOEXEC);
      if (fd < 0 && errno == ENOTDIR) {
        name = out.rfind('/');
        fd = ::open(out.substr(0, name).c_str(), O_EVTONLY | O_DIRECTORY | O_CLOEXEC);
      }
      if (fd >= 0) {
        char vnode[MAXPATHLEN];
        if (::fcntl(fd, F_GETPATH, vnode) == 0) {
          out.replace(0, name == std::string::npos ? out.size() : name, vnode);
        }
        ::close(fd);
      }
    }
#  endif
    return true;
#endif
  }

  /** Whether `path` is `prefix` or under it. */
  inline bool watch_path_under(const char * cpath, const std::string & prefix) noexcept {
    const size_t n = prefix.size();
    return ::strncmp(cpath, prefix.c_str(), n) == 0 && (cpath[n] == '/' || cpath[n] == '\0');
  }

  /** Whether `path` itself is a link (a symlink; on Windows any reparse point: a symlink, junction or mount point). */
  inline bool watch_is_link(const char * path) {
#ifdef _WIN32
    const DWORD attr = ::GetFileAttributesW(poll_widen_(path).c_str());
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
#else
    struct stat lst;
    return ::lstat(path, &lst) == 0 && S_ISLNK(lst.st_mode);
#endif
  }

  /** Whether `path` resolves to something, a link followed (as stat succeeding). */
  inline bool watch_resolves(const char * path) {
#ifdef _WIN32
    FileMeta m;
    return poll_stat_(path, true, m);
#else
    struct stat st;
    return ::stat(path, &st) == 0;
#endif
  }

  struct SnapshotBackendBase : WatchBackendBase {
    explicit SnapshotBackendBase(Watcher * w) noexcept : WatchBackendBase(w) {}

    /** Every walk ends before its next folder, so a close() waits out one folder's listing, not a whole rescan on the
     *  backend's thread or queue. Never undone. */
    void cancelWalks() noexcept override { this->walksStopped_.store(true, std::memory_order_relaxed); }

    /** watch_walk_scope, ending at cancelWalks. */
    WatchWalkScope walkScope_(const std::vector<std::string> & roots, const std::string & path) const {
      WatchWalkScope scope = watch_walk_scope(roots, path);
      scope.stop = &this->walksStopped_;
      return scope;
    }

    std::atomic<bool> walksStopped_{false};

    /** Roots are unchanged, so the OS subscription still stands — only the
     *  baseline needs to describe the new member set. The diff goes through the inbox,
     *  the route a backend-thread backend's own events take. */
    void onMembersChanged() override {
      std::vector<RawEvent> out;
      this->rebaselineMembers_(out);
      this->pushEvents_(out);
    }

    /** Re-baseline for the new member set; what changed under paths both sets watch goes to `out`. */
    void rebaselineMembers_(std::vector<RawEvent> & out) {
      WatchBaseline old = this->takeBaseline();
      this->refreshConfig_();
      this->baselineKnown_();
      this->diffKept_(old, out);
    }

    /** Whether a walk from `path` is a tree's: a tree root covers it and, with files listed, the tree reaches it (a
     *  member's folder inside an ignored one, or behind a link the tree does not follow, is listed, never walked). */
    bool treeWalks_(const std::string & path) const {
      if (!watch_targets_cover(this->treeRoots_, nullptr, path)) {
        return false;
      }
      return !this->members_ || watch_tree_reaches(this->ignoreOrEmpty(), this->follow_, *this->treeRoots_, path, true);
    }

    /** Whether a tree's walk lists the entry `path`: a tree root, or in a folder treeWalks_ holds for (the entry's own
     *  rules are the caller's). What every event filter asks of an unlisted path on a watcher holding both kinds. */
    bool treeLists_(const std::string & path) const {
      const std::vector<std::string> & tree = *this->treeRoots_;
      if (std::binary_search(tree.begin(), tree.end(), path)) {
        return true;
      }
      const size_t slash = path.rfind('/');
      return slash != std::string::npos && slash != 0 && this->treeWalks_(path.substr(0, slash));
    }

    /** Whether a target change from `old` mixes the kinds: trees and listed files on either side, or files listed on
     * one side only. Its walk units and its members' entries then meet at shared paths, so every target is walked again
     *  and diffed by coverage (diffKept_), never per unit (rediffUnits_) or per member (rediffMembers_). */
    bool mixedChange_(const WatchBaseline & old) const {
      const bool oldBoth = old.members && old.treeRoots && !old.treeRoots->empty();
      const bool nowBoth = this->members_ && !this->treeRoots_->empty();
      return oldBoth || nowBoth || static_cast<bool>(old.members) != static_cast<bool>(this->members_);
    }

    WatchBaseline takeBaseline() override {
      return {std::move(this->known_), this->roots_, this->members_, this->treeRoots_};
    }

    /** Diff the new baseline against `old` over the paths both watch: a change whose
     *  event was unread at the rebuild is delivered, not absorbed; the rest is silent. */
    void diffKept_(const WatchBaseline & old, std::vector<RawEvent> & out) const {
      const IgnoreSet & ign = this->ignoreOrEmpty();
      for (const auto & kv : this->known_) {
        if (!watch_targets_cover_entry(ign, this->follow_, old.treeRoots, old.members, kv.first, kv.second)) {
          continue;
        }
        auto it = old.known.find(kv.first);
        if (it == old.known.end()) {
          out.push_back(
            RawEvent{kv.first, WatchEventType::Create, kv.second.isDir, kv.second.size, kv.second.mtime_ns}
          );
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
      }
      for (const auto & kv : old.known) {
        if (
          !this->known_.count(kv.first) &&
          watch_targets_cover_entry(ign, this->follow_, this->treeRoots_, this->members_, kv.first, kv.second) &&
          watch_targets_cover_entry(ign, this->follow_, old.treeRoots, old.members, kv.first, kv.second)
        ) {
          out.push_back(RawEvent{kv.first, WatchEventType::Delete, kv.second.isDir});
        }
      }
    }

    /** Each root's realpath into rootReal_, for the roots in place (empty when missing). */
    void resolveRootReal_() {
      this->rootReal_.clear();
      if (this->roots_) {
        this->rootReal_.reserve(this->roots_->size());
        for (const auto & root : *this->roots_) {
          watch_realpath(root.c_str(), this->rootReal_.emplace_back());
        }
      }
    }

    /** Whether `top`'s walk reaches its nested root `root`: no link between them, the realpaths agreeing, and no
     *  folder down to it ignored as that walk judges it. */
    static bool unit_reaches_(
      const IgnoreSet & ign,
      const std::vector<std::string> & roots,
      const std::string & top,
      const std::string & topReal,
      const std::string & root,
      const std::string & rootReal
    ) {
      if (
        topReal.empty() || rootReal.size() != topReal.size() + (root.size() - top.size()) ||
        rootReal.compare(0, topReal.size(), topReal) != 0 ||
        rootReal.compare(topReal.size(), std::string::npos, root, top.size(), std::string::npos) != 0
      ) {
        return false;
      }
      if (!ign.hasRules()) {
        return true;
      }
      IgnoreBases b;
      watch_ignore_bases(roots, root.c_str(), root.size(), b);
      std::vector<GitFrame> git;
      if (ign.git) {
        ign.git->pathFrames(root.c_str(), root.size(), top.size(), git);
      }
      return !ign.prunedBelow(
        root.c_str(), root.size(), top.size(), b.at.data(), b.at.size(), git.data(), git.size(), true
      );
    }

    /** Path order: bytes compared with '/' lowest, so the paths under a folder follow it with nothing between. */
    static bool unit_path_less_(const std::string & a, const std::string & b) noexcept {
      const size_t n = a.size() < b.size() ? a.size() : b.size();
      size_t i = 0;
      while (i + 8 <= n && std::memcmp(a.data() + i, b.data() + i, 8) == 0) {
        i += 8;  // paths share long prefixes: skip them a word at a time
      }
      while (i < n && a[i] == b[i]) {
        ++i;
      }
      if (i == n) {
        return a.size() < b.size();
      }
      const unsigned char ca = a[i] == '/' ? 0 : static_cast<unsigned char>(a[i]);
      const unsigned char cb = b[i] == '/' ? 0 : static_cast<unsigned char>(b[i]);
      return ca < cb;
    }

    /** The prefix covering `path` among `prefixes`, none covering another, in path order; null when none. */
    static const std::string * unit_covering_(const std::vector<std::string> & prefixes, const std::string & path) {
      const auto it = std::upper_bound(prefixes.begin(), prefixes.end(), path, unit_path_less_);
      return it != prefixes.begin() && watch_root_covers(*(it - 1), path) ? &*(it - 1) : nullptr;
    }

    /** Which roots are walk units: a top (no root above it), or a nested root its top's walk does not reach.
     *  `keys` gets each unit as its root, realpath and top: a unit changes when any of the three does. With anchored
     *  rules every root is keyed: one added or dropped moves the verdicts under it. */
    static void walk_units_(
      const IgnoreSet & ign,
      const std::vector<std::string> & roots,
      const std::vector<std::string> & real,
      std::vector<char> & unit,
      std::unordered_set<std::string> & keys
    ) {
      const bool keyAll = ign.hasAnchored();
      unit.assign(roots.size(), 0);
      std::vector<size_t> order(roots.size());
      for (size_t i = 0; i < order.size(); ++i) {
        order[i] = i;
      }
      std::sort(order.begin(), order.end(), [&roots](size_t a, size_t b) {
        return unit_path_less_(roots[a], roots[b]);
      });
      size_t t = 0;
      for (size_t k = 0; k < order.size(); ++k) {
        const size_t i = order[k];
        if (k == 0 || !watch_root_covers(roots[t], roots[i])) {
          t = i;  // in path order, a root's outermost covering root is the last top before it
        }
        if (t == i || !unit_reaches_(ign, roots, roots[t], real[t], roots[i], real[i])) {
          unit[i] = 1;
        }
        if (unit[i] || keyAll) {
          std::string key = roots[i];
          key += '\0';
          key += real[i];
          key += '\0';
          key += roots[t];
          keys.insert(std::move(key));
        }
      }
    }

    /** Stop watching everything under the prefixes `outer` (path order, none covering another), before
     *  rediffUnits_ watches what the new roots see there. A backend whose one subscription covers every
     *  root (FSEvents) holds nothing per path. */
    virtual void unwatchUnder_(const std::vector<std::string> & /*outer*/) {}

    /** Watch `path` (a root, or a folder its root's walk reaches) and scan it into `fresh`. */
    virtual void watchScan_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) {
      watch_scan_root(
        path, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, this->walkScope_(*this->roots_, path)
      );
    }

    /** Under each outermost changed walk unit (added, removed, its realpath or top moved), known_ is replaced by
     *  the new roots' view and diffed as diffKept_ does: create/update where the old roots covered a path,
     *  delete where the new ones do, silent otherwise. Kept units are not touched. */
    void rediffUnits_(
      const std::shared_ptr<const std::vector<std::string>> & oldRoots,
      const std::vector<std::string> & oldReal,
      std::vector<RawEvent> & out
    ) {
      std::vector<char> newUnit;
      std::unordered_set<std::string> oldKeys;
      std::unordered_set<std::string> newKeys;
      const IgnoreSet & ign = this->ignoreOrEmpty();
      walk_units_(ign, *oldRoots, oldReal, newUnit, oldKeys);  // only the old keys are read: the next call refills it
      walk_units_(ign, *this->roots_, this->rootReal_, newUnit, newKeys);
      std::vector<std::string> changed;
      for (const auto & k : oldKeys) {
        if (!newKeys.count(k)) {
          changed.emplace_back(k.c_str());  // the root: the key up to its first NUL
        }
      }
      for (const auto & k : newKeys) {
        if (!oldKeys.count(k)) {
          changed.emplace_back(k.c_str());
        }
      }
      if (changed.empty()) {
        return;
      }
      // In path order a changed root under another follows it: the last outermost one kept covers it, if any.
      std::sort(changed.begin(), changed.end(), unit_path_less_);
      std::vector<std::string> outer;
      bool anyOld = false;  // else no old root put an entry under any of them
      for (auto & p : changed) {
        if (!outer.empty() && watch_root_covers(outer.back(), p)) {
          continue;
        }
        for (size_t j = 0; j < oldRoots->size() && !anyOld; ++j) {
          anyOld = watch_root_covers((*oldRoots)[j], p) || watch_root_covers(p, (*oldRoots)[j]);
        }
        outer.push_back(std::move(p));
      }
      std::unordered_map<std::string, FileMeta> before;
      if (anyOld) {
        for (auto it = this->known_.begin(); it != this->known_.end();) {
          if (unit_covering_(outer, it->first)) {
            before.insert(this->known_.extract(it++));
          } else {
            ++it;
          }
        }
        this->unwatchUnder_(outer);
      }
      const auto & roots = *this->roots_;
      std::unordered_map<std::string, FileMeta> fresh;
      for (const auto & p : outer) {
        std::string pReal;
        bool resolvedOnce = false;
        for (size_t j = 0; j < roots.size(); ++j) {
          if (roots[j].size() >= p.size() || !watch_root_covers(roots[j], p)) {
            continue;
          }
          if (!resolvedOnce) {
            resolvedOnce = true;
            watch_realpath(p.c_str(), pReal);
          }
          if (unit_reaches_(ign, roots, roots[j], this->rootReal_[j], p, pReal)) {
            this->watchScan_(p, fresh);
            break;
          }
        }
      }
      for (size_t j = 0; j < roots.size(); ++j) {
        if (newUnit[j] && unit_covering_(outer, roots[j])) {
          this->watchScan_(roots[j], fresh);
        }
      }
      for (const auto & kv : fresh) {
        const auto it = before.find(kv.first);
        if (it == before.end()) {
          if (watch_targets_cover(oldRoots, nullptr, kv.first)) {
            out.push_back(
              RawEvent{kv.first, WatchEventType::Create, kv.second.isDir, kv.second.size, kv.second.mtime_ns}
            );
          }
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
      }
      for (const auto & kv : before) {
        if (!fresh.count(kv.first) && watch_targets_cover(this->roots_, nullptr, kv.first)) {
          out.push_back(RawEvent{kv.first, WatchEventType::Delete, kv.second.isDir});
        }
      }
      this->known_.merge(fresh);
    }

    /** Re-stat `path` and emit create/update/delete against `known_` (meta-gated). Where no tree lists it only a
     *  member is classified: a non-member's entry would read as a create once setFiles() adds it. */
    void classifyFile_(const std::string & path, std::vector<RawEvent> & out) {
      if (this->members_ && !this->members_->count(path) && !this->treeLists_(path)) {
        return;
      }
      FileMeta meta;
      const bool exists = this->statWatchedFile_(path, meta);
      watch_classify_meta(this->known_, path, exists, meta, out);
    }

    /** Stat a file the backend watches. A root or listed member linking to a file is followed, as a root linking to a
     *  folder is; followSymlinks decides for the links a walk meets. A listed file's meta is `listedOnly`, as its
     *  member stat's: no walk read it. */
    bool statWatchedFile_(const std::string & path, FileMeta & meta) const {
      const bool listed = this->isListedMember_(path);
      const bool found = poll_stat_file(path.c_str(), meta, this->follow_ || this->isRoot_(path) || listed);
      meta.listedOnly = listed;
      return found;
    }

    /** Stat the watched set directly into `out` — the files-mode baseline.
     *  Enumerating the roots instead would be O(entries in the members' dirs),
     *  which is unbounded when a member happens to live in a directory holding
     *  thousands of files. `known_` holds only members in files mode: every classify
     *  and rescan skips non-members, so nothing else reaches delivery. */
    void scanMembers_(std::unordered_map<std::string, FileMeta> & out) const {
      for (const auto & m : *this->members_) {
        FileMeta meta;
        if (!out.count(m) && poll_stat_member(m, this->directories_, meta)) {  // one the walk mapped keeps its meta
          out[m] = meta;
        }
      }
    }

    /** Files mode, the members changed: added members baselined silently (the old members never covered them),
     *  removed ones forgotten. */
    void rediffMembers_(const std::unordered_set<std::string> & oldMembers) {
      for (const auto & m : *this->members_) {
        FileMeta meta;
        if (!oldMembers.count(m) && poll_stat_member(m, this->directories_, meta)) {
          this->known_[m] = meta;
        }
      }
      for (const auto & m : oldMembers) {
        if (!this->members_->count(m)) {
          this->known_.erase(m);
        }
      }
    }

    /** Rebuild the baseline `known_` set (emits nothing); `links`: the links the walk followed or found dangling. */
    void baselineKnown_(WalkLinks * links = nullptr) {
      this->known_.clear();
      if (this->treeRoots_ && !this->treeRoots_->empty()) {
        watch_scan_roots(
          *this->treeRoots_,
          this->ignoreOrEmpty(),
          this->follow_,
          this->known_,
          this->directories_,
          false,
          links,
          &this->walksStopped_
        );
      }
      if (this->members_) {
        this->scanMembers_(this->known_);
      }
    }

    /** Re-scan, diff against `known_` into `out`, then adopt the fresh set —
     *  recovers events dropped by an OS overflow or a structural dir change. */
    void rescanAllAndDiff_(std::vector<RawEvent> & out, WalkLinks * links = nullptr) {
      std::unordered_map<std::string, FileMeta> fresh;
      if (this->treeRoots_ && !this->treeRoots_->empty()) {
        watch_scan_roots(
          *this->treeRoots_,
          this->ignoreOrEmpty(),
          this->follow_,
          fresh,
          this->directories_,
          false,
          links,
          &this->walksStopped_
        );
      }
      if (this->members_) {
        this->scanMembers_(fresh);
      }
      watch_diff(this->known_, fresh, out);
      this->known_ = std::move(fresh);
    }

    /** The watcher roots under `prefix` (a folder and its trailing '/'): sorted, they follow one another. */
    std::vector<std::string> rootsUnder_(const std::string & prefix) const {
      std::vector<std::string> under;
      if (this->roots_) {
        for (auto it = std::lower_bound(this->roots_->begin(), this->roots_->end(), prefix);
             it != this->roots_->end() && it->compare(0, prefix.size(), prefix) == 0;
             ++it) {
          under.push_back(*it);
        }
      }
      return under;
    }

    /** Whether `path` is one of `dirs` (sorted) or under one: a compare per dir for a few, else a lookup per '/' in
     *  it, whatever the nesting of `dirs`. */
    static bool under_any_(const std::vector<std::string> & dirs, const std::string & path) {
      if (dirs.size() <= 4) {  // a batch's usual few: one compare each, as a prefix test
        for (const std::string & d : dirs) {
          if (
            path.size() >= d.size() && path.compare(0, d.size(), d) == 0 &&
            (path.size() == d.size() || path[d.size()] == '/')
          ) {
            return true;
          }
        }
        return false;
      }
      for (size_t end = path.size(); end != 0 && end != std::string::npos; end = path.rfind('/', end - 1)) {
        const auto it =
          std::lower_bound(dirs.begin(), dirs.end(), path, [end](const std::string & d, const std::string & p) {
            return d.compare(0, std::string::npos, p, 0, end) < 0;
          });
        if (it != dirs.end() && it->compare(0, std::string::npos, path, 0, end) == 0) {
          return true;
        }
      }
      return false;
    }

    /** Walk each of `dirs` under a tree root, and every tree root below one unless `ownTreeOnly`, into `fresh`; `links`
     *  as rescanSubtreesAndDiff_'s. A member's folder outside the trees is no tree: its members are stat'ed instead. */
    void walkSubtrees_(
      const std::vector<std::string> & dirs,
      std::unordered_map<std::string, FileMeta> & fresh,
      WalkLinks * links,
      bool ownTreeOnly
    ) const {
      const std::vector<std::string> & tree = *this->treeRoots_;
      for (const std::string & dir : dirs) {
        FileMeta here;
        const bool treeRoot = std::binary_search(tree.begin(), tree.end(), dir);
        // A folder that became a link is what the walk meets: entered only under followSymlinks or as a root.
        if (
          this->treeWalks_(dir) &&
          (this->follow_ || treeRoot || this->isListedMember_(dir) || poll_stat_dir(dir.c_str(), here, false) ||
           poll_stat_file(dir.c_str(), here, false))
        ) {
          watch_scan_root(
            dir,
            this->ignoreOrEmpty(),
            this->follow_,
            fresh,
            this->directories_,
            this->walkScope_(tree, dir),
            false,
            links,
            !treeRoot
          );
        }
        if (ownTreeOnly) {
          continue;
        }
        // A root below `dir` is its own walk, which dir's may not reach (a link root, one inside an ignored folder).
        const std::string prefix = dir + "/";
        for (auto it = std::lower_bound(tree.begin(), tree.end(), prefix);
             it != tree.end() && it->compare(0, prefix.size(), prefix) == 0;
             ++it) {
          watch_scan_root(
            *it,
            this->ignoreOrEmpty(),
            this->follow_,
            fresh,
            this->directories_,
            this->walkScope_(tree, *it),
            false,
            links
          );
        }
      }
    }

    /** The tree roots strictly under `dirs` (sorted), sorted. */
    std::vector<std::string> treeRootsBelow_(const std::vector<std::string> & dirs) const {
      std::vector<std::string> below;
      const std::vector<std::string> & tree = *this->treeRoots_;
      for (const std::string & dir : dirs) {
        const std::string prefix = dir + "/";
        for (auto it = std::lower_bound(tree.begin(), tree.end(), prefix);
             it != tree.end() && it->compare(0, prefix.size(), prefix) == 0;
             ++it) {
          below.push_back(*it);
        }
      }
      std::sort(below.begin(), below.end());  // a root under two nested dirs found twice
      below.erase(std::unique(below.begin(), below.end()), below.end());
      return below;
    }

    /** Scoped {@link rescanAllAndDiff_}: the subtrees of `dirs` (sorted; trees and members) rescanned and their
     * `known_` entries diffed, in one pass over `known_`. `links`: the links the walks met there, followed or dangling;
     *  `ownTreeOnly`: tree roots below them left to their own subscription and the root checks. */
    void rescanSubtreesAndDiff_(
      const std::vector<std::string> & dirs,
      std::vector<RawEvent> & out,
      WalkLinks * links = nullptr,
      bool ownTreeOnly = false
    ) {
      std::unordered_map<std::string, FileMeta> fresh;
      std::vector<std::string> below;  // ownTreeOnly: the tree roots under `dirs`, sorted
      if (this->treeRoots_ && !this->treeRoots_->empty()) {
        this->walkSubtrees_(dirs, fresh, links, ownTreeOnly);
        if (ownTreeOnly) {
          below = this->treeRootsBelow_(dirs);
        }
      }
      if (this->members_) {  // each member under them read as scanMembers_ reads it (a link followed)
        FileMeta meta;
        for (const std::string & m : *this->members_) {
          if (under_any_(dirs, m) && !fresh.count(m) && poll_stat_member(m, this->directories_, meta)) {
            fresh[m] = meta;
          }
        }
      }
      for (const auto & kv : fresh) {
        auto it = this->known_.find(kv.first);
        if (it == this->known_.end()) {
          out.push_back(
            RawEvent{kv.first, WatchEventType::Create, kv.second.isDir, kv.second.size, kv.second.mtime_ns}
          );
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
        this->known_[kv.first] = kv.second;
      }
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & p = it->first;
        if (under_any_(dirs, p) && !fresh.count(p) && (below.empty() || !under_any_(below, p))) {
          out.push_back(RawEvent{p, WatchEventType::Delete, it->second.isDir});
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
    }

    /** Each folder whose `.gitignore` the events in `out` report changed, or whose rules changed otherwise
     *  (ruleDirs_), is judged again under its new rules (refilter_), whose own events go round again. Every batch a
     *  backend hands the core passes here, on the thread that owns known_. */
    void refilterRuleChanges_(std::vector<RawEvent> & out) {
      GitIgnoreCache * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (!git || !this->treeRoots_) [[likely]] {
        return;
      }
      std::vector<std::string> dirs;  // allocates only when some folder's rules changed
      for (size_t from = 0, n = 0;; from = n) {
        n = out.size();
        git_forget_changed(*git, out, from, *this->treeRoots_, &dirs);
        for (std::string & d : this->ruleDirs_) {
          dirs.push_back(std::move(d));
        }
        this->ruleDirs_.clear();
        if (dirs.empty()) [[likely]] {
          return;
        }
        // In path order a folder's subtree follows it: the outermost of a run is the one walked.
        std::sort(dirs.begin(), dirs.end(), unit_path_less_);
        std::vector<std::string> outer;
        for (std::string & d : dirs) {
          if (outer.empty() || !watch_root_covers(outer.back(), d)) {
            outer.push_back(std::move(d));
          }
        }
        dirs.clear();
        std::sort(outer.begin(), outer.end());  // byte order, as the rescans' lookups take it
        this->refilter_(outer, out);
      }
    }

    /** An event at `path` named `.git` (the rules hide it from every backend): its folder, when no rule ignores it,
     *  starts or ends a work tree if the disk now says otherwise, judged again at the batch's hand-off. */
    void gitEntryEvent_(const std::string & path) {
      static constexpr size_t NAME = sizeof("/.git") - 1;
      if (path.size() < NAME || path.compare(path.size() - NAME, NAME, "/.git") != 0) [[likely]] {
        return;
      }
      GitIgnoreCache * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (git) {
        const std::string folder(path, 0, watch_parent_folder_len(path));  // `/` keeps its slash, as walks spell it
        this->gitFolderSeen_(*git, folder, git_exists_(path));
      }
    }

    /** kqueue's walk judged `child` ignored: a `.gitignore` git still reads, which no event reports (the other
     *  backends' walks note it as they list its folder, PollWalkBases::listed). */
    void noteIgnoredEntry_(const std::string & child) {
      static constexpr size_t NAME = sizeof("/.gitignore") - 1;
      GitIgnoreCache * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (git && child.size() > NAME && child.compare(child.size() - NAME, NAME, "/.gitignore") == 0) [[unlikely]] {
        git->noteGitignoreUnwatched(child.substr(0, child.size() - NAME));
      }
    }

    /** A listing of `folder`, a watched tree folder, showed `.git` or not (kqueue's rescan). */
    void gitFolderListed_(const std::string & folder, bool hasGit) {
      GitIgnoreCache * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (git) {
        this->gitFolderSeen_(*git, folder, hasGit);
      }
    }

    void gitFolderSeen_(GitIgnoreCache & git, const std::string & folder, bool hasGit) {
      // A listed file's folder outside the trees rescans its listed files only: no rule acts there.
      if (!this->treeRoots_ || this->ignored_(folder, true)) {
        return;
      }
      if (git.topSeen(folder, hasGit)) {
        this->ruleDirs_.push_back(folder);
      }
    }

    /** At the root check, before its hand-off: the rule files no tree event reaches (GitIgnoreCache::checkRuleFiles);
     *  each folder a changed one judged is judged again there: itself in a tree, else the roots below it. */
    void checkRuleFiles_() {
      GitIgnoreCache * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (!git || !this->treeRoots_ || this->treeRoots_->empty()) [[likely]] {
        return;
      }
      std::vector<std::string> governed;
      if (!git->checkRuleFiles(*this->treeRoots_, governed)) [[likely]] {
        return;
      }
      for (const std::string & g : governed) {
        bool inTree = false;
        for (const std::string & root : *this->treeRoots_) {
          if (watch_root_covers(root, g)) {
            inTree = true;
          } else if (watch_root_covers(g, root)) {
            this->ruleDirs_.push_back(root);
          }
        }
        if (inTree && !this->ignored_(g, true)) {
          this->ruleDirs_.push_back(g);
        }
      }
    }

    /** The core's routes for a batch (Watcher.h), each after refilterRuleChanges_, which may fill an empty one: a
     *  backend hands every batch here, and one still empty goes no further. */
    void pushEvents_(std::vector<RawEvent> & out) {
      this->refilterRuleChanges_(out);
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));
      }
    }

    void ingestSoon_(std::vector<RawEvent> & out) {
      this->refilterRuleChanges_(out);
      this->w_->ingestSoon(out);
    }

    void ingest_(std::vector<RawEvent> & out) {
      this->refilterRuleChanges_(out);
      if (!out.empty()) {
        this->w_->ingest(out);
      }
    }

    /** Walk `dirs` (sorted, none under another) again into known_, diffed into `out`: what new rules hide is deleted,
     *  what they let in is created and watched. */
    virtual void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) {
      this->rescanSubtreesAndDiff_(dirs, out);
    }

    /** followSymlinks on a watcher not of listed files only: the targets of the links the tree walks follow are
     *  streamed too (with no tree root, none: their old links dropped). */
    bool followsLinks_() const { return this->follow_ && !(this->members_ && this->treeRoots_->empty()); }

    /** Rescan `dirs` (sorted; rescanSubtreesAndDiff_, `ownTreeOnly` as there) and replace the followed links under
     *  them: whether they changed. */
    bool rescanFollowing_(
      const std::vector<std::string> & dirs,
      std::vector<RawEvent> & out,
      std::vector<std::string> & added,
      bool ownTreeOnly = false
    ) {
      WalkLinks links;
      this->rescanSubtreesAndDiff_(dirs, out, &links, ownTreeOnly);
      if (!ownTreeOnly || !this->treeRoots_) {
        return this->refollow_(&dirs, links, added);
      }
      const std::vector<std::string> below = this->treeRootsBelow_(dirs);
      return this->refollow_(&dirs, links, added, below.empty() ? nullptr : &below);
    }

    /** Replace the followed and dangling links under `dirs` (sorted; every one when null) by `links`, the links the
     *  walks there met, each followed one with its target's realpath: whether the followed set changed; a link new
     *  or re-pointed goes to `added`. One under `unwalked` (tree roots the walks left alone) is kept unless met. */
    bool refollow_(
      const std::vector<std::string> * dirs,
      const WalkLinks & links,
      std::vector<std::string> & added,
      const std::vector<std::string> * unwalked = nullptr
    ) {
      // A member's link is takeMemberLinks_', kept unless the walks met it (theirs, read now).
      std::unordered_set<std::string> met;
      if (this->members_ || unwalked) {  // none to keep otherwise: no set built
        for (const WalkLink & link : links) {
          met.insert(link.path);
        }
      }
      const auto keep = [&](const std::string & link) {
        if (this->isListedMember_(link)) {
          return !met.count(link);
        }
        return dirs && (!under_any_(*dirs, link) || (unwalked && under_any_(*unwalked, link) && !met.count(link)));
      };
      std::vector<std::pair<std::string, std::string>> next;
      for (const auto & f : this->followed_) {
        if (keep(f.first)) {
          next.push_back(f);
        }
      }
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        it = keep(*it) ? std::next(it) : this->dangling_.erase(it);
      }
      // One realpath per target folder: the links a walk met reach few targets by many paths. A file is resolved
      // per link: its inode may have several names (hard links).
      std::map<std::pair<uint64_t, uint64_t>, std::string> realOf;
      for (const WalkLink & link : links) {
        std::string real;
        if (link.ino != 0 && link.isDir) {
          auto known = realOf.find({link.dev, link.ino});
          if (known == realOf.end() && watch_realpath(link.path.c_str(), real)) {
            known = realOf.emplace(std::make_pair(link.dev, link.ino), real).first;
          }
          if (known != realOf.end()) {
            real = known->second;
          }
        } else if (link.ino != 0) {
          watch_realpath(link.path.c_str(), real);
        }
        if (real.empty()) {
          this->dangling_.insert(link.path);  // checkResolutions walks it once it resolves
          continue;
        }
        std::pair<std::string, std::string> f{link.path, std::move(real)};
        if (!std::binary_search(this->followed_.begin(), this->followed_.end(), f)) {
          added.push_back(link.path);
        }
        next.push_back(std::move(f));
      }
      std::sort(next.begin(), next.end());
      next.erase(std::unique(next.begin(), next.end()), next.end());
      if (next == this->followed_) {
        return false;
      }
      this->setFollowed_(std::move(next));
      return true;
    }

    /** The followed set changed: the watch on the targets beyond the roots is replaced (watchExtra_), and each link in
     *  `added` whose target only the new watch covers is rescanned after (a write before it started), until the set
     *  holds. Whether the watch was replaced. */
    bool followTargets_(std::vector<std::string> & added, std::vector<RawEvent> & out) {
      bool rewatched = false;
      while (this->watchedExtra_ != this->wantedExtra_()) {
        std::vector<std::string> oldExtra = std::move(this->watchedExtra_);
        if (!this->watchExtra_()) {
          this->watchedExtra_ = std::move(oldExtra);
          break;
        }
        rewatched = true;
        std::sort(added.begin(), added.end());
        std::vector<std::string> rescan;  // sorted, outermost: a link's walk covers the links under it
        for (const auto & link : added) {
          if ((rescan.empty() || !watch_root_covers(rescan.back(), link)) && this->newlyWatched_(link, oldExtra)) {
            rescan.push_back(link);
          }
        }
        if (this->members_) {
          std::vector<std::string> treeLinks;
          for (const std::string & link : rescan) {
            if (this->members_->count(link)) {
              this->classifyFile_(link, out);  // a member link: its target only the new watch covers
            } else {
              treeLinks.push_back(link);
            }
          }
          rescan = std::move(treeLinks);
        }
        std::vector<std::string> again;
        if (rescan.empty() || !this->rescanFollowing_(rescan, out, again)) {
          break;
        }
        added = std::move(again);
      }
      return rewatched;
    }

    /** The member links with their targets' realpaths as the followed set (followed, as a root is), one
     *  with no target in dangling_; only the members `reads` names are read, the others keep their entries. Whether
     *  the set changed; a member link new or re-pointed goes to `added`. */
    template <typename Reads>
    bool takeMemberLinks_(std::vector<std::string> & added, const Reads & reads) {
      // A tree walk's link (not a member: followSymlinks only) is refollow_'s, kept; a member's is read or kept.
      const bool walks = this->followsLinks_();
      const auto keep = [&](const std::string & link) {
        return this->members_->count(link) ? !reads(link) : walks;
      };
      std::vector<std::pair<std::string, std::string>> next;
      for (const auto & f : this->followed_) {
        if (keep(f.first)) {
          next.push_back(f);
        }
      }
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        it = keep(*it) ? std::next(it) : this->dangling_.erase(it);
      }
      std::string real;
      for (const std::string & member : *this->members_) {
        if (reads(member) && watch_is_link(member.c_str())) {
          if (watch_realpath(member.c_str(), real)) {
            next.emplace_back(member, std::move(real));
          } else {
            this->dangling_.insert(member);  // checkResolutions follows it once it resolves
          }
        }
      }
      std::sort(next.begin(), next.end());
      if (next == this->followed_) {
        return false;
      }
      for (const auto & f : next) {
        if (!std::binary_search(this->followed_.begin(), this->followed_.end(), f)) {
          added.push_back(f.first);
        }
      }
      this->setFollowed_(std::move(next));
      return true;
    }

    /** The member links under `paths` (sorted), the members rescanSubtreesAndDiff_ read there, read again; a changed
     *  set is watched anew (followTargets_): whether the watch was replaced. */
    bool refreshMemberLinks_(const std::vector<std::string> & paths, std::vector<RawEvent> & out) {
      std::vector<std::string> added;
      const auto reads = [&paths](const std::string & m) {
        return under_any_(paths, m);
      };
      return this->takeMemberLinks_(added, reads) && this->followTargets_(added, out);
    }

    /** Whether followed link `link`'s target lies outside what the roots' watch and `oldExtra`'s covered. */
    bool newlyWatched_(const std::string & link, const std::vector<std::string> & oldExtra) const {
      const auto f =
        std::lower_bound(this->followed_.begin(), this->followed_.end(), std::pair<std::string, std::string>{link, {}});
      if (f == this->followed_.end() || f->first != link) {
        return false;  // dangling or gone: nothing streamed for it
      }
      for (size_t i = 0; i < this->rootReal_.size(); ++i) {
        if (this->rootWatchCovers_(i, f->first, f->second)) {
          return false;
        }
      }
      return std::find_if(oldExtra.begin(), oldExtra.end(), [&](const std::string & e) {
               return watch_root_covers(e, f->second);
             }) == oldExtra.end();
    }

    /** Whether root `i`'s watch reaches `real`, the target of the followed `link`: anything under its realpath (a
     *  recursive watch). */
    virtual bool rootWatchCovers_(size_t i, const std::string & /* link */, const std::string & real) const {
      return !this->rootReal_[i].empty() && watch_root_covers(this->rootReal_[i], real);
    }

    /** The followed targets no root's watch covers, sorted: what the backend watches beyond the roots. */
    std::vector<std::string> wantedExtra_() const {
      std::vector<std::string> extra;
      for (const auto & f : this->followed_) {
        bool covered = false;
        for (size_t i = 0; i < this->rootReal_.size() && !covered; ++i) {
          covered = this->rootWatchCovers_(i, f.first, f.second);
        }
        if (!covered) {
          extra.push_back(f.second);
        }
      }
      std::sort(extra.begin(), extra.end());
      extra.erase(std::unique(extra.begin(), extra.end()), extra.end());
      return extra;
    }

    /** Whether a walk entering followed link `f` reached `cpath`, under its target, through it: not when the way down
     *  passes a folder on the link's own path, a cycle the walk skipped (followCuts_). */
    bool spelledThrough_(const std::pair<std::string, std::string> & f, const char * cpath) const {
      for (auto it = std::lower_bound(
             this->followCuts_.begin(), this->followCuts_.end(), std::pair<std::string, std::string>{f.first, {}}
           );
           it != this->followCuts_.end() && it->first == f.first;
           ++it) {
        if (watch_path_under(cpath, it->second)) {
          return false;
        }
      }
      return true;
    }

    /** Replace the followed links, and their target index and cuts with them. */
    void setFollowed_(std::vector<std::pair<std::string, std::string>> followed) {
      this->followed_ = std::move(followed);
      this->byTarget_.resize(this->followed_.size());
      for (uint32_t i = 0; i < this->byTarget_.size(); ++i) {
        this->byTarget_[i] = i;
      }
      std::stable_sort(this->byTarget_.begin(), this->byTarget_.end(), [this](uint32_t a, uint32_t b) {
        return this->followed_[a].second < this->followed_[b].second;
      });
      this->deriveCuts_();
    }

    /** Orders byTarget_'s entries against the first `n` bytes of an event path, for equal_range. */
    struct FollowedTargetLess {
      const std::vector<std::pair<std::string, std::string>> & followed;
      const char * cpath;
      bool operator()(uint32_t i, size_t n) const {
        return this->followed[i].second.compare(0, std::string::npos, this->cpath, n) < 0;
      }
      bool operator()(size_t n, uint32_t i) const {
        return this->followed[i].second.compare(0, std::string::npos, this->cpath, n) > 0;
      }
    };

    /** Each followed link's cuts, from followed_, roots_ and rootReal_ (every writer of those calls it): the realpath
     * of each folder on the link's own path, from its outermost root down, that lies inside its target. A folder's
     * realpath is its root's, each step down appending a name, or a followed link's target where the step is one: no
     * syscall. */
    void deriveCuts_() {
      this->followCuts_.clear();
      if (!this->roots_ || this->rootReal_.size() != this->roots_->size()) {
        return;  // the roots not resolved yet: derived again once they are
      }
      for (const auto & f : this->followed_) {
        size_t root = SIZE_MAX;  // the outermost root covering the link: every walk's path starts there
        for (size_t i = 0; i < this->roots_->size(); ++i) {
          const std::string & r = (*this->roots_)[i];
          if (watch_root_covers(r, f.first) && (root == SIZE_MAX || r.size() < (*this->roots_)[root].size())) {
            root = i;
          }
        }
        if (root == SIZE_MAX || this->rootReal_[root].empty() || f.first.size() == (*this->roots_)[root].size()) {
          continue;
        }
        const size_t last = f.first.rfind('/');  // f.first[0, last) is the link's folder
        std::string real = this->rootReal_[root];
        for (size_t end = (*this->roots_)[root].size();;) {  // real is f.first[0, end)'s realpath
          if (watch_root_covers(f.second, real)) {
            this->followCuts_.emplace_back(f.first, real);
          }
          if (end >= last) {
            break;
          }
          const size_t next = f.first.find('/', end + 1);
          const auto g = std::lower_bound(
            this->followed_.begin(),
            this->followed_.end(),
            next,
            [&f](const std::pair<std::string, std::string> & e, size_t n) {
              return e.first.compare(0, std::string::npos, f.first, 0, n) < 0;
            }
          );
          if (g != this->followed_.end() && g->first.compare(0, std::string::npos, f.first, 0, next) == 0) {
            real = g->second;
          } else {
            real.append(f.first, end, next - end);
          }
          end = next;
        }
      }
      std::sort(this->followCuts_.begin(), this->followCuts_.end());
    }

    /** Each spelling of the real path `cpath` under a followed link whose target is it or a folder above it (a walk
     *  reached it through that link), built in `scratch` for `fn`: whether any. A lookup per '/' in cpath. */
    template <typename Fn>
    bool forEachFollowedSpelling_(const char * cpath, std::string & scratch, Fn && fn) const {
      if (this->followed_.empty()) {
        return false;
      }
      bool any = false;
      const size_t len = ::strlen(cpath);
      for (size_t end = 1; end <= len; ++end) {
        if (end != len && cpath[end] != '/') {
          continue;
        }
        const auto range = std::equal_range(
          this->byTarget_.begin(), this->byTarget_.end(), end, FollowedTargetLess{this->followed_, cpath}
        );
        for (auto it = range.first; it != range.second; ++it) {
          const auto & f = this->followed_[*it];
          if (this->spelledThrough_(f, cpath)) {
            any = true;
            scratch.assign(f.first);
            scratch.append(cpath + end);
            fn(scratch);
          }
        }
      }
      return any;
    }

    /** Watch the followed targets beyond the roots (wantedExtra_) into watchedExtra_: false, watchedExtra_ left as it
     *  is, when no subscription runs to watch them. */
    virtual bool watchExtra_() { return false; }

    /** Each dangling link that resolves now is followed (a tree's links rescanned, a member's read again) into `out`:
     *  whether the watch on the targets was replaced. */
    bool resolveDangling_(std::vector<RawEvent> & out) {
      if (this->dangling_.empty() || (!this->followsLinks_() && !this->members_)) {
        return false;
      }
      std::vector<std::string> resolved;  // a tree's links, sorted, as dangling_ is
      std::vector<std::string> resolvedMembers;  // the member links
      for (const std::string & link : this->dangling_) {
        if (watch_resolves(link.c_str())) {
          (this->isListedMember_(link) ? resolvedMembers : resolved).push_back(link);
        }
      }
      bool rewatched = false;
      if (!resolvedMembers.empty()) {
        rewatched = this->refreshMemberLinks_(resolvedMembers, out);
        for (const std::string & member : resolvedMembers) {
          this->classifyFile_(member, out);  // its target may lie where a watch already covered
        }
      }
      if (!resolved.empty() && this->followsLinks_()) {
        std::vector<std::string> added;
        rewatched = (this->rescanFollowing_(resolved, out, added) && this->followTargets_(added, out)) || rewatched;
      }
      return rewatched;
    }

    /** `path` and what is known under it, reported deleted and forgotten; whether any was. */
    bool forgetSpelling_(const std::string & path, std::vector<RawEvent> & out) {
      const size_t before = out.size();
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & p = it->first;
        if (p == path || (p.size() > path.size() && p[path.size()] == '/' && p.compare(0, path.size(), path) == 0)) {
          out.push_back(RawEvent{p, WatchEventType::Delete, it->second.isDir});
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
      return out.size() != before;
    }

    /** A followed entry whose stat failed: a dangling link is kept for checkResolutions. */
    void noteDangling_(const std::string & path) {
      if (watch_is_link(path.c_str())) {
        this->dangling_.insert(path);
      }
    }

    /** A watched node whose target went away is a followed link to watch anew, not a removal, when its path is
     *  still a link (no event reaches the link's folder); a root's link is presence's. */
    bool followedLink_(const std::string & path) const {
      return (this->follow_ || this->isListedMember_(path)) && watch_is_link(path.c_str()) && !this->isRoot_(path);
    }

    std::unordered_map<std::string, FileMeta> known_;
    std::vector<std::string> rootReal_;  // each root's realpath as `roots_` lists them, empty when missing
    std::set<std::string> dangling_;  // followSymlinks: links a walk met with no target, until one resolves
    // Folders judged again at the next hand-off: a work tree started or ended (gitFolderSeen_), a rule file changed.
    std::vector<std::string> ruleDirs_;
    std::vector<std::pair<std::string, std::string>> followed_;  // followed link → target realpath, sorted
    std::vector<uint32_t> byTarget_;  // followed_'s indices sorted by target (setFollowed_)
    std::vector<std::pair<std::string, std::string>> followCuts_;  // link → a cycle's realpath under it (deriveCuts_)
    std::vector<std::string> watchedExtra_;  // the followed targets the backend watches beyond the roots (watchExtra_)
  };

}  // namespace fast_fs_hash

#endif
