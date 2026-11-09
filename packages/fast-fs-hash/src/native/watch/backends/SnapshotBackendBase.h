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
#include <memory>
#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  /** `path`'s realpath into `out` (empty, and false, when it does not resolve), one spelling per object: on macOS a
   *  firmlink's long spelling (under /System/Volumes/Data), which realpath keeps, becomes the one FSEvents reports. */
  inline bool watch_realpath(const char * path, std::string & out) {
    char resolved[PATH_MAX];
    if (::realpath(path, resolved) == nullptr) {
      out.clear();
      return false;
    }
    out.assign(resolved);
#ifdef __APPLE__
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
#endif
    return true;
  }

  struct SnapshotBackendBase : WatchBackendBase {
    explicit SnapshotBackendBase(Watcher * w) noexcept : WatchBackendBase(w) {}

    /** Roots are unchanged, so the OS subscription still stands — only the
     *  baseline needs to describe the new member set. The diff goes through the inbox,
     *  the route a backend-thread backend's own events take. */
    void onMembersChanged() override {
      std::vector<RawEvent> out;
      this->rebaselineMembers_(out);
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));
      }
    }

    /** Re-baseline for the new member set; what changed under paths both sets watch goes to `out`. */
    void rebaselineMembers_(std::vector<RawEvent> & out) {
      WatchBaseline old = this->takeBaseline();
      this->refreshConfig_();
      this->baselineKnown_();
      this->diffKept_(old, out);
    }

    WatchBaseline takeBaseline() override { return {std::move(this->known_), this->roots_, this->members_}; }

    /** Diff the new baseline against `old` over the paths both watch: a change whose
     *  event was unread at the rebuild is delivered, not absorbed; the rest is silent. */
    void diffKept_(const WatchBaseline & old, std::vector<RawEvent> & out) const {
      for (const auto & kv : this->known_) {
        if (!watch_targets_cover(old.roots, old.members, kv.first)) {
          continue;
        }
        auto it = old.known.find(kv.first);
        if (it == old.known.end()) {
          out.push_back(RawEvent{kv.first, WatchEventType::Create, kv.second.isDir});
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
      }
      for (const auto & kv : old.known) {
        if (
          !this->known_.count(kv.first) && watch_targets_cover(this->roots_, this->members_, kv.first) &&
          watch_targets_cover(old.roots, old.members, kv.first)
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
      return !ign.prunedBelow(root.c_str(), root.size(), top.size(), b.at.data(), b.at.size(), git.data(), git.size(), true);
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
        path, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, watch_walk_scope(*this->roots_, path)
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
            out.push_back(RawEvent{kv.first, WatchEventType::Create, kv.second.isDir});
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

    /** Re-stat `path` and emit create/update/delete against `known_` (meta-gated). In files mode only
     *  a member is classified: a non-member's entry would read as a create once setFiles() adds it. */
    void classifyFile_(const std::string & path, std::vector<RawEvent> & out) {
      if (this->members_ && !this->members_->count(path)) {
        return;
      }
      FileMeta meta;
      const bool exists = this->statWatchedFile_(path, meta);
      watch_classify_meta(this->known_, path, exists, meta, out);
    }

    /** Stat a file the backend watches. A root or listed member linking to a file is followed, as a root linking to a
     *  folder is (not on Windows, where a stat reads the link itself); followSymlinks decides for the links a walk
     *  meets. */
    bool statWatchedFile_(const std::string & path, FileMeta & meta) const {
      return poll_stat_file(path.c_str(), meta, this->follow_ || this->isRoot_(path) || this->isListedMember_(path));
    }

    /** Stat the watched set directly into `out` — the files-mode baseline.
     *  Enumerating the roots instead would be O(entries in the members' dirs),
     *  which is unbounded when a member happens to live in a directory holding
     *  thousands of files. `known_` holds only members in files mode: every classify
     *  and rescan skips non-members, so nothing else reaches delivery. */
    void scanMembers_(std::unordered_map<std::string, FileMeta> & out) const {
      for (const auto & m : *this->members_) {
        FileMeta meta;
        if (poll_stat_member(m, this->directories_, meta)) {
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
      if (this->members_) {
        this->scanMembers_(this->known_);
      } else if (this->roots_) {
        watch_scan_roots(
          *this->roots_, this->ignoreOrEmpty(), this->follow_, this->known_, this->directories_, this->shallow_, links
        );
      }
    }

    /** Re-scan, diff against `known_` into `out`, then adopt the fresh set —
     *  recovers events dropped by an OS overflow or a structural dir change. */
    void rescanAllAndDiff_(std::vector<RawEvent> & out, WalkLinks * links = nullptr) {
      std::unordered_map<std::string, FileMeta> fresh;
      if (this->members_) {
        this->scanMembers_(fresh);
      } else if (this->roots_) {
        watch_scan_roots(
          *this->roots_, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, this->shallow_, links
        );
      } else {
        return;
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

    /** Walk each of `dirs` and every root below it into `fresh` (tree mode); `links` as rescanSubtreesAndDiff_'s. */
    void walkSubtrees_(
      const std::vector<std::string> & dirs, std::unordered_map<std::string, FileMeta> & fresh, WalkLinks * links
    ) const {
      for (const std::string & dir : dirs) {
        FileMeta here;
        // A folder that became a link is what the walk meets: followed only under followSymlinks, unless a root or a
        // listed member.
        if (
          this->follow_ || this->isRoot_(dir) || this->isListedMember_(dir) || poll_stat_dir(dir.c_str(), here, false) ||
          poll_stat_file(dir.c_str(), here, false)
        ) {
          watch_scan_root(
            dir,
            this->ignoreOrEmpty(),
            this->follow_,
            fresh,
            this->directories_,
            this->roots_ ? watch_walk_scope(*this->roots_, dir) : WatchWalkScope(),
            this->shallow_,
            links,
            !this->isRoot_(dir)
          );
        }
        // A root below `dir` is its own walk, which dir's may not reach (a link root, a files-set root's members).
        for (const auto & root : this->rootsUnder_(dir + "/")) {
          watch_scan_root(
            root,
            this->ignoreOrEmpty(),
            this->follow_,
            fresh,
            this->directories_,
            watch_walk_scope(*this->roots_, root),
            this->shallow_,
            links
          );
        }
      }
    }

    /** Scoped {@link rescanAllAndDiff_}: rescan the subtrees of `dirs` (sorted; files mode: the members under them)
     *  and diff only the `known_` entries under them, adopting the fresh metas, in one pass over `known_` whatever
     *  their count. `links`: the links under them the walks followed or found dangling. */
    void rescanSubtreesAndDiff_(
      const std::vector<std::string> & dirs, std::vector<RawEvent> & out, WalkLinks * links = nullptr
    ) {
      std::unordered_map<std::string, FileMeta> fresh;
      if (this->members_) {  // files mode: each member under them read as scanMembers_ reads it (a link followed)
        FileMeta meta;
        for (const std::string & m : *this->members_) {
          if (under_any_(dirs, m) && poll_stat_member(m, this->directories_, meta)) {
            fresh[m] = meta;
          }
        }
      } else {
        this->walkSubtrees_(dirs, fresh, links);
      }
      for (const auto & kv : fresh) {
        auto it = this->known_.find(kv.first);
        if (it == this->known_.end()) {
          out.push_back(RawEvent{kv.first, WatchEventType::Create, kv.second.isDir});
        } else {
          watch_emit_present(kv.first, it->second, kv.second, out);
        }
        this->known_[kv.first] = kv.second;
      }
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & p = it->first;
        if (under_any_(dirs, p) && !fresh.count(p)) {
          out.push_back(RawEvent{p, WatchEventType::Delete, it->second.isDir});
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
    }

#ifndef _WIN32
    /** A followed entry whose stat failed: a dangling link is kept for checkResolutions. */
    void noteDangling_(const std::string & path) {
      struct stat lst;
      if (::lstat(path.c_str(), &lst) == 0 && S_ISLNK(lst.st_mode)) {
        this->dangling_.insert(path);
      }
    }

    /** A watched node whose target went away is a followed link to watch anew, not a removal, when its path is
     *  still a link (no event reaches the link's folder); a root's link is presence's. */
    bool followedLink_(const std::string & path) const {
      struct stat lst;
      return (this->follow_ || this->isListedMember_(path)) && ::lstat(path.c_str(), &lst) == 0 && S_ISLNK(lst.st_mode) &&
        !this->isRoot_(path);
    }
#endif

    std::unordered_map<std::string, FileMeta> known_;
    std::vector<std::string> rootReal_;  // each root's realpath as `roots_` lists them, empty when missing
    std::set<std::string> dangling_;  // followSymlinks: links a walk met with no target, until one resolves
  };

}  // namespace fast_fs_hash

#endif
