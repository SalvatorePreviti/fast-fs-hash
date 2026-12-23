#ifndef _FAST_FS_HASH_WATCH_WATCHER_H
#define _FAST_FS_HASH_WATCH_WATCHER_H

/**
 * Per-instance watcher core (backend-agnostic).
 *
 * Owns the per-path coalescing map, the debounce timer, the persistent JS
 * delivery path (Napi::FunctionReference under the addon's async context), the
 * hold JS reports (a pause, a settling async listener), and lifecycle/teardown. The actual
 * OS/poll backend is an `IWatchBackend` plugged in via `attachBackend()`:
 *
 *   - loop-thread backends (poll timer, inotify/kqueue uv_poll) hand raw events
 *     straight to `ingest()`, or to `ingestSoon()` when read inside a JS call
 *     (a barrier's, a rebuild's or a member change's drain);
 *   - off-loop backends (FSEvents GCD queues, Windows IOCP) call
 *     `pushEventsFromBackendThread()` which enqueues on a lock-guarded inbox and
 *     wakes the loop via the core's uv_async.
 *
 * Both paths funnel into the same coalesce → debounce → hold → batch-deliver
 * pipeline; a target change prunes what it stops watching. The core's uv handles
 * are unref'd unless the caller asked `ref()` or a `flush()` is pending.
 */

#include "core/AddonData.h"
#include "core/glob.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-index-entries.h"
#include "git/git-shared-told.h"
#include "io/path-spelling.h"
#include "watch/WatchGitIgnore.h"
#include "watch/WatchGitState.h"
#include "watch/WatchTypes.h"

