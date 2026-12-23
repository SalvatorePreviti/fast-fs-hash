#ifndef _FAST_FS_HASH_WATCH_WATCHER_IMPL_H
#define _FAST_FS_HASH_WATCH_WATCHER_IMPL_H

/**
 * Watcher_impl.h — the Watcher's members that stat, walk or make the poll backend: root presence, the git tracked set,
 * snapshots, the swap to polling.
 */

#include "io/read-file.h"
#include "watch/WatchSnapshotFormat.h"
#include "watch/Watcher.h"
#include "watch/backends/PollBackend.h"
#include "watch/watch-classify.h"
#include "watch/watch-walk.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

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
    const uint64_t broken = git_broken_reads_;
    std::vector<std::string> next = this->trackedIgnored_(treeRoots);
    if (broken != git_broken_reads_) [[unlikely]] {
      this->trackedRulesId_ = 0;  // no rules' id: read again at the next check
      return false;
    }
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
        // One the backend still knows was watched all along: the limit met as the rules moved, no walk deleted it.
        const bool decides = events != nullptr && !listedHere && !(this->backend_ && this->backend_->knows(path));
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
    if (this->treesOwner_) {
      if (KeptBytes kept = this->treesOwner_->keptBytes(); !kept.empty()) [[likely]] {  // else at the next check
        this->tellKept_(std::move(kept));
      }
    }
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
      fsh_reject_pending(env, ask.deferred);
    }
  }

  inline void Watcher::loadSnapshot_() {
    OwnedBuf<> read;
    std::string_view bytes = this->snapshotBytes_;
    if (!this->snapshotPath_.empty()) {
      read = read_file_bytes(this->snapshotPath_, {WATCH_RESTORE_MAGIC, sizeof(WATCH_RESTORE_MAGIC)});
      bytes = {reinterpret_cast<const char *>(read.ptr), read.len};
      if (!read) {
        this->reportError("cannot read the watch snapshot " + this->snapshotPath_, "ESNAPSHOT");
        return;
      }
    }
    std::string key;
    auto restore = std::make_unique<WatchBaseline>();
    const bool parsed = watch_snapshot_parse(bytes.data(), bytes.size(), key, *restore);
    read.reset();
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
