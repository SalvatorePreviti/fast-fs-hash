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

#include "PollBackend.h"  // watch_scan_roots / watch_classify / watch_diff
#include "WatchBackendBase.h"

#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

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
        } else if (!kv.second.isDir && it->second.differs(kv.second)) {
          out.push_back(RawEvent{kv.first, WatchEventType::Update});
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

    /** Re-stat `path` and emit create/update/delete against `known_` (meta-gated). In files mode only
     *  a member is classified: a non-member's entry would read as a create once setFiles() adds it. */
    void classifyFile_(const std::string & path, std::vector<RawEvent> & out) {
      if (this->members_ && !this->members_->count(path)) {
        return;
      }
      watch_classify(this->known_, path, this->follow_, out);
    }

    /** Stat the watched set directly into `out` — the files-mode baseline.
     *  Enumerating the roots instead would be O(entries in the members' dirs),
     *  which is unbounded when a member happens to live in a directory holding
     *  thousands of files. `known_` holds only members in files mode: every classify
     *  and rescan skips non-members, so nothing else reaches delivery. */
    void scanMembers_(std::unordered_map<std::string, FileMeta> & out) const {
      for (const auto & m : *this->members_) {
        FileMeta meta;
        if (poll_stat_file(m.c_str(), meta, this->follow_)) {
          out[m] = meta;
        } else if (this->directories_ && poll_stat_dir(m.c_str(), meta, this->follow_)) {
          out[m] = meta;
        }
      }
    }

    /** Rebuild the baseline `known_` set (emits nothing). */
    void baselineKnown_() {
      this->known_.clear();
      if (this->members_) {
        this->scanMembers_(this->known_);
      } else if (this->roots_) {
        watch_scan_roots(
          *this->roots_, this->ignoreOrEmpty(), this->follow_, this->known_, this->directories_, this->shallow_
        );
      }
    }

    /** Re-scan, diff against `known_` into `out`, then adopt the fresh set —
     *  recovers events dropped by an OS overflow or a structural dir change. */
    void rescanAllAndDiff_(std::vector<RawEvent> & out) {
      std::unordered_map<std::string, FileMeta> fresh;
      if (this->members_) {
        this->scanMembers_(fresh);
      } else if (this->roots_) {
        watch_scan_roots(*this->roots_, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, this->shallow_);
      } else {
        return;
      }
      watch_diff(this->known_, fresh, out);
      this->known_ = std::move(fresh);
    }

    /** `dir` relative to the watcher root that contains it (empty if `dir` is a
     *  root, or has no known containing root) — so a subtree scan matches ignore
     *  globs against the watcher-root-relative path, not the subtree-relative one. */
    std::string relBaseOf_(const std::string & dir) const {
      if (this->roots_) {
        for (const auto & r : *this->roots_) {
          if (dir == r) {
            return std::string();
          }
          if (dir.size() > r.size() && dir.compare(0, r.size(), r) == 0 && dir[r.size()] == '/') {
            return dir.substr(r.size() + 1);
          }
        }
      }
      return std::string();
    }

    /** Scoped {@link rescanAllAndDiff_}: rescan only `dir`'s subtree and diff the
     *  `known_` entries under it (prefix-limited so nothing outside is touched),
     *  adopting the fresh metas. Cheaper than a full-tree rescan when a structural
     *  change or notification drop is confined to one directory. */
    void rescanSubtreeAndDiff_(const std::string & dir, std::vector<RawEvent> & out) {
      std::unordered_map<std::string, FileMeta> fresh;
      watch_scan_root(
        dir, this->ignoreOrEmpty(), this->follow_, fresh, this->directories_, this->relBaseOf_(dir), this->shallow_
      );
      for (const auto & kv : fresh) {
        if (this->members_ && !this->members_->count(kv.first)) {
          continue;  // as classifyFile_: known_ holds only members in files mode
        }
        auto it = this->known_.find(kv.first);
        if (it == this->known_.end()) {
          out.push_back(RawEvent{kv.first, WatchEventType::Create, kv.second.isDir});
        } else if (!kv.second.isDir && it->second.differs(kv.second)) {
          out.push_back(RawEvent{kv.first, WatchEventType::Update});  // dirs never update
        }
        this->known_[kv.first] = kv.second;
      }
      const std::string prefix = dir + "/";
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & p = it->first;
        // A shallow scan lists only dir's direct entries: one deeper (a nested root's) it never saw.
        const bool scanned = p == dir ||
          (p.compare(0, prefix.size(), prefix) == 0 && (!this->shallow_ || p.find('/', prefix.size()) == std::string::npos));
        if (scanned && !fresh.count(p)) {
          out.push_back(RawEvent{p, WatchEventType::Delete, it->second.isDir});
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
    }

    std::unordered_map<std::string, FileMeta> known_;
  };

}  // namespace fast_fs_hash

#endif