#include <algorithm>
#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <optional>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** The one place the ignore set decides targets: a listed root or member wins over every rule, so only an absolute
   *  `ignore` path drops one inside it. A member in `keptBefore`, the previous kept set, is kept unmatched. */
  inline void watch_drop_ignored_targets(
    const IgnoreSet & ignore,
    std::vector<std::string> & roots,
    std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::unordered_set<std::string> * keptBefore
  ) {
    if (ignore.prefixes.empty()) {
      return;
    }
    if (members) {
      std::shared_ptr<std::unordered_set<std::string>> kept;  // a copy only once a member is dropped
      for (const auto & member : *members) {
        if (
          ((keptBefore == nullptr) || !keptBefore->contains(member)) &&
          ignore.prefixMatches(member.c_str(), member.size())
        ) {
          if (!kept) {
            kept = std::make_shared<std::unordered_set<std::string>>(*members);
          }
          kept->erase(member);
        }
      }
      if (kept) {
        members = std::move(kept);
      }
    }
    roots.erase(
      std::ranges::remove_if(
        roots,

        [&ignore](const std::string & root) {
          return ignore.prefixMatches(root.c_str(), root.size());
        }
      ).begin(),
      roots.end()
    );
  }

  /** What a watcher subscribes to: the sorted tree roots and the folders holding the members (a member's folder is
   *  watched shallowly, never collapsed into a folder above it). The tree roots themselves when no member is listed. */
  inline std::shared_ptr<const std::vector<std::string>> watch_subscribed_roots(
    const std::shared_ptr<const std::vector<std::string>> & treeRoots, const std::unordered_set<std::string> * members
  ) {
    if ((members == nullptr) || members->empty()) {
      return treeRoots;
    }
    std::vector<std::string> all(*treeRoots);
    all.reserve(treeRoots->size() + members->size());
    for (const auto & member : *members) {
      const size_t slash = member.rfind('/');
      all.emplace_back(slash != 0 && slash != std::string::npos ? member.substr(0, slash) : std::string("/"));
    }
    watch_sort_roots(all);
    all.erase(std::ranges::unique(all).begin(), all.end());
    return std::make_shared<const std::vector<std::string>>(std::move(all));
  }

  class Watcher;

  /** Thread-safe snapshot of a watcher's config, copied by a backend at scan/setup time. */
  struct WatchConfigSnapshot {
    std::shared_ptr<const std::vector<std::string>> roots;  // what is subscribed: tree roots and member folders
    std::shared_ptr<const std::unordered_set<std::string>> members;  // the listed files (null or empty: none)
    std::shared_ptr<const IgnoreSet> ignore;
    bool followSymlinks = false;
    bool directories = false;  // also emit directory create/delete events
    std::shared_ptr<const std::vector<std::string>> treeRoots;  // the roots watched recursively, by the rules
  };

  /** What is at a root's path (Watcher::checkPresence_). */
  enum class WatchRootKind : uint8_t { Absent, File, Dir };

  /** A root's kind and file identity: another file of the same kind (replaced in place, a link retargeted, to
   *  another volume too) moves the root as a kind change does. */
  struct WatchRootPresence {
    WatchRootKind kind = WatchRootKind::Absent;
    uint64_t dev = 0;
    uint64_t ino = 0;
    bool lost = false;  // its watch ended or a read missed it (rootLost, rootAway): the next check moves it
  };

  /** A backend's baseline and the targets it was taken for: what a rebuild or a swap hands over. */
  struct WatchBaseline {
    std::unordered_map<std::string, FileMeta> known;
    std::shared_ptr<const std::vector<std::string>> roots;
    std::shared_ptr<const std::unordered_set<std::string>> members;
    std::shared_ptr<const std::vector<std::string>> treeRoots;  // with members, what `known` covers
    std::vector<std::string> unsure;  // racy file records that may hold a write no event of which was read (handOver)
  };

  /**
   * Backend interface. One concrete backend per watcher, chosen by platform /
   * the `backend` option. Lives and is driven entirely on the loop thread
   * except where noted; delivers events to the core via the watcher.
   */
  struct IWatchBackend {
    virtual ~IWatchBackend() = default;

    /** The initial baseline and OS subscriptions, on a pool thread: the core makes no other call into the backend
     *  until `started()`, and this may call only the core's thread-safe members (snapshotConfig, reportError,
     *  requestFallback, pushEventsFromBackendThread). */
    virtual void start() = 0;

    /** On the loop thread once `start()` returned: begin reading the OS (the uv handles `start()` cannot touch). */
    virtual void started() {}

    /** Before the targets change, still under the old ones: read what the OS already holds for the old
     *  watches into the core (a loop-thread backend drains; the others hold nothing to read on this thread). */
    virtual void drainForTargetChange() {}

    /** Re-read roots/members from the watcher after a dynamic set change. */
    virtual void onTargetsChanged() = 0;

    /** Membership changed but the roots did not. The default re-runs the full
     *  targets path, which is always correct; backends whose subscription does
     *  not depend on the member set override it with a cheaper re-baseline. */
    virtual void onMembersChanged() { this->onTargetsChanged(); }

    /** The watcher is closing: a walk running off the loop thread may end before its next folder, as nothing it
     *  gathers is delivered. Called before beginStop on close only, never at a fallback to polling, whose baseline is
     *  the walk's whole result. */
    virtual void cancelWalks() noexcept {}

    /** Begin stopping delivery. Return true if fully stopped synchronously, or
     *  false if teardown completes asynchronously (the backend then calls
     *  Watcher::onBackendStopped() on the loop thread). */
    virtual bool beginStop() = 0;

    /** Number of uv handles the backend will uv_close in closeHandles(). */
    virtual int handleCount() const = 0;

    /** uv_close all backend-owned handles. Each MUST use a close callback that
     *  recovers the owning Watcher and calls `Watcher::onHandleClosed(this)` (the
     *  handles' `.data` points to the backend, not the Watcher — so the generic
     *  Watcher close callback cannot be reused here). */
    virtual void closeHandles() = 0;

    /** The roots `moved` were removed, created or replaced: rewatch them, so the diff reports the files they
     *  took or brought. At a target change (`targetsChanged`) this one call covers the target change too. */
    virtual void onPresenceChanged(const std::vector<std::string> & /*moved*/, bool /*targetsChanged*/) {
      this->onTargetsChanged();
    }

    /** With the roots' check (`barrier`: before a barrier's requestBarrier): a dangling followed link (a member's too)
     *  is walked once it resolves, a root watched by its real path is re-watched when that moved, and the rule files
     *  no tree event reaches are checked (SnapshotBackendBase::checkRuleFiles_; poll checks all three in its scan). */
    virtual void checkResolutions(bool /*barrier*/) {}

    /** On the thread meeting a barrier, which owns the baseline: the baseline and the targets it covers serialized
     *  into `out` with `key` (watch_snapshot_serialize). */
    virtual void writeBaseline(const std::string & key, std::string & out) = 0;

    /** On the loop thread, before a target change: whether the baseline holds `path`. False where another thread owns
     * it (FSEvents, Win32): the core then goes by the events alone. */
    virtual bool knows(const std::string & /*path*/) { return false; }

    /** At a swap to polling: stopped (beginStop), its baseline handed over with its `unsure` named; it is retired
     *  after. None by default: polling is never swapped. */
    virtual WatchBaseline handOver() {
      this->beginStop();
      return {};
    }

    /** Make every OS event before this call reach the core, then report `seq` met through `Watcher::barrierMet`
     *  with them: after the events it pushed, or beside those it ingests in the same callback (the met is delivered on
     *  a later loop turn). A rescan (a drop's, or a fallback's) meets every barrier asked before it started. */
    virtual void requestBarrier(uint64_t seq) = 0;
  };

  class Watcher : NonCopyable {
   public:
    Watcher(napi_env env, AddonData * addon) noexcept : env_(env), addon_(addon) {
      napi_get_uv_event_loop(env, &this->loop_);

      uv_timer_init(this->loop_, &this->debounceTimer_);
      this->debounceTimer_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->debounceTimer_));

      uv_timer_init(this->loop_, &this->presenceTimer_);
      this->presenceTimer_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->presenceTimer_));

      uv_async_init(this->loop_, &this->deliverAsync_, deliver_async_cb_);
      this->deliverAsync_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->deliverAsync_));
    }

    /** The backend goes first, while every core member it may still reach (inboxMu_, the async handle) is whole:
     *  members alone would die in reverse order, the mutex before the backend draining its queue. */
    ~Watcher() { this->backend_.reset(); }

    // ---- Configuration (JS thread) ----

    void setOnChange(Napi::Function callback) { this->onChange_ = Napi::Persistent(callback); }
    void setOnError(Napi::Function callback) { this->onError_ = Napi::Persistent(callback); }

    /** `treeRoots` watched recursively by the rules, `members` (null: none) whatever they say; `waitForGit` holds
     *  delivery while git holds the index of a work tree holding them; `gitState` reports a move of such a work
     *  tree's git state (checkGitState_); `gitTracked` watches as listed the files their indexes track that git's own
     *  ignore files ignore (tracked_); `gitEnv`, where those three find the work trees (workTreeTops_). */
    void configure(
      std::vector<std::string> treeRoots,
      std::shared_ptr<const std::unordered_set<std::string>> members,
      std::shared_ptr<const IgnoreSet> ignore,
      bool followSymlinks,
      bool directories,
      bool waitForGit,
      bool gitState,
      bool gitTracked,
      GitEnv gitEnv
    ) {
      if (!ignore) {
        ignore = std::make_shared<const IgnoreSet>();
      }
      watch_sort_roots(treeRoots);
      watch_drop_ignored_targets(*ignore, treeRoots, members, nullptr);
      auto tree = std::make_shared<const std::vector<std::string>>(std::move(treeRoots));
      auto roots = watch_subscribed_roots(tree, members.get());
      this->waitForGit_ = waitForGit;
      this->gitState_ = gitState;
      this->treesOwner_ = ignore->git;
      this->rootTrees_ = GitRootTrees(std::move(gitEnv));
      this->gitTracked_ = gitTracked && ignore->git != nullptr;  // without git's rules, nothing tracked is ignored
      if (this->gitTracked_) {
        auto callerRules = std::make_shared<IgnoreSet>();  // the caller's rules alone: git's files and defaults dropped
        callerRules->prefixes = ignore->prefixes;
        callerRules->folder = ignore->folder;
        callerRules->copyRulesFrom(*ignore);
        callerRules->git = nullptr;  // judged with one frame: the defaults, outside every work tree, never apply
        this->trackedRules_ = std::move(callerRules);
      }
      this->callerMembers_ = members;
      if (waitForGit) {
        this->resolveGitTrees_(
          roots, false, nullptr
        );  // before any delivery; under gitState, the start task takes their state
      }
      const std::scoped_lock lk(this->cfgMu_);
      this->treeRoots_ = std::move(tree);
      this->roots_ = std::move(roots);
      this->members_ = std::move(members);
      this->ignore_ = std::move(ignore);
      this->followSymlinks_ = followSymlinks;
      this->directories_ = directories;
    }

    void setDelivery(
      uint32_t pollIntervalMs, uint32_t debounceMs, uint32_t maxDebounceMs, bool leading, bool alwaysStat
    ) noexcept {
      this->pollIntervalMs_ = (pollIntervalMs != 0U) ? pollIntervalMs : WATCH_DEFAULT_POLL_INTERVAL_MS;
      this->debounceMs_ = debounceMs;
      this->maxDebounceMs_ = maxDebounceMs;
      this->leading_ = leading;
      this->alwaysStat_ = alwaysStat;
    }

    /** Report at start the files modified at or after `sinceMs` (as `Stats.mtimeMs`); before start only. */
    void setSince(double sinceMs) noexcept { this->sinceMs_ = sinceMs; }

    /** A writeSnapshot or getWatched asked: met with barrier `seq`, its bytes filled where the barrier is met (under
     *  inboxMu_). */
    struct SnapshotAsk {
      uint64_t seq;
      Napi::Promise::Deferred deferred;
      std::string bytes;
      bool list;  // getWatched: resolved with the paths, not the bytes
    };

    /** Loop thread: resolve `deferred` with the baseline as a snapshot (a Buffer), or `list`: its paths, once a barrier
     *  delivered every change on disk before the call, copied where the backend meets it: it holds every change that
     *  barrier delivers (one read after the copy comes again at a restore). Rejected when closing. */
    void snapshot(Napi::Promise::Deferred deferred, bool list) {
      if (this->closing_) {
        deferred.Reject(Napi::Error::New(Napi::Env(this->env_), "Watcher is closed").Value());
        return;
      }
      SnapshotAsk ask{.seq = 0, .deferred = deferred, .bytes = {}, .list = list};
      this->barrier(Napi::Promise::Deferred::New(Napi::Env(this->env_)), &ask);
    }

    /** The options shaping a baseline's entries (ignore, followSymlinks, directories), written in each snapshot: one
     *  restored must hold the same. Before start. */
    void setSnapshotKey(std::string key) { this->snapshotKey_ = std::move(key); }

    /** Restore from a snapshot (WatchOptions.snapshot) at start: its path, read on the pool, or its bytes. */
    void setSnapshot(std::string path, std::string bytes) {
      this->snapshotPath_ = std::move(path);
      this->snapshotBytes_ = std::move(bytes);
      this->snapshotGiven_ = true;
    }

    /** A backend's initial baseline taken, on the thread owning `baseline`, for the targets `treeRoots` and `members`:
     *  what changed since the restored snapshot, or its files modified at or after since as updates, go to the core.
     *  Any thread: both are set before start. */
    void reportStart(
      const std::unordered_map<std::string, FileMeta> & baseline,
      const std::shared_ptr<const std::vector<std::string>> & treeRoots,
      const std::shared_ptr<const std::unordered_set<std::string>> & members
    ) {
      this->baselining_(nullptr);  // on the thread owning the baseline, before its first batch
      this->startTree_ = treeRoots;  // finishStart_'s retarget starts from these
      if (this->restore_) {
        this->reportRestore_(baseline, treeRoots, members);
        return;
      }
      if (!this->sinceMs_) [[likely]] {
        return;
      }
      const double since = *this->sinceMs_;
      std::vector<RawEvent> evs;
      for (const auto & [path, meta] : baseline) {
        if (!meta.isDir && watch_mtime_ms(meta.mtime_ns) >= since) {
          evs.push_back(
            RawEvent{
              .path = path,
              .type = WatchEventType::Update,
              .isDir = false,
              .size = meta.size,
              .mtime_ns = meta.mtime_ns,
            }
          );
        }
      }
      if (!evs.empty()) {
        this->pushEventsFromBackendThread(std::move(evs));
      }
    }

    void attachBackend(std::unique_ptr<IWatchBackend> backend, std::string name) noexcept {
      this->backend_ = std::move(backend);
      this->backendName_ = std::move(name);
    }

    /** Whether `path` is watched as a listed file: the caller's, or a tracked file git's rules ignore (gitTracked). */
    bool isListed(const std::string & path) {
      const std::scoped_lock lk(this->cfgMu_);
      return this->members_ && this->members_->contains(path);
    }

    /** The backend running now: the one attached, or "poll" once a limit swapped it. */
    const std::string & backendName() const noexcept { return this->backendName_; }

    /** The paths held undelivered now (loop thread): a pause's, a debounce's, a busy listener's. */
    std::vector<std::string> pendingPaths() const {
      std::vector<std::string> paths;
      paths.reserve(this->pending_.size());
      for (const auto & kv : this->pending_) {
        paths.push_back(kv.first);
      }
      return paths;
    }

    /** The paths of the events an off-loop backend pushed that the loop thread has not taken in yet (tests only). */
    std::vector<std::string> inboxedPaths() {
      std::vector<std::string> paths;
      const std::scoped_lock lk(this->inboxMu_);
      paths.reserve(this->inbox_.size());
      for (const auto & event : this->inbox_) {
        paths.push_back(event.path);
      }
      return paths;
    }

    /** Whether the start task has ended, finishStart_ not having run yet (tests only). */
    bool startTaskDone() const noexcept { return this->startState_.load(std::memory_order_acquire) == START_DONE; }

    /** A backend at an OS limit, or one that can watch nothing more (a failed subscription, an
     *  unreadable fd), asks to be replaced by polling (any thread). The core swaps at the next
     *  loop turn, outside the backend's own frames; a barrier it meets until then is not kept. */
    void requestFallback() {
      this->fallbackWanted_.store(true, std::memory_order_release);
      uv_async_send(&this->deliverAsync_);
    }

    /** Record this watcher's key in AddonData::heldWatchers so it can self-unregister. */
    void setHandleKey(int32_t key) noexcept { this->handleKey_ = key; }

    /** Replace roots + membership in place, then let the backend reconcile.
     *  A membership-only change still needs a notify: the snapshot backends
     *  baseline from the member set, and kqueue registers an fd per member, so
     *  neither can be left describing the previous set. */
    void updateTargets(
      std::vector<std::string> treeRoots, std::shared_ptr<const std::unordered_set<std::string>> members
    ) {
      watch_sort_roots(treeRoots);
      watch_drop_ignored_targets(
        *this->ignore_, treeRoots, members, this->callerMembers_.get()
      );  // ignore_: set once, by configure
      this->callerMembers_ = std::move(members);
      this->setTargets_(std::make_shared<const std::vector<std::string>>(std::move(treeRoots)), true);
    }

    /** Swap the targets to `tree` and the listed files (the caller's, with tracked_ once started), then retarget the
     *  backend; `byCaller`: a target change the caller made, which the git work trees follow. */
    void setTargets_(const std::shared_ptr<const std::vector<std::string>> & tree, bool byCaller) {
      const bool starting = this->starting_();
      const bool gitRead = this->gitState_ || this->gitTracked_;
      std::vector<RawEvent> gitEvents;
      if (this->backend_ && !starting) {
        this->backend_->drainForTargetChange();  // the old watches' events, judged by the old targets, before the
      }  // members are read: a batch moving tracked_ re-targets first
      if (byCaller && (gitRead ? !starting : this->waitForGit_)) {  // while starting, the start task owns gitRoots_
        auto gitRoots = this->gitRootsFor_(tree);
        if (
          !this->gitRoots_ || *gitRoots != *this->gitRoots_ ||
          (this->gitTracked_ && *tree != *this->trackedRoots_)  // a folder both a listed file's and then a root's
        ) {
          if (gitRead) {
            this->retargetGit_(tree, std::move(gitRoots), gitEvents);
          } else {
            this->resolveGitTrees_(std::move(gitRoots), false, nullptr);
          }
        }
      }
      auto members = this->listedMembers_(!starting);
      auto roots = watch_subscribed_roots(tree, members.get());
      bool rootsChanged;  // a tree root, or a folder subscribed
      bool membersChanged;
      std::shared_ptr<const std::vector<std::string>> before;
      {
        const std::scoped_lock lk(this->cfgMu_);
        before = this->treeRoots_;
        rootsChanged = *this->treeRoots_ != *tree || *this->roots_ != *roots;
        membersChanged = members ? !this->members_ || *this->members_ != *members : this->members_ != nullptr;
      }
      if (!rootsChanged && !membersChanged) {
        this->mergeSoon_(gitEvents);
        return;
      }
      this->mergeSoon_(gitEvents);  // before the prune: what the new targets do not cover goes
      {
        const std::scoped_lock lk(this->cfgMu_);
        this->treeRoots_ = tree;
        this->roots_ = std::move(roots);
        this->members_ = members;
      }
      if (starting) {
        this->targetsChangedWhileStarting_ = true;  // the backend retargets from what its walk read (finishStart_)
        this->pruneUndelivered_(tree, members);
        return;
      }
      this->retargetBackend_(rootsChanged, membersChanged, before);
      this->pruneUndelivered_(tree, members);
    }

    /** The backend half of a target change, the config already swapped. */
    void retargetBackend_(
      bool rootsChanged, bool membersChanged, const std::shared_ptr<const std::vector<std::string>> & before
    ) {
      this->baselining_(before);
      const std::vector<std::string> moved = this->refreshPresence_();
      if (!moved.empty()) {
        this->backend_->onPresenceChanged(moved, true);
      } else if (rootsChanged) {
        this->backend_->onTargetsChanged();  // subsumes the membership change
      } else if (membersChanged) {
        this->backend_->onMembersChanged();
      }
      this->baselining_(nullptr);
    }

    /** A backend's baseline runs (its start, a target change), `before` the tree roots it watched until then, or has
     *  returned (null): a work tree coming or going meanwhile moves only the files of those roots
     *  (GitWatchTrees::baselining). */
    void baselining_(std::shared_ptr<const std::vector<std::string>> before) const {
      if (this->ignore_ && this->ignore_->git) [[unlikely]] {
        this->ignore_->git->baselining(std::move(before));
      }
    }

    /** After a target change has returned from the backend, every event judged by the old targets is in
     *  pending_ or the inbox (what follows, a retiring FSEvents stream's too, is judged by the new targets):
     *  what the new targets do not cover is never delivered. */
    void pruneUndelivered_(
      const std::shared_ptr<const std::vector<std::string>> & treeRoots,
      const std::shared_ptr<const std::unordered_set<std::string>> & members
    ) {
      std::vector<RawEvent> inboxed;
      {
        const std::scoped_lock lk(this->inboxMu_);
        inboxed.swap(this->inbox_);
      }
      this->takeBatch_(inboxed);  // as drainInbox_ takes it: a batch moving tracked_ re-targets, later than this swap
      for (auto it = this->pending_.begin(); it != this->pending_.end();) {
        if (watch_targets_cover(treeRoots, members, it->first)) [[likely]] {
          ++it;
        } else if (it->second.git) {
          it->second.file = WatchEventType::None;  // a work tree's top above the roots: its git move only
          it->second.dir = WatchEventType::None;
          ++it;
        } else {
          it = this->pending_.erase(it);
        }
      }
    }

    /** Returns at once: the backend's baseline runs on the pool, and finishStart_ arms the rest once it is taken. */
    void start() {
      this->refreshPresence_();
      this->startState_.store(START_RUNNING, std::memory_order_relaxed);
      this->startTask_.w = this;
      this->startTask_.walk = true;
      this->addon_->pool.enqueue(this->startTask_);
    }

    /** On the loop thread: a backend saw a root's own watch end (removed, moved away, a folder above it renamed): the
     *  next check moves it whatever is at its path then (a recreation reusing the inode too), and the backend's
     *  rewatch reports what changed. */
    void rootLost(const std::string & path) {
      const auto it = this->presence_.find(path);
      if (it != this->presence_.end()) {
        it->second.lost = true;
      }
    }

    /** On any thread: a read found root `path` not resolving. Back unchanged by the next check it would move nothing
     *  there, though nothing watches it or holds its entries: that check moves it whatever is at its path then. */
    void rootAway(const std::string & path) {
      const std::scoped_lock lk(this->inboxMu_);
      this->rootsAway_.push_back(path);
    }

    /** Keepalive rides on `deliverAsync_`: it is the one handle every backend owns
     *  and it is active for the watcher's whole life, so `ref` behaves identically
     *  on FSEvents/Win32 (which hold no uv handle of their own) as on the others. */
    void setRef(bool keepAlive) noexcept {
      this->refRequested_ = keepAlive;
      this->updateRef_();
    }

    /** JS reports its hold: `paused` by pause(), `busy` while an async onChange settles. Nothing is
     *  delivered while busy, while paused only by a flush(). Lifting it delivers what came due while
     *  held inside this call, with every change still debouncing; with nothing due, those wait. */
    void setHold(bool paused, bool busy) {
      if (this->closing_) {
        return;  // the async handle may be closing: nothing is delivered after close() anyway
      }
      this->paused_ = paused;
      this->busy_ = busy;
      this->deliverDue_();
    }

    void detachRefs() noexcept {
      this->onChange_.Reset();
      this->onError_.Reset();
    }

    /** Resolve `deferred` once every change on disk before this call has been delivered
     *  (the debounce bypassed). Resolved at once when closing; resolved by close(). */
    void barrier(Napi::Promise::Deferred deferred, SnapshotAsk * ask = nullptr) {
      if (this->closing_) {
        deferred.Resolve(Napi::Env(this->env_).Undefined());
        return;
      }
      const uint64_t seq = this->barrierAsked_.load(std::memory_order_relaxed) + 1;
      this->barrierAsked_.store(seq, std::memory_order_release);
      this->barrierCalled_ = seq;
      if (ask != nullptr) {  // before the backend is asked: a loop-thread backend meets it inside the call
        ask->seq = seq;
        const std::scoped_lock lk(this->inboxMu_);
        this->snapshotAsks_.push_back(std::move(*ask));
      }
      this->barriers_.emplace_back(seq, deferred);
      this->updateRef_();  // a pending barrier keeps the process alive until it resolves
      if (this->starting_()) {
        return;  // asked of the backend once its baseline is taken (finishStart_)
      }
      this->askBackendBarrier_(seq);
    }

    void askBackendBarrier_(uint64_t seq) {
      this->backend_->drainForTargetChange();  // a root's queued watch end first, then the presence check
      this->checkPresence_(true);
      this->backend_->requestBarrier(seq);
    }

    /** The highest barrier asked; read by backends on any thread. */
    uint64_t barrierAsked() const noexcept { return this->barrierAsked_.load(std::memory_order_acquire); }

    /** The highest barrier a caller asked (barrierCalled_; loop thread). */
    uint64_t barrierCalled() const noexcept { return this->barrierCalled_; }

    /** The highest barrier asked and not yet met, or 0 (loop thread). */
    uint64_t barrierOutstanding() const noexcept {
      const uint64_t asked = this->barrierAsked_.load(std::memory_order_relaxed);
      return asked > this->barrierMet_ ? asked : 0;
    }

    /** `backend` met barrier `seq`, after ingesting or pushing every earlier event, on the thread owning
     *  its baseline. Any thread; it is delivered at the next loop turn, never inside a JS call. */
    void barrierMet(uint64_t seq, IWatchBackend * backend) {
      if (this->fallbackWanted_.load(std::memory_order_acquire)) {
        return;  // met by a backend missing what is past its limit: the poll's first scan meets it
      }
      this->takeSnapshots_(seq, backend);
      {
        const std::scoped_lock lk(this->inboxMu_);
        this->inboxBarrierMet_ = std::max(seq, this->inboxBarrierMet_);
      }
      uv_async_send(&this->deliverAsync_);
    }

    /** Stop delivering at once; `done` resolves once every handle is closed and the backend deleted (its OS
     *  resources freed: FSEvents' barrier folder removed), never at env teardown. */
    void close(Napi::Promise::Deferred done) {
      this->closeDone_.push_back(done);
      this->updateRef_();  // held alive until it resolves: a close during the walk or a scan waits on a callback
      if (this->closing_) {
        return;
      }
      this->closing_ = true;
      this->resolveBarriers_(UINT64_MAX);
      uv_timer_stop(&this->debounceTimer_);
      uv_timer_stop(&this->presenceTimer_);
      this->pending_.clear();
      this->detachRefs();
      this->tellKept_({});
      if (this->starting_()) {
        // The pool task still uses the backend: finishStart_ stops it. Its walk may end at the next folder (an atomic
        // flag), as nothing it gathers is delivered.
        this->backend_->cancelWalks();
        return;
      }
      this->stopBackend_();
      // The watcher stays in AddonData::heldWatchers until its uv handles finish
      // closing (self-erased in onHandleClosed), so env teardown always sees it.
    }

    void stopBackend_() {
      this->backend_->cancelWalks();
      const bool stopped = this->backend_->beginStop();
      if (stopped) {
        this->beginHandleClose_();
      } else {
        this->wantClose_ = true;  // backend stop drains async; onBackendStopped finishes it
      }
    }

    void forceCloseAtTeardown() {
      this->closing_ = true;
      this->teardownClosing_ = true;  // onHandleClosed notifies AddonData when this one is gone
      this->barriers_.clear();  // no JS may run at teardown: their promises (closeDone_'s too) go with the env
      this->tellKept_({});
      uv_timer_stop(&this->debounceTimer_);
      uv_timer_stop(&this->presenceTimer_);
      if (this->starting_()) {
        // The pool is down, so its start task has returned: its handles need started() before they can close.
        this->startState_.store(START_IDLE, std::memory_order_relaxed);
        this->backend_->started();
      }
      this->backend_->cancelWalks();
      this->backend_->beginStop();  // best-effort; pool already down so no scan runs
      this->beginHandleClose_();  // idempotent (guarded) if a deferred close already began it
    }

    // ---- Backend-facing API ----

    napi_env env() const noexcept { return this->env_; }
    uv_loop_t * loop() const noexcept { return this->loop_; }
    AddonData * addon() const noexcept { return this->addon_; }

    WatchConfigSnapshot snapshotConfig() {
      static const std::shared_ptr<const IgnoreSet> noIgnore = std::make_shared<const IgnoreSet>();
      const std::scoped_lock lk(this->cfgMu_);
      // Files only (members and no tree root): every root is a member's folder, watched shallowly, and the members
      // are already the ones the ignore set keeps (watch_drop_ignored_targets): no ignore applies.
      const bool filesOnly = this->members_ && this->treeRoots_->empty();
      return {
        .roots = this->roots_,
        .members = this->members_,
        .ignore = filesOnly ? noIgnore : this->ignore_,
        .followSymlinks = this->followSymlinks_,
        .directories = this->directories_,
        .treeRoots = this->treeRoots_,
      };
    }

    /** Ingest a backend's raw events on the loop thread (loop-thread backends call directly). */
    void ingest(const std::vector<RawEvent> & evs) {
      if (this->closing_) {
        return;
      }
      this->takeBatch_(evs);
      this->armDebounce_();
    }

    /** Merge events a loop-thread backend read outside its own callback (a barrier's or a rebuild's
     *  drain) in the order read, as `ingest` does, but arm their delivery at the next loop turn:
     *  no onChange runs inside the JS call that asked. */
    void ingestSoon(const std::vector<RawEvent> & evs) {
      if (this->closing_) {
        return;
      }
      if (this->takeBatch_(evs)) {
        uv_async_send(&this->deliverAsync_);  // drainInbox_ ingests nothing more, then arms the debounce
      }
    }

    /** The core's own events (git's, tracked_'s), merged as `ingestSoon` merges a backend's. */
    void mergeSoon_(const std::vector<RawEvent> & evs) {
      if (this->closing_ || evs.empty()) {
        return;
      }
      for (const auto & event : evs) {
        this->merge_(event);
      }
      uv_async_send(&this->deliverAsync_);
    }

    /** A backend's batch, merged in order. The rules moved since tracked_ was judged move it first: a backend moves
     *  them before judging a batch by them, so tracked_ takes a file over no later than the tree's delete, which
     *  handedOver_ takes; the targets follow once the batch has merged. Whether anything merged. */
    bool takeBatch_(const std::vector<RawEvent> & evs) {
      std::vector<RawEvent> tracked;
      const bool moved = this->gitTracked_ && this->ignore_->git->id() != this->trackedRulesId_ && !this->starting_() &&
        this->refreshTracked_(false, this->snapshotConfig().treeRoots, &tracked);
      size_t merged = 0;
      for (const RawEvent & event : evs) {
        if (!this->handing_.empty() && this->handedOver_(event, merged)) [[unlikely]] {
          continue;
        }
        this->merge_(event);
        ++merged;
      }
      if (moved) [[unlikely]] {
        this->setTargets_(this->snapshotConfig().treeRoots, false);  // inside a target change too: the targets it
      }  // read are stale, this swap is the later one
      this->mergeSoon_(tracked);  // after the swap: a target change drops what its targets do not cover
      return merged != 0 || !tracked.empty();
    }

    /** Whether the tree's `event` for a file tracked_ took over (handing_) is taken: its delete, the file on disk, is
     *  no news, or merged as its update where its work tree moved (RawEvent::topMoved, counted in `merged`); a moved
     *  top's update settles it. */
    bool handedOver_(const RawEvent & event, size_t & merged);

    /** Once the barrier asked for them is met: each unsure gain of handing_ no event of the tree's claimed (its delete,
     *  a moved top's update) was watched by neither (a forced add), so created. */
    void settleUnsure_();

    /** Enqueue raw events from an off-loop backend's thread; wakes the loop, which ingests
     *  them at its next turn, after what the inbox already holds. */
    void pushEventsFromBackendThread(std::vector<RawEvent> evs) {
      {
        const std::scoped_lock lk(this->inboxMu_);
        if (this->inbox_.empty()) {
          this->inbox_ = std::move(evs);
        } else {
          this->inbox_.insert(
            this->inbox_.end(), std::make_move_iterator(evs.begin()), std::make_move_iterator(evs.end())
          );
        }
      }
      uv_async_send(&this->deliverAsync_);
    }

    /** Report a backend failure to the JS `onError` listener. Thread-safe.
     *  `code` becomes the `WatchError.code` on the JS side (default "EBACKEND"). */
    void reportError(std::string msg, std::string code = "EBACKEND") {
      {
        const std::scoped_lock lk(this->inboxMu_);
        this->errorInbox_.emplace_back(std::move(msg), std::move(code));
      }
      uv_async_send(&this->deliverAsync_);
    }

    /** Called by an async backend once its stop has fully drained (loop thread). */
    void onBackendStopped() {
      if (this->wantClose_) {
        this->wantClose_ = false;
        this->beginHandleClose_();
      }
    }

   private:
    friend struct AddonData;

    static void deliver_async_cb_(uv_async_t * handle) { static_cast<Watcher *>(handle->data)->drainInbox_(); }

    /** Replace the backend by a PollBackend seeded with its baseline (defined in Watcher_impl.h). */
    void swapToPoll_();

    /** On the thread meeting barrier `seq` (`backend`'s, owning its baseline): the baseline serialized
     *  for each snapshot asked at or before it (defined in Watcher_impl.h). */
    void takeSnapshots_(uint64_t seq, IWatchBackend * backend);

    /** Loop thread: each ask's promise resolved with its snapshot (a Buffer) or its paths (getWatched), or rejected
     *  once closing (defined in Watcher_impl.h). */
    void settleSnapshots_(Napi::Env env, std::vector<SnapshotAsk> & due) const;

    /** On the start task, before the backend's baseline: the snapshot read and parsed into restore_, or reported
     *  through onError (defined in Watcher_impl.h). */
    void loadSnapshot_();

    /** `baseline` diffed against restore_ under the paths both watch, pushed to the core; restore_ freed. */
    void reportRestore_(
      const std::unordered_map<std::string, FileMeta> & baseline,
      const std::shared_ptr<const std::vector<std::string>> & treeRoots,
      const std::shared_ptr<const std::unordered_set<std::string>> & members
    );

    /** At the async turn: swap a failed backend, deliver errors and ingest the inbox, deliver what
     *  is due (deliverDue_), then resolve the barriers whose batch went. */
    void drainInbox_() {
      if (this->startState_.load(std::memory_order_relaxed) != START_IDLE) {
        bool done;
        {
          const std::scoped_lock lk(this->inboxMu_);  // the task has sent and left the watcher once DONE shows
          done = this->startState_.load(std::memory_order_relaxed) == START_DONE;
        }
        if (done) {
          this->finishStart_();
        }
      }
      // While the walk runs the backend is its: a swap asked meanwhile waits for finishStart_.
      if (this->fallbackWanted_.load(std::memory_order_acquire) && !this->closing_ && !this->starting_()) {
        this->swapToPoll_();
      }
      if (this->unsureAsk_ && !this->closing_) [[unlikely]] {
        this->unsureAsk_ = false;  // asked here, outside any refresh or batch (refreshTracked_)
        this->backend_->requestBarrier(this->unsureSeq_);
      }
      std::vector<RawEvent> evs;
      std::vector<std::pair<std::string, std::string>> errs;
      uint64_t met;
      {
        const std::scoped_lock lk(this->inboxMu_);
        evs.swap(this->inbox_);
        errs.swap(this->errorInbox_);
        met = this->inboxBarrierMet_;
      }
      for (const auto & error : errs) {
        this->deliverError_(error.first, error.second);
      }
      if (!this->closing_) {
        this->takeBatch_(evs);
        this->armDebounce_();
      }
      if (this->closing_) {
        return;  // closing resolved every barrier already
      }
      this->barrierMet_ = std::max(met, this->barrierMet_);
      this->settleUnsure_();
      this->deliverDue_();  // a JS onChange may close() us here
      if (!this->closing_ && this->barrierDelivered_ > this->barrierResolved_) {
        this->barrierResolved_ = this->barrierDelivered_;
        this->resolveBarriers_(this->barrierResolved_);
      }
    }

    /** The backend's start task returned (loop thread): arm what it deferred, or finish a close asked meanwhile. */
    void finishStart_() {
      this->startState_.store(START_IDLE, std::memory_order_relaxed);
      this->backend_->started();
      if (this->closing_) {
        this->stopBackend_();  // close() deferred it here
        return;
      }
      this->startPresenceTimer_();
      if (this->targetsChangedWhileStarting_) {
        this->targetsChangedWhileStarting_ = false;
        this->backend_->drainForTargetChange();  // what the walk's watches queued, judged by the walk's targets
        std::vector<RawEvent> gitEvents;
        if (this->gitState_ || this->gitTracked_) {
          const auto tree = this->snapshotConfig().treeRoots;
          this->retargetGit_(tree, this->gitRootsFor_(tree), gitEvents);
        }
        if (this->gitTracked_) {
          auto members = this->listedMembers_(true);
          const std::scoped_lock lk(this->cfgMu_);
          this->roots_ = watch_subscribed_roots(this->treeRoots_, members.get());
          this->members_ = std::move(members);
        }
        this->retargetBackend_(true, false, this->startTree_);
        this->mergeSoon_(gitEvents);  // before the prune: what the new targets do not cover goes
        const WatchConfigSnapshot cfg = this->snapshotConfig();
        this->pruneUndelivered_(cfg.treeRoots, cfg.members);
      }
      if (const uint64_t seq = this->barrierOutstanding()) {
        this->askBackendBarrier_(seq);
      }
    }

    void startPresenceTimer_() {
      uv_timer_start(&this->presenceTimer_, presence_timer_cb_, WATCH_PRESENCE_INTERVAL_MS, WATCH_PRESENCE_INTERVAL_MS);
    }

    bool starting_() const noexcept { return this->startState_.load(std::memory_order_acquire) != START_IDLE; }

    void resolveBarriers_(uint64_t upTo) {
      if (this->barriers_.empty()) {
        return;
      }
      std::vector<SnapshotAsk> due;
      {
        const std::scoped_lock lk(this->inboxMu_);
        size_t keep = 0;
        for (auto & ask : this->snapshotAsks_) {
          if (ask.seq <= upTo) {
            due.push_back(std::move(ask));
          } else {
            this->snapshotAsks_[keep++] = std::move(ask);
          }
        }
        this->snapshotAsks_.erase(
          this->snapshotAsks_.begin() + static_cast<ptrdiff_t>(keep), this->snapshotAsks_.end()
        );
      }
      const Napi::Env env(this->env_);
      const Napi::HandleScope scope(env);
      napi_callback_scope cbScope;
      if (!open_callback_scope_(env, this->addon_, cbScope)) [[unlikely]] {
        this->barriers_.clear();
        this->updateRef_();
        return;
      }
      this->settleSnapshots_(env, due);
      size_t kept = 0;
      for (auto & barrier : this->barriers_) {
        if (barrier.first <= upTo) {
          barrier.second.Resolve(env.Undefined());
        } else {
          this->barriers_[kept++] = std::move(barrier);
        }
      }
      this->barriers_.erase(this->barriers_.begin() + static_cast<ptrdiff_t>(kept), this->barriers_.end());
      this->updateRef_();
      napi_close_callback_scope(env, cbScope);
    }

    /** A uv callback has no microtask checkpoint: promises resolved in this scope run their reactions when it closes.
     *  A terminating env (a worker exiting) refuses it: its promises go with it. */
    static bool open_callback_scope_(napi_env env, AddonData * addon, napi_callback_scope & cbScope) noexcept {
      napi_value resource;
      return napi_get_reference_value(env, addon->async_resource_ref_, &resource) == napi_ok &&
        napi_open_callback_scope(env, resource, addon->async_context_, &cbScope) == napi_ok;
    }

    void updateRef_() noexcept {
      auto * handle = reinterpret_cast<uv_handle_t *>(&this->deliverAsync_);
      if (this->refRequested_ || !this->barriers_.empty() || !this->closeDone_.empty()) {
        uv_ref(handle);
      } else {
        uv_unref(handle);
      }
    }

    static void presence_timer_cb_(uv_timer_t * handle) {
      auto * self = static_cast<Watcher *>(handle->data);
      self->backend_->drainForTargetChange();
      self->checkPresence_(false);
    }

    /** Start, a target change: record each added root silently, check each kept one as checkPresence_ does;
     *  returns the kept roots that moved, for the backend call that follows. */
    std::vector<std::string> refreshPresence_();

    /** Stat every root; let the backend rewatch every root that moved (onPresenceChanged), which reports what
     *  changed, the root's own path included. Defined in Watcher_impl.h. */
    void checkPresence_(bool barrier);

    using KeptBytes = std::vector<std::shared_ptr<std::atomic<int64_t>>>;

    /** Tells JS what `now` (GitWatchTrees::keptBytes; empty: nothing any more) keeps, in place of kept_. */
    void tellKept_(KeptBytes now) {
      const size_t size = std::max(now.size(), this->kept_.size());
      now.resize(size);
      this->kept_.resize(size);
      git_report_shared_(this->env_, this->kept_, now, 0);
    }

    /** Each root rootAway() named is moved by this check, but one recorded absent: its return moves it, and a root
     *  still missing would else be rebuilt at every check. */
    void takeRootsAway_();

    static void debounce_timer_cb_(uv_timer_t * handle) {
      auto * self = static_cast<Watcher *>(handle->data);
      self->debounceActive_ = false;
      self->debounceExpired_ = true;
      self->deliverDue_();
    }

    /** One of this watcher's uv handles finished closing. When the last closes,
     *  unregister + delete, and (at teardown) tell AddonData. Backends call this
     *  from their own close callbacks; the two core handles use core_handle_closed_.
     *  Public because backend close callbacks (in other classes) invoke it. */
   public:
    void onHandleClosed(IWatchBackend * from = nullptr) noexcept {
      if ((from != nullptr) && from != this->backend_.get()) {
        for (auto it = this->retired_.begin(); it != this->retired_.end(); ++it) {
          if (it->first.get() == from) {
            if (--it->second == 0) {
              this->retired_.erase(it);  // its destructor closes what beginStop left open (kqueue, inotify: only the
                                         // queue's fd_, by ~LoopFdBackend)
            }
            break;
          }
        }
      } else {
        ++this->closedHandles_;
      }
      if (this->handlesClosing_ && this->closedHandles_ == this->totalHandles_ && this->retired_.empty()) {
        AddonData * addon = this->addon_;
        napi_env env = this->env_;
        const bool teardown = this->teardownClosing_;
        const int32_t key = this->handleKey_;
        const std::vector<Napi::Promise::Deferred> done = std::move(this->closeDone_);
        delete this;  // the backend's destructor frees what its stop left (FSEvents: the barrier folder)
        addon->heldWatchers.erase(key);
        if (teardown) {
          addon->onTeardownWatcherClosed_();
        } else if (!done.empty()) {
          const Napi::HandleScope scope(env);
          napi_callback_scope cbScope;
          if (open_callback_scope_(env, addon, cbScope)) [[likely]] {
            for (const auto & deferred : done) {
              deferred.Resolve(Napi::Env(env).Undefined());
            }
            napi_close_callback_scope(env, cbScope);
          }
        }
      }
    }

   private:
    static void core_handle_closed_(uv_handle_t * handle) {
      static_cast<Watcher *>(handle->data)->onHandleClosed();  // core handles: data == Watcher*
    }

    void beginHandleClose_() {
      if (this->handlesClosing_) {
        return;  // idempotent: a deferred close (onBackendStopped) and teardown
                 // force-close can both reach here — uv_close-ing twice would abort
      }
      this->handlesClosing_ = true;
      this->wantClose_ = false;
      this->totalHandles_ = 3 + this->backend_->handleCount();
      uv_close(reinterpret_cast<uv_handle_t *>(&this->debounceTimer_), core_handle_closed_);
      uv_close(reinterpret_cast<uv_handle_t *>(&this->deliverAsync_), core_handle_closed_);
      uv_close(reinterpret_cast<uv_handle_t *>(&this->presenceTimer_), core_handle_closed_);
      this->backend_->closeHandles();  // each backend uses a close cb that recovers its Watcher
    }

    // ---- Coalescing + delivery (loop thread) ----

    void merge_(const RawEvent & event) {
      const bool isDir = event.isDir;
      auto it = this->pending_.find(event.path);
      if (it == this->pending_.end()) {
        if (this->pending_.empty()) {
          this->debounceExpired_ = false;  // a new burst: what came due before it is gone (delivered or undone)
        }
        it = this->pending_.emplace(event.path, PendingEvent{}).first;
      }
      if (event.type == WatchEventType::Git) [[unlikely]] {
        it->second.git = true;
        return;
      }
      WatchEventType & slot = isDir ? it->second.dir : it->second.file;
      switch (event.type) {
        case WatchEventType::Create:
          if (slot != WatchEventType::Delete) [[likely]] {
            slot = WatchEventType::Create;
          } else {
            slot =
              isDir ? WatchEventType::None : WatchEventType::Update;  // a folder recreated: directories never update
          }
          break;
        case WatchEventType::Delete:
          slot = slot == WatchEventType::Create ? WatchEventType::None : WatchEventType::Delete;
          break;
        case WatchEventType::Update:
          if (slot == WatchEventType::None) [[likely]] {
            slot = WatchEventType::Update;  // update never overrides a pending create/delete
          }
          break;
        default: break;
      }
      if (!isDir && event.type != WatchEventType::Delete) {
        it->second.size = event.size;  // the latest stat: a create or update merged into this one reports it
        it->second.mtime_ns = event.mtime_ns;
      }
      if (it->second.file == WatchEventType::None && it->second.dir == WatchEventType::None && !it->second.git)
        [[unlikely]] {
        this->pending_.erase(it);
      }
    }

    void armDebounce_() {
      if (this->pending_.empty()) {
        return;
      }
      const uint64_t now = uv_now(this->loop_);
      if (!this->debounceActive_) {
        this->debounceActive_ = true;
        this->burstStart_ = now;
        if (this->leading_) {
          this->debounceExpired_ = true;  // the burst's first change goes at once
          this->deliverDue_();  // delivers synchronously; a JS onChange may close() us here
          if (this->closing_) {
            return;  // the timer is already uv_close'd — never uv_timer_start it
          }
          this->debounceActive_ = true;  // the delivery ended no burst: the rest of it waits out the debounce
        }
      }
      const uint64_t elapsed = now - this->burstStart_;
      uint64_t delay = this->debounceMs_;
      const uint64_t cap = elapsed >= this->maxDebounceMs_ ? 0 : this->maxDebounceMs_ - elapsed;
      delay = std::min(delay, cap);
      uv_timer_start(&this->debounceTimer_, debounce_timer_cb_, delay, 0);
    }

    /** The one place delivery is decided: all of pending_ as one batch once a met barrier wants it
     *  (through a pause) or the debounce expired (not while paused), never while a listener is busy.
     *  A barrier counts as delivered with its batch (empty or not); drainInbox_ resolves it. */
    void deliverDue_() {
      if (this->closing_) {
        return;
      }
      uint64_t met = 0;  // the last met barrier of a caller: the core's own, asked between two, keep the debounce
      for (const auto & [seq, deferred] : this->barriers_) {
        if (seq > this->barrierMet_) {
          break;
        }
        met = seq;
      }
      const bool barrierDue = met > this->barrierDelivered_;
      if (this->busy_ || (!barrierDue && (!this->debounceExpired_ || this->paused_))) {
        return;  // held: the settle (setHold), the barrier or the timer comes back
      }
      if (!barrierDue && this->waitForGit_ && !this->pending_.empty() && this->gitLocked_()) [[unlikely]] {
        uv_timer_start(&this->debounceTimer_, debounce_timer_cb_, WATCH_GIT_LOCK_CHECK_MS, 0);
        return;  // git is writing the work tree: what it does under the lock goes as one batch
      }
      uv_timer_stop(&this->debounceTimer_);
      this->debounceActive_ = false;
      this->debounceExpired_ = false;
      if (barrierDue) {
        this->barrierDelivered_ = met;  // before the batch: a flush() its listener asks is a later barrier
        uv_async_send(&this->deliverAsync_);  // resolved by drainInbox_, never inside a JS call
      }
      std::vector<RawEvent> out;
      out.reserve(this->pending_.size());
      for (const auto & kv : this->pending_) {
        const PendingEvent pending = kv.second;
        const bool dirFirst = pending.dir == WatchEventType::Delete;  // a kind change: the old kind's delete first
        if (dirFirst) [[unlikely]] {
          out.push_back(RawEvent{.path = kv.first, .type = pending.dir, .isDir = true});
        }
        if (pending.file != WatchEventType::None) [[likely]] {
          out.push_back(
            RawEvent{
              .path = kv.first,
              .type = pending.file,
              .isDir = false,
              .size = pending.size,
              .mtime_ns = pending.mtime_ns,
            }
          );
        }
        if (pending.dir != WatchEventType::None && !dirFirst) [[unlikely]] {
          out.push_back(RawEvent{.path = kv.first, .type = pending.dir, .isDir = true});
        }
        if (pending.git) [[unlikely]] {
          out.push_back(RawEvent{.path = kv.first, .type = WatchEventType::Git, .isDir = true});
        }
      }
      this->pending_.clear();
      if (this->onChange_.IsEmpty() || out.empty()) {
        return;
      }
      this->deliver_(out);
    }

    /** The work trees git finds holding `roots`, found again as read: the git trees' (their root checks find
     *  them again too), else this watcher's own. */
    std::vector<std::string> workTreeTops_(const std::vector<std::string> & roots) {
      if (this->treesOwner_) {
        return this->treesOwner_->workTreeTops(roots);
      }
      const std::scoped_lock lk(this->rootTreesMu_);
      for (const auto & [root, top] : this->rootTrees_.moved(this->rootTrees_.hold(roots))) {
        this->rootTrees_.forget(root, top);
      }
      return this->rootTrees_.tops(roots);
    }

    /** The work trees holding `roots`, a kept one's state kept; with `read`, each one's git state read again or taken.
     *  With `moved`, each top whose state moved, appeared or vanished goes there; without, the states are a baseline.
     *  Whether a work tree appeared, vanished or (read) its index's entries moved. */
    bool resolveGitTrees_(
      std::shared_ptr<const std::vector<std::string>> roots, bool read, std::vector<RawEvent> * moved
    ) {
      std::vector<std::string> tops = this->workTreeTops_(*roots);
      std::vector<GitWorkTreeState> next;
      next.reserve(tops.size());
      bool changed = false;
      for (std::string & top : tops) {
        const auto kept = std::ranges::find(this->gitTrees_, top, &GitWorkTreeState::top);
        const bool known = kept != this->gitTrees_.end();
        GitWorkTreeState & state = known ? next.emplace_back(std::move(*kept)) : next.emplace_back(std::move(top));
        if (known && read && state.broke) [[unlikely]] {
          state.find();  // on the loop thread, past the start: nothing else reads it
        }
        const uint8_t parts = read ? this->refreshGit_(state) : 0;
        if (read && (parts != 0 || !known) && moved != nullptr) [[unlikely]] {
          moved->push_back(RawEvent{.path = state.top, .type = WatchEventType::Git, .isDir = true});
        }
        changed = changed || !known || (parts & GIT_MOVED_INDEX) != 0;
        if (known) {
          kept->top.clear();  // taken: what is left named vanished
        }
      }
      for (const GitWorkTreeState & gone : this->gitTrees_) {
        if (!gone.top.empty()) [[unlikely]] {
          changed = true;
          if (this->ignore_ && this->ignore_->git && !git_exists_(watch_child_path(gone.top, ".git"))) {
            // The rules learn the work tree ended before tracked_ judges its files by them: a backend's sighting of
            // the `.git` delete can come later (FSEvents' queue). A tree the roots moved off keeps its `.git`.
            this->ignore_->git->topSeen(gone.top, false);
          }
          if (moved != nullptr) {
            moved->push_back(RawEvent{.path = gone.top, .type = WatchEventType::Git, .isDir = true});
          }
        }
      }
      this->gitTrees_ = std::move(next);
      this->gitRoots_ = std::move(roots);
      return changed;
    }

    /** At each presence check (every half second, and inside each barrier's ask: a flush delivers what moved before
     *  it): the work trees holding the roots, a move of one's git state queued as a git event naming its top
     * (gitState). Whether a work tree appeared, vanished or its index's entries moved. */
    bool checkGitState_() {
      if (!this->gitState_ && !this->gitTracked_) [[likely]] {
        return false;
      }
      std::vector<RawEvent> moved;
      const bool changed = this->resolveGitTrees_(this->gitRoots_, true, this->gitState_ ? &moved : nullptr);
      this->mergeSoon_(moved);
      return changed;
    }

    /** What the options read of a work tree's state again: all of it under gitState, else its index alone. */
    uint8_t refreshGit_(GitWorkTreeState & state) const {
      return this->gitState_ ? state.refresh() : state.refreshIndex();
    }

    /** After checkGitState_ (`treesMoved` its answer): tracked_ follows the indexes and the rules, a file it gains
     *  reported created and one it loses deleted. */
    void checkTracked_(bool treesMoved) {
      if (!this->gitTracked_) [[likely]] {
        return;
      }
      const WatchConfigSnapshot cfg = this->snapshotConfig();
      std::vector<RawEvent> events;
      if (this->refreshTracked_(treesMoved, cfg.treeRoots, &events)) [[unlikely]] {
        this->setTargets_(cfg.treeRoots, false);
        this->mergeSoon_(events);  // after the swap: a target change drops what its targets do not cover
      }
    }

    /** tracked_ read again when an index (`treesMoved`), the rules or the roots moved; whether it changed. `events`: a
     * gain created unless the tree watched it until now (its delete, by a barrier: settleUnsure_), a loss deleted when
     * gone or ignored. */
    bool refreshTracked_(
      bool treesMoved, const std::shared_ptr<const std::vector<std::string>> & treeRoots, std::vector<RawEvent> * events
    );

    /** The files the indexes of gitTrees_ track under the tree roots, as each root spells them where a link leads it
     *  there, that git's own ignore files ignore and the caller's rules keep, sorted. An index that cannot be read (a
     * version or format this reader does not know: git replaces it whole, by rename) tracks nothing. */
    std::vector<std::string> trackedIgnored_(const std::vector<std::string> & treeRoots) const {
      std::vector<std::string> out;
      IgnoreBases bases;
      IgnoreBases folderBases;
      std::vector<GitFrame> frames;  // the frames judging the entries of `folder`, a kept folder's
      std::vector<GitFrame> scratch;
      std::string path;
      // The entries of `tree`'s index below its folder `inside` (ending in '/'; empty: the top), as names after `below`
      const auto trackedIn = [&](const GitWorkTreeState & tree, const std::string & below, const std::string & inside) {
        path = below;
        const size_t topLen = path.size();
        const size_t treeStart = out.size();
        std::string folder;  // the folder of the entries judged last, with its '/': judged once, as a walk does
        bool folderIgnored = false;
        bool fold = false;  // the work tree's core.ignoreCase, which the caller's rules follow too
        const auto judge = [&](const std::string & name, uint8_t type) {
          if (type == 0xE || type == 0x4) [[unlikely]] {
            return;  // a submodule's commit (160000) or a sparse index's folder (040000): no file here
          }
          if (!name.starts_with(inside)) {
            return;
          }
          path.resize(topLen);
          path.append(name, inside.size());
          if (std::ranges::none_of(treeRoots, [&path](const std::string & root) {
                return watch_root_covers(root, path);
              })) {
            return;
          }
          watch_ignore_bases(treeRoots, path.c_str(), path.size(), bases);
          if (bases.isRoot) [[unlikely]] {
            return;  // a root is never ignored
          }
          const size_t slash = path.rfind('/');
          bool ignored;
          if (slash + 1 != folder.size() || path.compare(0, folder.size(), folder) != 0) {
            folder.assign(path, 0, slash + 1);
            ignored = watch_path_ignored(
              *this->ignore_, path.c_str(), path.size(), bases.at.data(), bases.at.size(), false, false, frames
            );
            folderIgnored = false;
            fold = !frames.empty() && frames.back().fold;  // its work tree's top frame at least, which judged it
            if (ignored) {  // the file, or a folder above it, which hides every entry under it
              const std::string above(path, 0, slash);  // judged as its own string: the git cache reads to its end
              watch_ignore_bases(treeRoots, above.c_str(), above.size(), folderBases);
              folderIgnored = watch_path_ignored(
                *this->ignore_,
                above.c_str(),
                above.size(),
                folderBases.at.data(),
                folderBases.at.size(),
                folderBases.isRoot,
                true,
                scratch
              );
            }
          } else {
            ignored = folderIgnored ||
              this->ignore_->entryIgnored(
                path.c_str(), path.size(), bases.at.data(), bases.at.size(), frames.data(), frames.size(), false
              );
          }
          if (!ignored) [[likely]] {
            return;
          }
          const GitFrame folding{
            .rules = nullptr,
            .base = static_cast<uint32_t>(topLen),
            .top = static_cast<uint32_t>(topLen - 1),
            .fold = fold,
          };
          if (
            this->trackedRules_->pathIgnored(
              path.c_str(), path.size(), bases.at.data(), bases.at.size(), &folding, 1, false, false
            )
          ) {
            return;  // the caller's own rules leave it out
          }
          out.push_back(path);
        };
        const bool read = git_index_each_(
          tree.gitDir + "/index",
          tree.gitDir,
          tree.oidSize,
          [&](const std::string & name, const GitIndexEntry & entry) {
            judge(name, static_cast<uint8_t>(entry.mode() >> 12));
          }
        );
        if (!read) [[unlikely]] {
          out.resize(treeStart);
        }
      };
      for (const GitWorkTreeState & tree : this->gitTrees_) {
        if (!tree.indexStamp.present) {
          continue;  // no index yet (a fresh `git init`)
        }
        const std::string below = watch_below_prefix(tree.top);
        if (std::ranges::any_of(treeRoots, [&tree](const std::string & root) {
              return watch_root_covers(tree.top, root);
            })) {
          trackedIn(tree, below, "");
        }
        for (const auto & [root, at] : this->treesOwner_->linkedInto(tree.top, treeRoots)) {
          trackedIn(tree, root + '/', at.substr(below.size()) + '/');
        }
      }
      std::ranges::sort(out);
      out.erase(std::ranges::unique(out).begin(), out.end());  // a conflict's stages name one path
      return out;
    }

    /** The caller's listed files, with tracked_ when `withTracked`. */
    std::shared_ptr<const std::unordered_set<std::string>> listedMembers_(bool withTracked) const {
      if (!withTracked || this->tracked_.empty()) [[likely]] {
        return this->callerMembers_;
      }
      auto members = this->callerMembers_ ? std::make_shared<std::unordered_set<std::string>>(*this->callerMembers_)
                                          : std::make_shared<std::unordered_set<std::string>>();
      members->insert(this->tracked_.begin(), this->tracked_.end());
      return members;
    }

    /** The roots whose work trees git is read in for `tree`: tracked_ lies under it, so the caller's files alone. */
    std::shared_ptr<const std::vector<std::string>> gitRootsFor_(
      const std::shared_ptr<const std::vector<std::string>> & tree
    ) const {
      return watch_subscribed_roots(tree, this->callerMembers_.get());
    }

    /** The git half of a target change to `tree` (`gitRoots` its roots): a move under the old targets reported
     *  (to `events`, tracked_'s), then the new targets' work trees and tracked files taken as their baseline. */
    void retargetGit_(
      const std::shared_ptr<const std::vector<std::string>> & tree,
      std::shared_ptr<const std::vector<std::string>> gitRoots,
      std::vector<RawEvent> & events
    ) {
      const bool moved = this->checkGitState_();
      if (this->gitTracked_) {
        this->refreshTracked_(moved, this->trackedRoots_, &events);
      }
      const bool treesChanged = this->resolveGitTrees_(std::move(gitRoots), true, nullptr);
      if (this->gitTracked_) {
        this->refreshTracked_(treesChanged, tree, nullptr);
      }
    }

    bool gitLocked_() const {
      return std::ranges::any_of(this->gitTrees_, [](const GitWorkTreeState & tree) {
        return git_exists_(tree.indexLock);
      });
    }

    void deliver_(const std::vector<RawEvent> & evs) {
      const Napi::Env env(this->env_);
      const Napi::HandleScope scope(env);
      const auto batch = watch_build_batch(env, evs, this->alwaysStat_);
      if (batch.IsEmpty()) [[unlikely]] {
        return;
      }

      this->onChange_.MakeCallback(env.Global(), {batch}, this->addon_->async_context_);

      if (env.IsExceptionPending()) [[unlikely]] {
        const Napi::Error pendingError = env.GetAndClearPendingException();
        napi_fatal_exception(env, pendingError.Value());
      }
    }

    void deliverError_(const std::string & msg, const std::string & code) {
      if (this->onError_.IsEmpty()) {
        return;
      }
      const Napi::Env env(this->env_);
      const Napi::HandleScope scope(env);
      const auto errObj = Napi::Error::New(env, msg);
      errObj.Set("code", Napi::String::New(env, code));  // surfaced as WatchError.code in JS
      const auto err = errObj.Value();
      this->onError_.MakeCallback(env.Global(), {err}, this->addon_->async_context_);
      if (env.IsExceptionPending()) [[unlikely]] {
        const Napi::Error pendingError = env.GetAndClearPendingException();
        napi_fatal_exception(env, pendingError.Value());
      }
    }

    // ---- Members ----

    napi_env env_;
    AddonData * addon_;
    uv_loop_t * loop_ = nullptr;

    uv_timer_t debounceTimer_;
    uv_timer_t presenceTimer_;  // checkPresence_ every WATCH_PRESENCE_INTERVAL_MS
    std::unordered_map<std::string, WatchRootPresence> presence_;  // each root: what is at its path (loop thread)
    uv_async_t deliverAsync_;
    std::unique_ptr<IWatchBackend> backend_;
    std::string backendName_;
    std::atomic<bool> fallbackWanted_{false};  // requestFallback(): swap to polling at the next loop turn
    std::vector<std::pair<std::unique_ptr<IWatchBackend>, int>> retired_;  // swapped out, with its handles still open

    Napi::FunctionReference onChange_;
    Napi::FunctionReference onError_;

    // Config (guarded by cfgMu_).
    std::mutex cfgMu_;
    std::shared_ptr<const std::vector<std::string>> treeRoots_;  // sorted; set by configure, never null after
    std::shared_ptr<const std::vector<std::string>> roots_;  // watch_subscribed_roots of treeRoots_ and members_
    std::shared_ptr<const std::unordered_set<std::string>> members_;
    std::shared_ptr<const IgnoreSet> ignore_;
    bool followSymlinks_ = false;
    bool directories_ = false;

    // Timing (loop-thread-only after construction). pollIntervalMs is read by the poll backend.
    uint32_t pollIntervalMs_ = WATCH_DEFAULT_POLL_INTERVAL_MS;
    uint32_t debounceMs_ = WATCH_DEFAULT_DEBOUNCE_MS;
    uint32_t maxDebounceMs_ = WATCH_DEFAULT_MAX_DEBOUNCE_MS;
    bool leading_ = false;
    bool alwaysStat_ = false;  // batches carry each file create's and update's size and mtime
    std::optional<double> sinceMs_;  // WatchOptions.since: set before start, read by the backends' start
    std::string snapshotKey_;  // setSnapshotKey: written in each snapshot, matched by a restored one
    bool snapshotGiven_ = false;  // WatchOptions.snapshot set: restored, or ESNAPSHOT reported
    std::string snapshotPath_;  // WatchOptions.snapshot as a path, read by the start task
    std::string snapshotBytes_;  // WatchOptions.snapshot as bytes; freed once parsed
    std::unique_ptr<WatchBaseline> restore_;  // the snapshot parsed: diffed at reportStart, then freed

    std::vector<SnapshotAsk> snapshotAsks_;  // guarded by inboxMu_

   public:
    uint32_t pollIntervalMs() const noexcept { return this->pollIntervalMs_; }

   private:
    // Cross-thread inbox for off-loop backends (events + errors, guarded by inboxMu_).
    std::mutex inboxMu_;
    std::vector<RawEvent> inbox_;
    std::vector<std::string> rootsAway_;  // rootAway()'s, until the next check (inboxMu_)
    std::vector<std::pair<std::string, std::string>> errorInbox_;  // (message, code)
    uint64_t inboxBarrierMet_ = 0;  // highest barrier a backend met

    // Barriers: asked is written on the loop thread and read by backends anywhere.
    std::atomic<uint64_t> barrierAsked_{0};
    uint64_t barrierMet_ = 0;  // loop thread
    uint64_t barrierDelivered_ = 0;  // highest met barrier whose batch went (deliverDue_)
    uint64_t barrierResolved_ = 0;  // loop thread: the highest met barrier delivered and resolved
    uint64_t barrierCalled_ = 0;  // loop thread: the highest barrier a caller asked (flush, a snapshot), not the core
    bool paused_ = false;  // JS pause(): only a flush() delivers
    bool busy_ = false;  // an async onChange is settling: nothing is delivered
    bool debounceExpired_ = false;  // the pending burst's debounce ran out (deliverDue_ holds it while paused)
    bool waitForGit_ = false;  // hold a due burst while a gitTrees_ index.lock exists
    bool gitState_ = false;  // report a move of gitTrees_' git state
    std::shared_ptr<GitWatchTrees> treesOwner_;  // git's rules, holding the work trees; null: rootTrees_
    KeptBytes kept_;  // loop thread: what JS was last told treesOwner_ keeps
    GitRootTrees rootTrees_;  // without git's rules: the work trees, the config's env (WatchNativeConfig.git)
    std::mutex rootTreesMu_;
    bool gitTracked_ = false;  // watch tracked_ as listed files
    /** The files the indexes of gitTrees_ track that git's own ignore files ignore (trackedIgnored_), sorted: the start
     *  task's, then the loop thread's; in members_ once started. */
    std::vector<std::string> tracked_;
    uint64_t trackedRulesId_ = 0;  // the GitWatchTrees::id() tracked_ was judged by
    /** A gain the tree or the caller held until then, its delete judged by handedOver_; a listed file's never comes,
     *  so it stays until git stops tracking it. `unsure`: seen (not a baseline) under the old targets, unlisted: a
     *  create unless the tree's delete or moved-top update comes by unsureSeq_ (settleUnsure_). */
    struct Handing {
      std::string path;
      bool unsure;
    };
    std::vector<Handing> handing_;  // by path
    uint64_t unsureSeq_ = 0;  // the barrier asked last for the unsure gains, 0 once settled
    bool unsureAsk_ = false;  // unsureSeq_ not yet asked of the backend (drainInbox_)
    std::shared_ptr<const std::vector<std::string>> trackedRoots_;  // the tree roots tracked_ was judged under
    std::shared_ptr<const IgnoreSet> trackedRules_;  // the caller's rules alone, which a tracked file still obeys
    std::shared_ptr<const std::unordered_set<std::string>> callerMembers_;  // the files the caller listed
    /** The work trees holding gitRoots_, with waitForGit, gitState or gitTracked: resolved at configure (waitForGit)
     *  or in the start task, at each target change, and under gitState or gitTracked at each presence check, when the
     *  start task takes their state (the loop thread reads only indexLock); a target change then waits for
     * finishStart_.
     */
    std::vector<GitWorkTreeState> gitTrees_;
    std::shared_ptr<const std::vector<std::string>> gitRoots_;  // the roots gitTrees_ was resolved for, as gitTrees_
    std::vector<std::pair<uint64_t, Napi::Promise::Deferred>> barriers_;  // loop thread, by seq
    bool refRequested_ = false;  // the caller's ref(); a pending barrier refs as well

    // Coalescing + debounce (loop-thread-only).
    /** A path's coalesced change per kind: one changing kind holds a delete of one and a create of the other. */
    struct PendingEvent {
      WatchEventType file = WatchEventType::None;
      WatchEventType dir = WatchEventType::None;
      bool git = false;  // the path is a work tree's top whose git state moved
      uint64_t size = 0;  // the file's, as RawEvent's
      uint64_t mtime_ns = 0;
    };
    std::unordered_map<std::string, PendingEvent> pending_;
    bool debounceActive_ = false;
    uint64_t burstStart_ = 0;

    // The backend's start on the pool: RUNNING and IDLE written on the loop thread, DONE by the task under inboxMu_.
    static constexpr uint8_t START_IDLE = 0;
    static constexpr uint8_t START_RUNNING = 1;
    static constexpr uint8_t START_DONE = 2;
    std::atomic<uint8_t> startState_{START_IDLE};
    bool targetsChangedWhileStarting_ = false;  // loop thread: the backend retargets in finishStart_
    std::shared_ptr<const std::vector<std::string>> startTree_;  // the tree roots the start's baseline read

    struct StartTask : AddonTask {
      Watcher * w = nullptr;
      void run() noexcept override {
        Watcher * watcher = this->w;
        // Until reportStart, which the backend calls once its baseline is read: no root was watched before.
        watcher->baselining_(std::make_shared<const std::vector<std::string>>());
        if (watcher->snapshotGiven_) [[unlikely]] {
          watcher->loadSnapshot_();
        }
        if (watcher->gitState_ || watcher->gitTracked_) [[unlikely]] {
          std::shared_ptr<const std::vector<std::string>> roots;
          std::shared_ptr<const std::vector<std::string>> tree;
          {
            const std::scoped_lock lk(watcher->cfgMu_);
            roots = watcher->roots_;
            tree = watcher->treeRoots_;
          }
          if (!watcher->waitForGit_) {
            watcher->resolveGitTrees_(std::move(roots), false, nullptr);  // no delivery reads them meanwhile
          }
          for (GitWorkTreeState & state : watcher->gitTrees_) {
            watcher->refreshGit_(state);  // the baseline
          }
          if (watcher->gitTracked_) {
            watcher->trackedRulesId_ = watcher->ignore_->git->id();  // taken first: a renewal meanwhile reads again
            const uint64_t broken = git_broken_reads_;
            watcher->tracked_ = watcher->trackedIgnored_(*tree);
            watcher->trackedRulesId_ = broken == git_broken_reads_ ? watcher->trackedRulesId_ : 0;
            watcher->trackedRoots_ = std::move(tree);
            const std::scoped_lock lk(watcher->cfgMu_);
            if (!watcher->tracked_.empty()) {
              // In the backend's baseline, so since and a snapshot cover them. members_ is the caller's alone while
              // starting; targets changed meanwhile are rebuilt whole by finishStart_.
              const auto & callers = watcher->members_;
              auto listed = callers ? std::make_shared<std::unordered_set<std::string>>(*callers)
                                    : std::make_shared<std::unordered_set<std::string>>();
              listed->insert(watcher->tracked_.begin(), watcher->tracked_.end());
              watcher->roots_ = watch_subscribed_roots(watcher->treeRoots_, listed.get());
              watcher->members_ = std::move(listed);
            }
          }
        }
        watcher->backend_->start();
        // Under inboxMu_: drainInbox_ reads DONE there, so no close it leads to can free the watcher before the send.
        const std::scoped_lock lk(watcher->inboxMu_);
        watcher->startState_.store(START_DONE, std::memory_order_release);
        uv_async_send(&watcher->deliverAsync_);
      }
    };
    StartTask startTask_;

    // Lifecycle (loop-thread-only).
    bool closing_ = false;
    bool wantClose_ = false;
    bool handlesClosing_ = false;  // beginHandleClose_ ran — guards against a double uv_close
    bool teardownClosing_ = false;  // closed by env teardown — notify AddonData when fully gone
    std::vector<Napi::Promise::Deferred> closeDone_;  // close()'s promises: resolved once this is deleted
    int32_t handleKey_ = 0;  // key in AddonData::heldWatchers, for self-unregister
    int closedHandles_ = 0;
    int totalHandles_ = 0;
  };

}  // namespace fast_fs_hash

#endif
