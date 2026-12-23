#ifndef _FAST_FS_HASH_WATCH_POLL_BACKEND_H
#define _FAST_FS_HASH_WATCH_POLL_BACKEND_H

/**
 * PollBackend.h — the backend that scans: the fallback at an OS limit, and where the OS has no watch calls.
 */

#include "watch/WatchSnapshotFormat.h"
#include "watch/Watcher.h"
#include "watch/watch-classify.h"
#include "watch/watch-walk.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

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

    bool knows(const std::string & path) override {
      const std::scoped_lock lk(this->scanMu_);
      return this->snapshot_.contains(path);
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
      GitWatchTrees * git = cfg.ignore ? cfg.ignore->git.get() : nullptr;
      if (git != nullptr) {  // with no tree too: the work trees of the listed files' folders (waitForGit, gitState)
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
        std::vector<std::string> changed;
        if (git != nullptr) {
          git_forget_changed(*git, this->scanEvents_, from, *cfg.treeRoots, changed);
        }
        if (changed.empty()) [[likely]] {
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

}  // namespace fast_fs_hash

#endif
