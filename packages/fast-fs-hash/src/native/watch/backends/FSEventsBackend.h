#ifndef _FAST_FS_HASH_WATCH_FSEVENTS_BACKEND_H
#define _FAST_FS_HASH_WATCH_FSEVENTS_BACKEND_H

/**
 * macOS FSEvents backend: a stream of file events on a serial GCD queue, whose thread is GCD's.
 *
 * The stream's callback classifies each changed file against known_, applies the ignore filter and hands the batch to
 * the core. What may walk (a folder's event, a rule file's, a drop) or finds the state busy is copied for `queue_`.
 *
 * Start and every target or presence change is one block on queue_: a new stream starts beside the running one, which
 * retires at the removal of a cookie written after that start; then only what changed is scanned (an added or moved
 * root's tree, an added member), so a write is in the scan or in a stream. With followSymlinks the stream also watches
 * each followed link's target; a scan finding that set changed switches the stream the same way. A link with no target
 * cannot be streamed: checkResolutions walks it once it resolves.
 */

#include "watch/backends/SnapshotBackendBase.h"  // known_ + classifyFile_ / baselineKnown_ / rescanAllAndDiff_

#ifdef __APPLE__

#  include <CoreServices/CoreServices.h>  // IWYU pragma: keep (the framework umbrella)
#  include <dirent.h>
#  include <dispatch/dispatch.h>
#  include <fcntl.h>
#  include <algorithm>
#  include <map>
#  include <signal.h>
#  include <sys/attr.h>
#  include <sys/stat.h>
#  include <unistd.h>

#  include <atomic>
#  include <cerrno>
#  include <climits>  // IWYU pragma: keep (PATH_MAX)
#  include <cstdlib>
#  include <cstring>
#  include <memory>
#  include <mutex>
#  include <string>
#  include <string_view>
#  include <unordered_map>
#  include <unordered_set>
#  include <utility>
#  include <vector>

namespace fast_fs_hash {

  /** What FSEvents told every backend of the process it lost, and the rescans of every root, for watchDropsForTests. */
  struct FSEventsDrops {
    std::atomic<uint64_t> user{0};  // events flagged UserDropped: this process read its queue too late
    std::atomic<uint64_t> kernel{0};  // KernelDropped: fseventsd read the kernel's too late
    std::atomic<uint64_t> mustScan{0};  // MustScanSubDirs, which comes with either or alone
    std::atomic<uint64_t> rescans{0};  // of every root: a drop's, a stall's, an unanswered barrier's; no switch's
    std::atomic<uint64_t> longestNs{0};  // the longest of them
    std::atomic<uint64_t> copied{0};  // events a callback left to queue_
    std::atomic<uint64_t> taken{0};  // those of them queue_ classified
    std::atomic<uint64_t> capped{0};  // times those waiting were more than a watcher holds

    void told(FSEventStreamEventFlags flags) noexcept {
      this->user.fetch_add((flags & kFSEventStreamEventFlagUserDropped) != 0 ? 1 : 0, std::memory_order_relaxed);
      this->kernel.fetch_add((flags & kFSEventStreamEventFlagKernelDropped) != 0 ? 1 : 0, std::memory_order_relaxed);
      this->mustScan.fetch_add(
        (flags & kFSEventStreamEventFlagMustScanSubDirs) != 0 ? 1 : 0, std::memory_order_relaxed
      );
    }

    void rescanned(uint64_t ns) noexcept {
      this->rescans.fetch_add(1, std::memory_order_relaxed);
      uint64_t longest = this->longestNs.load(std::memory_order_relaxed);
      while (longest < ns && !this->longestNs.compare_exchange_weak(longest, ns, std::memory_order_relaxed)) {
      }
    }
  };
  inline FSEventsDrops fsevents_drops_;

  class FSEventsBackend final : public SnapshotBackendBase {
   public:
    explicit FSEventsBackend(Watcher * watcher) noexcept :
      SnapshotBackendBase(watcher),
      queue_(dispatch_queue_create("fast_fs_hash.fsevents", DISPATCH_QUEUE_SERIAL)),
      delivery_(dispatch_queue_create("fast_fs_hash.fsevents.delivery", DISPATCH_QUEUE_SERIAL)) {
      this->racy_.emplace();  // ItemModified may be of a write the walk read, coalesced, or a mode change
      this->walkedIds_ = &this->walkedRoots_;
      if (const char * envMs = ::getenv("FAST_FS_HASH_FSEVENTS_STALL_MS")) {
        const uint64_t parsed = std::strtoull(envMs, nullptr, 10);
        this->stallMs_ = parsed != 0 && parsed <= 3600000 ? parsed : this->stallMs_;  // a typo or 0 keeps the default
      }
      if (const char * hold = ::getenv("FAST_FS_HASH_TEST_HOLD")) {
        this->holdFile_ = hold;
      }
      if (const char * most = ::getenv("FAST_FS_HASH_TEST_PENDING_MAX")) {  // tests only
        this->pendingMax_ = std::strtoull(most, nullptr, 10);
      }
      this->stallTimer_ = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, this->queue_);
      if (this->stallTimer_ != nullptr) {
        dispatch_set_context(this->stallTimer_, this);
        dispatch_source_set_event_handler_f(this->stallTimer_, &stall_cb_);
        dispatch_source_set_timer(this->stallTimer_, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
        dispatch_resume(this->stallTimer_);
      }
    }

    ~FSEventsBackend() override {
      this->teardownStream_();
      if (this->stallTimer_ != nullptr) {
        dispatch_release(this->stallTimer_);  // cancelled by the teardown, on the queue
        this->stallTimer_ = nullptr;
      }
      if (!this->cookieDir_.empty()) {
        fsevents_remove_dir_(this->cookieDir_);
      }
      if (this->queue_ != nullptr) {
        dispatch_release(this->queue_);
        this->queue_ = nullptr;
      }
      if (this->delivery_ != nullptr) {
        dispatch_release(this->delivery_);
        this->delivery_ = nullptr;
      }
    }

    /** The stream starts, then the walk, on the queue; no barrier is asked of the backend before started(). */
    void start() override {
      this->makeCookieDir_();
      SwitchCall call{.self = this, .moved = nullptr, .newStream = false, .retiring = false};
      dispatch_sync_f(this->queue_, &call, &switchAlone_cb_);
    }

    /** Kept roots keep their baseline: only an added, removed or moved root's tree is rescanned and diffed (with
     *  followSymlinks, from the outermost root over it, or every tree when files are listed too). */
    void onTargetsChanged() override { this->switch_(nullptr); }

    /** The stream stays: added members are baselined, removed ones forgotten. */
    void onMembersChanged() override { this->switch_(nullptr); }

    /** The stream follows paths: a root replaced in place is walked only where no event had it walked (walkReplaced_).
     *  One whose realpath moved (removed, created, a link retargeted) streams under its new physical path, its tree
     *  walked from the outermost root over it with followSymlinks; with files listed every root is re-walked. */
    void onPresenceChanged(const std::vector<std::string> & moved, bool /*targetsChanged*/) override {
      this->switch_(&moved);
    }

    /** A cookie file only this backend's streams see, removed at its first report and passed at the removal's: FSEvents
     *  promises no order between folders, and a cookie's own report was seen ahead of an earlier change, its removal's
     *  never. Met once every older stream retired too; a root on another volume is rescanned instead. */
    void requestBarrier(uint64_t /*seq*/) override { dispatch_async_f(this->queue_, this, &barrier_cb_); }

    /** Queued ahead of a barrier's cookie, so what a resolved link holds is reported before the barrier is met. */
    void checkResolutions(bool barrier) override {
      dispatch_async_f(this->queue_, this, barrier ? &resolutionsAtBarrier_cb_ : &resolutions_cb_);
    }

    bool beginStop() override {
      this->teardownStream_();
      return true;  // fully synchronous — no callback can run after the barrier
    }

    int handleCount() const override { return 0; }
    void closeHandles() override {}  // delivery uses the core's uv_async; no own handles

   private:
    // the OS or library flags are int macros
    // NOLINTNEXTLINE(bugprone-signed-bitwise)
    static constexpr FSEventStreamEventFlags DROP_FLAGS = kFSEventStreamEventFlagMustScanSubDirs |
      kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped;

    /** A stream's callback info, freed once its stop returned. `number`: which stream a copy came from, as a released
     *  one's address may be the next one's. */
    struct StreamTag {
      FSEventsBackend * self;
      uint64_t number;
    };

    /** Events copied from the streams' callbacks, in the order they came. */
    struct Pending {
      struct Event {
        FSEventStreamEventFlags flags;
        uint32_t path;  // its place in `paths`
      };
      struct Batch {
        uint64_t stream;  // its tag's number
        size_t end;  // past its last event
      };
      std::string paths;  // each ended by a NUL
      std::vector<Event> events;
      std::vector<Batch> batches;
      bool dropped = false;  // some were lost: only cookies are copied from there on

      size_t bytes() const noexcept { return this->paths.size() + (this->events.size() * sizeof(Event)); }

      /** Empties it, a small buffer kept for the next events. */
      void clear() {
        if (this->paths.capacity() + (this->events.capacity() * sizeof(Event)) > KEPT_BYTES) [[unlikely]] {
          *this = Pending();
          return;
        }
        this->paths.clear();
        this->events.clear();
        this->batches.clear();
        this->dropped = false;
      }
    };

    /** Holds work_ for a block of queue_, which delivery_ then leaves free: macOS's mutex may go again and again to the
     *  thread that just let it go. */
    class QueueWork : NonCopyable {
     public:
      explicit QueueWork(FSEventsBackend * backend) : self_(backend) {
        backend->workWaits_.fetch_add(1, std::memory_order_relaxed);
        backend->work_.lock();
        backend->workWaits_.fetch_sub(1, std::memory_order_relaxed);
      }
      ~QueueWork() { this->self_->work_.unlock(); }

     private:
      FSEventsBackend * const self_;
    };

    /** On delivery_, held as short as can be: macOS drops what waits meanwhile (some 100 ms under 10,000 writes a
     *  second), and the rescan a drop asks for takes longer. A short batch (short_) is classified here where no block
     * of queue_ runs and no copy waits; any other is copied for queue_, which this never waits on. */
    static void callback_(
      ConstFSEventStreamRef,
      void * info,
      size_t numEvents,
      void * eventPaths,
      const FSEventStreamEventFlags flags[],
      const FSEventStreamEventId[]
    ) {
      const auto * tag = static_cast<const StreamTag *>(info);
      FSEventsBackend * self = tag->self;
      auto * const * paths = static_cast<char **>(eventPaths);
      if (numEvents <= INLINE_MAX && self->workWaits_.load(std::memory_order_relaxed) == 0) [[likely]] {
        const std::unique_lock work(self->work_, std::try_to_lock);
        if (work.owns_lock() && self->short_(numEvents, paths, flags)) [[likely]] {
          self->inline_ = true;
          self->classify_(tag->number, numEvents, [&](size_t i) {
            return Told{.path = paths[i], .flags = flags[i]};
          });
          self->inline_ = false;
          return;
        }
      }
      bool asked = false;
      {
        const std::scoped_lock lock(self->pendingMutex_);
        Pending & pending = self->pending_;
        const size_t before = pending.events.size();
        for (size_t i = 0; i < numEvents; ++i) {
          if ((flags[i] & DROP_FLAGS) != 0) [[unlikely]] {
            pending.dropped = true;  // a stream stopped before the take too: one spare rescan, seldom
            fsevents_drops_.told(flags[i]);
          }
          if (pending.dropped && !self->inCookieDir_(paths[i])) [[unlikely]] {
            continue;
          }
          pending.events.push_back({.flags = flags[i], .path = static_cast<uint32_t>(pending.paths.size())});
          pending.paths.append(paths[i], ::strlen(paths[i]) + 1);
        }
        pending.batches.push_back({.stream = tag->number, .end = pending.events.size()});
        fsevents_drops_.copied.fetch_add(pending.events.size() - before, std::memory_order_relaxed);
        if (!pending.dropped && pending.bytes() > self->pendingMax_) [[unlikely]] {
          pending.dropped = true;
          fsevents_drops_.capped.fetch_add(1, std::memory_order_relaxed);
        }
        asked = std::exchange(self->takeAsked_, true);
      }
      if (!asked) {
        dispatch_async_f(self->queue_, self, &take_cb_);
      }
    }

    /** Whether these events are classified in some 10 us each, with no walk and no stream stopped: files alone, none
     * git reads its rules or work trees from, and nothing left to walk or retire. No copy waits, which they would pass.
     */
    bool short_(size_t numEvents, char * const * paths, const FSEventStreamEventFlags * flags) const {
      const GitWatchTrees * git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      if (
        this->takeAsked_ || !this->retiring_.empty() || !this->replacedRoots_.empty() || !this->ruleDirs_.empty() ||
        (git != nullptr && git->topsMoved())
      ) {
        return false;
      }
      // the OS or library flags are int macros
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      constexpr FSEventStreamEventFlags LONG = DROP_FLAGS | kFSEventStreamEventFlagItemIsDir |
        kFSEventStreamEventFlagItemIsSymlink | kFSEventStreamEventFlagMount | kFSEventStreamEventFlagUnmount;
      for (size_t i = 0; i < numEvents; ++i) {
        const char * const name = ::strrchr(paths[i], '/');
        if ((flags[i] & LONG) != 0 || (name != nullptr && ::strncmp(name, "/.git", 5) == 0)) {
          return false;
        }
      }
      return true;
    }

    /** On queue_: classifies what the callbacks copied, or rescans every root once for all that was lost. */
    static void take_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      const QueueWork work(self);
      Pending & taken = self->taken_;
      {
        const std::scoped_lock lock(self->pendingMutex_);
        std::swap(taken, self->pending_);
        self->takeAsked_ = false;
      }
      if (self->stopped_) {
        return;  // asked by a callback that ran beside close(): the core may be going
      }
      if (taken.dropped) [[unlikely]] {
        for (const Pending::Event & event : taken.events) {
          const char * path = taken.paths.c_str() + event.path;
          if (self->inCookieDir_(path) && (event.flags & kFSEventStreamEventFlagItemRemoved) == 0U) {
            ::unlink(path);  // refused for the folder itself
          }
        }
        // A drop names every path of the stream: rescan them all. The rescan stops every retiring stream and meets
        // every barrier asked; a root's rename lost with the rest, the next root check checks every root.
        self->checkEveryRoot_ = true;
        self->rescanAndMeet_(true);
      } else {
        size_t first = 0;
        for (const Pending::Batch & batch : taken.batches) {
          if (self->walksStopped_.load(std::memory_order_relaxed)) [[unlikely]] {
            break;  // the watcher is closing (cancelWalks): nothing it gathers is delivered
          }
          fsevents_drops_.taken.fetch_add(batch.end - first, std::memory_order_relaxed);
          self->classify_(batch.stream, batch.end - first, [&](size_t i) {
            const Pending::Event & event = taken.events[first + i];
            return Told{.path = taken.paths.c_str() + event.path, .flags = event.flags};
          });
          first = batch.end;
        }
      }
      taken.clear();
    }

    /** Whether `path` is the cookie folder or in it. */
    bool inCookieDir_(const char * path) const noexcept {
      const size_t length = this->cookieDir_.size();
      return length != 0 && ::strncmp(path, this->cookieDir_.c_str(), length) == 0 &&
        (path[length] == '/' || path[length] == '\0');
    }

    struct Told {
      const char * path;
      FSEventStreamEventFlags flags;
    };

    /** Under work_: the `count` events `at` gives, one callback's of the stream numbered `stream`. */
    template <typename At>
    void classify_(uint64_t stream, size_t count, const At & at) {
      const bool current = this->stream_ != nullptr && this->tag_->number == stream;
      uint64_t retireAt = 0;  // a retiring stream's: the first cookie number that retires it
      if (!current) {
        const auto found = std::ranges::find_if(this->retiring_, [stream](const RetiringStream & retiringStream) {
          return retiringStream.tag->number == stream;
        });
        if (found == this->retiring_.end()) {
          return;  // stopped since
        }
        retireAt = found->retireAt;
      }
      std::vector<RawEvent> out;
      out.reserve(count);
      std::vector<std::string> reconcileDirs;
      std::string scratch;  // one warm path buffer for the whole batch
      const size_t cookieLen = this->cookieDir_.size();
      const std::string & cookieBase = this->cookieBasePhys_;
      uint64_t met = 0;
      bool retired = false;
      for (size_t i = 0; i < count && !retired; ++i) {
        const auto [eventPath, flags] = at(i);
        if (this->inCookieDir_(eventPath)) {
          char * end = nullptr;
          const uint64_t seq = eventPath[cookieLen] == '/' ? std::strtoull(eventPath + cookieLen + 1, &end, 10) : 0;
          const bool cookie = (end != nullptr) && *end == '-';  // `<seq>-<n>`: nothing else in the folder is one
          if (cookie && (flags & kFSEventStreamEventFlagItemRemoved) == 0U) {
            ::unlink(eventPath);
          } else if (cookie) {
            met = seq > met ? seq : met;
            // What follows the cookie, the newer stream holds: a retiring stream stops at it.
            retired = !current && std::strtoull(end + 1, nullptr, 10) >= retireAt;
          }
        } else if (cookieBase.empty() || !watch_path_under(eventPath, cookieBase)) {  // others' cookies too
          this->handleOne_(eventPath, flags, !current, out, reconcileDirs, scratch);
          if (current && ((flags & kFSEventStreamEventFlagItemRenamed) != 0U)) [[unlikely]] {
            this->noteRootRenamed_(eventPath, reconcileDirs);
          }
        }
      }
      if (!reconcileDirs.empty()) {
        // A structural dir change (create/remove/rename) can move a subtree with no
        // per-descendant file events. Rescan+diff just the changed directories to
        // recover the nested create/delete (and any directories: true dir events)
        // instead of re-statting every root. Dedup first so several events on one
        // dir cost a single scan; nested dirs stay harmless (the second scan diffs
        // the already-adopted known_). known_ was updated by the per-file handling
        // above, so this adds no duplicates.
        std::ranges::sort(reconcileDirs);
        reconcileDirs.erase(std::ranges::unique(reconcileDirs).begin(), reconcileDirs.end());
        this->refilter_(reconcileDirs, out);
      }
      if (current && met != 0) {
        this->walkReplaced_(out);
      }
      this->pushEvents_(out);
      if (retired) {
        this->retire_(stream);
      } else if (current && met != 0) {
        this->stalled_ = false;  // fseventsd delivers again
        this->restreamBackoffMs_ = 0;
        this->seenSeq_ = met > this->seenSeq_ ? met : this->seenSeq_;
        if (this->retiring_.empty()) {
          this->meet_(this->seenSeq_);
        }
      }
    }

   protected:
    /** Rescan `dirs` (sorted, unique) into `out`: their files, the links followed there and the member links. */
    void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) override {
      bool restreamed = this->rescanDirsFollowing_(dirs, out);
      // A member link made, re-pointed or removed there.
      restreamed = (this->members_ && this->refreshMemberLinks_(dirs, out)) || restreamed;
      if (restreamed) {
        this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced; re-asks a barrier
      }
    }

   private:
    /** A retiring stream reported its cookie's removal: everything after it the newer stream holds. The
     *  barriers the current stream saw meanwhile are met once no older stream is left. */
    void retire_(uint64_t stream) {
      for (auto it = this->retiring_.begin(); it != this->retiring_.end(); ++it) {
        if (it->tag->number == stream) {
          this->stop_(it->stream);
          this->retiring_.erase(it);
          break;
        }
      }
      if (this->retiring_.empty() && this->seenSeq_ != 0) {
        this->meet_(this->seenSeq_);
      }
    }

    /** Stop every retiring stream (on the queue): what they could still report is on disk now. */
    void stopRetiring_() {
      for (const auto & retiring : this->retiring_) {
        this->stop_(retiring.stream);
      }
      this->retiring_.clear();
    }

    /** Rescan every root on queue_ and meet every barrier asked before it
     *  started: their changes are on disk by then. `dropped`: the OS lost events, a member link's re-point too. */
    void rescanAndMeet_(bool dropped) {
      const uint64_t asked = this->w_->barrierAsked();
      this->answeredSeq_ = asked;  // a later ask of it needs no second rescan; a restream below resets it
      this->stopRetiring_();
      std::vector<RawEvent> out;
      const uint64_t began = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
      bool restreamed = this->rescanAllFollowing_(out);
      fsevents_drops_.rescanned(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - began);
      this->replacedRoots_.clear();  // walked now
      if (dropped && this->members_) {
        // A member link re-pointed in the dropped batch: every member link read again, as a presence move does.
        std::vector<std::string> added;
        const bool moved = this->takeMemberLinks_(
                             added,
                             [](const std::string &) {
                               return true;
                             }
                           ) &&
          this->followTargets_(added, out);
        restreamed = moved || restreamed;
      }
      this->pushEvents_(out);
      if (asked != 0) {
        this->meet_(asked);
      }
      if (restreamed) {
        this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced
      }
    }

    /** requestBarrier on the queue, for the highest barrier asked by now: a cookie the current stream will see,
     *  written after that barrier was asked, or a rescan since, already covers it and every earlier one. */
    void askBarrier_() {
      if (this->stopped_) {
        return;  // queued by a block that ran beside close(): the core may be going
      }
      const uint64_t seq = this->w_->barrierAsked();
      if (this->stream_ == nullptr) {
        this->meet_(seq);  // nothing is watched
      } else if (this->stalled_) {
        // No cookie came since the last stall: a rescan answers at once, the cookie only tells when delivery resumes.
        if (!this->crossVolume_) {
          this->writeCookie_(seq);
        }
        this->restreamAfterStall_();
        this->rescanAndMeet_(false);
      } else if (seq != this->answeredSeq_) {
        if (!this->crossVolume_ && this->writeCookie_(seq)) {
          this->answeredSeq_ = seq;
          this->cookieSeq_ = seq > this->cookieSeq_ ? seq : this->cookieSeq_;
          if (!this->stallArmed_ && seq > this->metSeq_) {
            this->armStall_();  // from the first cookie a barrier waits on: a newer one never postpones it
          }
        } else {
          this->rescanAndMeet_(false);
        }
      }
    }

    static void barrier_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      const QueueWork work(self);
      self->askBarrier_();
    }

    /** Barrier `seq` met (under work_): the stall clock stops once no barrier waits on a cookie, else restarts when
     *  this met a newer barrier (a cookie reported again is no progress). */
    void meet_(uint64_t seq) {
      const bool progress = seq > this->metSeq_;
      this->metSeq_ = progress ? seq : this->metSeq_;
      if (this->metSeq_ >= this->cookieSeq_) {
        this->stallArmed_ = false;
        if (this->stallTimer_ != nullptr) {
          dispatch_source_set_timer(this->stallTimer_, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
        }
      } else if (progress) {
        this->armStall_();
      }
      this->w_->barrierMet(seq, this);
    }

    void armStall_() {
      this->stallArmed_ = true;
      const auto ns = static_cast<int64_t>(this->stallMs_ * NSEC_PER_MSEC);
      this->stallAt_ = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + static_cast<uint64_t>(ns);
      if (this->stallTimer_ != nullptr) {
        dispatch_source_set_timer(
          this->stallTimer_, dispatch_time(DISPATCH_TIME_NOW, ns), DISPATCH_TIME_FOREVER, NSEC_PER_MSEC
        );
      }
    }

    /** No cookie met for `stallMs_`: fseventsd stopped delivering (restarted or wedged), and a retiring stream that
     *  never reports its cookie would hold every barrier back. Every root is rescanned, which meets every barrier asked
     *  (as watchman's cookie timeout answers a query); until a cookie arrives again barriers are answered so. */
    static void stall_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      const QueueWork work(self);
      // Fired, then armed anew by a callback that held work_: that clock fires again. 1 ms: the timer's own rounding.
      if (self->stallArmed_ && clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + NSEC_PER_MSEC < self->stallAt_) [[unlikely]] {
        return;
      }
      const bool armed = self->stallArmed_;
      self->stallArmed_ = false;  // a fire ends the clock: the next cookie a barrier waits on starts it again
      if (!armed || self->stopped_ || self->metSeq_ >= self->cookieSeq_) {
        return;
      }
      self->stopRetiring_();
      self->stalled_ = true;
      self->restreamAfterStall_();
      self->checkEveryRoot_ = true;
      self->rescanAndMeet_(true);
    }

    /** A restarted fseventsd delivers only to a new stream, while a wedged one is loaded further by each: a stall
     *  replaces the stream at most once per backoff, which doubles from `stallMs_` until a cookie arrives. */
    void restreamAfterStall_() {
      const uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000000;
      if (now < this->nextRestreamMs_) {
        return;
      }
      this->restreamBackoffMs_ = std::min<uint64_t>(
        this->restreamBackoffMs_ == 0 ? this->stallMs_ : this->restreamBackoffMs_ * 2, MAX_RESTREAM_BACKOFF_MS
      );
      this->nextRestreamMs_ = now + this->restreamBackoffMs_;
      if (this->stream_ != nullptr) {
        this->stop_(this->stream_);
        this->stream_ = nullptr;
      }
      this->answeredSeq_ = UNANSWERED;
      this->buildStream_();
    }

    /** A rename at a root's real path (its folder or file moved, or its name's case changed), or above one: the root is
     *  checked at the next root check (the link that keeps its path reaching it may come after this event). One below
     * is rescanned too, as the folder renamed may be ignored or in no tree. Above every root: aboveRenamed_. */
    void noteRootRenamed_(const char * real, std::vector<std::string> & reconcileDirs) {
      if (!this->roots_) {
        return;
      }
      const size_t len = ::strlen(real);
      for (size_t i = 0; i < this->rootReal_.size() && i < this->roots_->size(); ++i) {
        const std::string & rootReal = this->rootReal_[i];
        const bool below = rootReal.size() > len && rootReal[len] == '/';
        if ((below || rootReal.size() == len) && std::memcmp(rootReal.data(), real, len) == 0) [[unlikely]] {
          const std::string & root = (*this->roots_)[i];
          if (std::ranges::find(this->renamedRoots_, root) == this->renamedRoots_.end()) {
            this->renamedRoots_.push_back(root);
          }
          if (below) {
            reconcileDirs.push_back(root);
          } else if (this->members_ && !std::ranges::binary_search(*this->treeRoots_, root)) {
            this->walkedRoots_.at[i] = identityAt_(rootReal);  // a listed file's folder: read next, by no walk
          }
        }
      }
    }

    /** On the queue, with the roots' check (the renamed roots, or every one): a root whose real path moved is streamed
     *  anew, one replaced at the same real path is left to walkReplaced_; then the rule files no tree event reaches are
     *  checked, and each dangling link that resolves now is followed. */
    void checkResolutions_(bool barrier) {
      if (this->stopped_) {
        return;  // queued by a block that ran beside close(): the core may be going
      }
      const bool aboveRenamed = this->aboveRenamed_();
      const bool every = barrier || this->checkEveryRoot_ || aboveRenamed;
      this->checkEveryRoot_ = false;
      // Files listed: the presence check this one is part of walks every root for one it finds moved, not for one below
      // a folder renamed.
      const bool walkNow = !this->members_ || aboveRenamed || !this->replacedRoots_.empty();
      if (
        (every || !this->renamedRoots_.empty()) && this->roots_ && this->walkedRoots_.at.size() == this->roots_->size()
      ) {
        std::vector<std::string> moved;
        std::vector<std::string> pending;  // renamed roots not reached by their path yet: checked again next time
        std::string real;
        struct stat st;
        for (size_t i = 0; i < this->roots_->size(); ++i) {
          const std::string & root = (*this->roots_)[i];
          const auto id = this->walkedRoots_.at[i];
          const bool renamed = std::ranges::find(this->renamedRoots_, root) != this->renamedRoots_.end();
          if (
            (every || renamed) && !this->rootReal_[i].empty() &&
            (::lstat(this->rootReal_[i].c_str(), &st) != 0 ||
             // the device as stored: dev_t is signed on macOS, kept sign-extended in a uint64_t
             // NOLINTNEXTLINE(modernize-use-integer-sign-comparison)
             static_cast<uint64_t>(st.st_dev) != id.first || static_cast<uint64_t>(st.st_ino) != id.second ||
             // moved with a link left above it, or a name's case changed
             (renamed && !(watch_realpath(root.c_str(), real) && real == this->rootReal_[i])))
          ) [[unlikely]] {
            if (::stat(root.c_str(), &st) != 0) {
              if (renamed) {
                pending.push_back(root);
              }
            } else if (watch_realpath(root.c_str(), real) && real == this->rootReal_[i]) {
              this->noteReplaced_(root);  // the stream still watches the right path
            } else {
              moved.push_back(root);
            }
          }
        }
        this->renamedRoots_ = std::move(pending);
        if (!moved.empty()) [[unlikely]] {
          SwitchCall call{.self = this, .moved = &moved, .newStream = false, .retiring = false};
          switch_cb_(&call);
          if (call.newStream) {
            this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced
          }
        }
      }
      this->checkRuleFiles_();
      std::vector<RawEvent> out;
      // Else at the cookie awaited, after the events before it.
      if (!barrier && walkNow && this->metSeq_ >= this->cookieSeq_) {
        this->walkReplaced_(out);
      }
      const bool restreamed = this->resolveDangling_(out);
      this->rewalkKeptRoots_(out);
      if (barrier) {
        this->rescanCrossings_(out);
      }
      this->pushEvents_(out);
      if (restreamed) {
        this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced
      }
    }

    /** (dev, ino) at `real`, (0, 0) when nothing is there, or a link: no real path ends in one, so the root moved. */
    static std::pair<uint64_t, uint64_t> identityAt_(const std::string & real) {
      struct stat st;
      if (::lstat(real.c_str(), &st) != 0 || S_ISLNK(st.st_mode)) {
        return {0, 0};
      }
      return {static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
    }

    /** The folders above the outermost roots, as one below a root has its rename in the stream: a nested root sorted
     *  apart from its outer one adds it too, and is then walked twice. One known keeps what was last seen of it. */
    void noteFoldersAbove_() {
      std::unordered_map<std::string, WatchPlace> known = std::exchange(this->foldersAbove_, {});
      const std::string * outer = nullptr;
      for (const std::string & root : this->rootReal_) {
        if (root.empty() || (outer != nullptr && watch_root_covers(*outer, root))) {
          continue;
        }
        outer = &root;
        for (size_t up = root.rfind('/'); up != std::string::npos && up != 0; up = root.rfind('/', up - 1)) {
          std::string folder(root, 0, up);
          if (this->foldersAbove_.contains(folder)) {
            break;  // and those above it
          }
          const auto was = known.find(folder);
          const WatchPlace now = was == known.end() ? WatchPlace(folder) : was->second;
          this->foldersAbove_.emplace(std::move(folder), now);
        }
      }
    }

    /** Whether a folder above the roots was renamed since the last check, which no event says: each root below it loses
     *  the identity last walked, so that walkReplaced_ walks it. One away is compared once it is back. */
    bool aboveRenamed_() {
      bool any = false;
      for (auto & [folder, was] : this->foldersAbove_) {
        const WatchPlace now(folder);
        if (now.ino == 0) {
          continue;
        }
        const bool renamed = now.renamedSince(was);
        was = now;
        if (!renamed) [[likely]] {
          continue;
        }
        any = true;
        for (size_t i = 0; i < this->rootReal_.size(); ++i) {
          if (watch_root_covers(folder, this->rootReal_[i])) {
            this->walkedRoots_.at[i] = {};
          }
        }
      }
      return any;
    }

    void noteReplaced_(const std::string & root) {
      if (std::ranges::find(this->replacedRoots_, root) == this->replacedRoots_.end()) {
        this->replacedRoots_.push_back(root);
      }
    }

    /** Each root noted replaced is walked unless what is there is what was last read there: its own rename had it
     *  rescanned, a folder above it renamed sent no event. Asked once the events before the note are read, as a walk
     *  ahead of them would be made twice. One gone waits for the presence check. */
    void walkReplaced_(std::vector<RawEvent> & out) {
      if (this->replacedRoots_.empty()) [[likely]] {
        return;
      }
      std::vector<std::string> unwalked;
      std::erase_if(this->replacedRoots_, [&](const std::string & root) {
        const auto at = std::ranges::lower_bound(*this->roots_, root);
        const auto i = static_cast<size_t>(at - this->roots_->begin());
        if (at == this->roots_->end() || *at != root || this->rootReal_[i].empty()) {
          return true;  // dropped, or the presence check's
        }
        const std::pair<uint64_t, uint64_t> now = identityAt_(this->rootReal_[i]);
        if (now == std::pair<uint64_t, uint64_t>{}) {
          return false;
        }
        std::pair<uint64_t, uint64_t> & walked = this->walkedRoots_.at[i];
        const auto file = this->known_.find(root);  // a file root is read by its own event, no walk
        const bool read = walked == now ||
          (file != this->known_.end() && !file->second.isDir && walked.first == now.first &&
           file->second.ino == now.second);
        if (!(read && poll_id_known_(now))) {
          unwalked.push_back(root);
        }
        walked = now;
        return true;
      });
      if (!unwalked.empty()) {
        this->refilter_(outermost_(unwalked), out);
      }
    }

    static void resolutions_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      const QueueWork work(self);
      self->checkResolutions_(false);
    }
    static void resolutionsAtBarrier_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      const QueueWork work(self);
      self->checkResolutions_(true);
    }

    /** Create cookie `<seq>-<n>` (a fresh name: an existing file raises no event),
     *  recreating the directory once if it is gone. */
    bool writeCookie_(uint64_t seq) {
      if (this->cookieDir_.empty()) {
        return false;
      }
      const std::string cookie =
        this->cookieDir_ + "/" + std::to_string(seq) + "-" + std::to_string(this->cookieNames_.fetch_add(1));
      for (int attempt = 0; attempt < 2; ++attempt) {
        const int fd = ::open(cookie.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
        if (fd >= 0) {
          ::close(fd);
          return true;
        }
        if (errno != ENOENT || ::mkdir(this->cookieDir_.c_str(), 0700) != 0) {
          return false;
        }
      }
      return false;
    }

    /** `$TMPDIR/fast-fs-hash-barrier/<pid>-XXXXXX`, physical (as FSEvents reports it).
     *  The first per process removes the directories of processes no longer alive. */
    void makeCookieDir_() {
      const char * tmpDir = ::getenv("TMPDIR");
      std::string base = ((tmpDir != nullptr) && ((*tmpDir) != 0)) ? tmpDir : "/tmp";
      while (base.size() > 1 && base.back() == '/') {
        base.pop_back();
      }
      base += "/fast-fs-hash-barrier";
      ::mkdir(base.c_str(), 0700);
      struct stat st;
      std::string phys;
      if (
        ::lstat(base.c_str(), &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != ::getuid() ||
        !watch_realpath(base.c_str(), phys)
      ) {
        return;  // not ours: barriers fall back to a rescan
      }
      this->cookieBase_ = base;
      this->cookieBasePhys_ = std::move(phys);
      static std::atomic<bool> swept{false};
      if (!swept.exchange(true, std::memory_order_relaxed)) {
        fsevents_sweep_dead_(this->cookieBasePhys_);
      }
      std::string dir = this->cookieBasePhys_ + "/" + std::to_string(::getpid()) + "-XXXXXX";
      if (::mkdtemp(dir.data()) != nullptr) {
        this->cookieDir_ = std::move(dir);
        struct stat cst;
        this->cookieDev_ = ::stat(this->cookieDir_.c_str(), &cst) == 0 ? cst.st_dev : 0;
      }
    }

    static void fsevents_remove_dir_(const std::string & dir) {
      if (DIR * dirStream = ::opendir(dir.c_str())) {
        while (const struct dirent * entry = ::readdir(dirStream)) {
          if (entry->d_name[0] != '.') {
            ::unlink((dir + "/" + entry->d_name).c_str());
          }
        }
        ::closedir(dirStream);
      }
      ::rmdir(dir.c_str());
    }

    static void fsevents_sweep_dead_(const std::string & base) {
      DIR * dirStream = ::opendir(base.c_str());
      if (dirStream == nullptr) {
        return;
      }
      std::vector<std::string> dead;
      while (const struct dirent * entry = ::readdir(dirStream)) {
        const long pid = std::strtol(entry->d_name, nullptr, 10);
        if (pid > 0 && pid != ::getpid() && ::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH) {
          dead.push_back(base + "/" + entry->d_name);
        }
      }
      ::closedir(dirStream);
      for (const auto & dir : dead) {
        fsevents_remove_dir_(dir);
      }
    }

    /** No watcher's cookies are reported: a root containing `$TMPDIR` ignores the cookie base, in both spellings;
     *  a walk following links never enters it (an event there is dropped before its spellings, in classify_). */
    void excludeCookieBase_() {
      if (this->cookieBase_.empty() || !this->roots_) {
        return;
      }
      const bool covered = watch_targets_cover(this->roots_, nullptr, this->cookieBase_) ||
        watch_targets_cover(this->roots_, nullptr, this->cookieBasePhys_);
      struct stat st;
      const bool follows = this->follow_ && ::stat(this->cookieBasePhys_.c_str(), &st) == 0;
      if (!covered && !follows) {
        return;
      }
      auto ign = std::make_shared<IgnoreSet>();
      if (this->ignore_) {
        ign->prefixes = this->ignore_->prefixes;
        ign->copyRulesFrom(*this->ignore_);
      }
      if (covered) {
        ign->prefixes.push_back(this->cookieBase_);
        ign->prefixes.push_back(this->cookieBasePhys_);
      }
      if (follows) {
        ign->folder = {st.st_dev, st.st_ino};
      }
      this->ignore_ = std::move(ign);
    }

    /** Each root's realpath (rootReal_), the spelling map and the followed links' cuts, for the roots in place. A root
     * of `oldRoots` (null: this switch walks every root) still at its `oldReal` keeps the identity last walked. */
    void resolveRoots_(const std::vector<std::string> * oldRoots, const std::vector<std::string> & oldReal) {
      this->resolveRootReal_();
      this->walkedRoots_.roots = this->roots_;
      const std::vector<std::pair<uint64_t, uint64_t>> oldIds = std::exchange(this->walkedRoots_.at, {});
      this->walkedRoots_.at.reserve(this->rootReal_.size());
      for (size_t i = 0; i < this->rootReal_.size(); ++i) {
        std::string & real = this->rootReal_[i];
        if (real.empty()) [[unlikely]] {
          const std::string & root = (*this->roots_)[i];
          this->readRoot_(root, [&] {
            return watch_realpath(root.c_str(), real);
          });
        }
        if (oldRoots != nullptr && !real.empty()) {
          const auto at = std::ranges::lower_bound(*oldRoots, (*this->roots_)[i]);
          const auto old = static_cast<size_t>(at - oldRoots->begin());
          if (old < oldIds.size() && *at == (*this->roots_)[i] && oldReal[old] == real) {
            this->walkedRoots_.at.push_back(oldIds[old]);
            continue;
          }
        }
        this->walkedRoots_.at.push_back(identityAt_(real));
      }
      this->noteFoldersAbove_();
      this->buildRemap_();
      this->deriveCuts_();
    }

   protected:
    /** A running stream is replaced by one watching the followed targets too (restream_). */
    bool watchExtra_() override {
      if (this->stream_ == nullptr) {
        return false;
      }
      this->restream_();
      return true;
    }

   private:
    /** A new stream beside the current one, which retires at the removal of a cookie named after the new one began. */
    void restream_() {
      this->answeredSeq_ = UNANSWERED;  // the stream replaced retires only at a cookie written from now on
      if (this->stream_ != nullptr) {
        this->retiring_.push_back(RetiringStream{.stream = this->stream_, .tag = std::move(this->tag_), .retireAt = 0});
        this->stream_ = nullptr;
      }
      this->buildStream_();
      if (this->stream_ == nullptr) {
        this->stopRetiring_();  // nothing is watched now
      } else if (!this->retiring_.empty()) {
        this->retiring_.back().retireAt = this->cookieNames_.load();
      }
    }

    /** One event under one spelling: its kind as handleOne_ read the flags. */
    struct LogicalEvent {
      bool isDir;  // a folder, or a link followed: what it holds is rescanned
      bool linkFile;  // a link no walk follows: a file by its own lstat, unless a root's or a listed member's
      bool structural;  // created, removed or renamed
      bool renamed;
    };

    /**
     * FSEvents reports resolved paths (the temp folder and every root reached through a link), while known_,
     * the ignore prefixes and the members use the caller's spellings. Each event is handled under every
     * spelling the roots give it (a file under a root and under a link root to its folder is both), as the
     * other backends report it, and under each followed link a walk reached it through. `scratch` is the
     * batch-wide path buffer; `pathRemap_` is empty unless a root is symlinked, and a spelling is checked against
     * the roots only when there are two or more. A retiring stream (`retiring`) still streams the roots the
     * targets dropped: its events there are skipped.
     */
    void handleOne_(
      const char * cpath,
      FSEventStreamEventFlags flags,
      bool retiring,
      std::vector<RawEvent> & out,
      std::vector<std::string> & reconcileDirs,
      std::string & scratch
    ) {
      // Per-child file events cover a folder's content; only a structural change (create/remove/rename, a volume
      // (un)mounted on it, flagged with no kind) moves a subtree without them, a followed link's too (a folder).
      constexpr FSEventStreamEventFlags STRUCTURAL =
        // the OS or library flags are int macros
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        kFSEventStreamEventFlagItemCreated | kFSEventStreamEventFlagItemRemoved | kFSEventStreamEventFlagItemRenamed;
      // the OS or library flags are int macros
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      constexpr FSEventStreamEventFlags CROSSING = kFSEventStreamEventFlagMount | kFSEventStreamEventFlagUnmount;
      // A link the walks do not follow is a file by its own lstat (`linkFile`); a followed one (followSymlinks, or a
      // listed member's or a root's, decided by spelling in handleLogical_) is structural: what it reaches is walked.
      const bool link = (flags & kFSEventStreamEventFlagItemIsSymlink) != 0;
      const bool isDir = (flags & (kFSEventStreamEventFlagItemIsDir | CROSSING)) != 0 || (this->follow_ && link);
      const bool linkFile = link && !isDir;
      const bool structural = (flags & (STRUCTURAL | CROSSING)) != 0;
      if (!linkFile && (isDir ? !structural : (flags & kFSEventStreamEventFlagItemIsFile) == 0)) {
        return;
      }
      const LogicalEvent event{
        .isDir = isDir,
        .linkFile = linkFile,
        .structural = structural,
        .renamed = (flags & kFSEventStreamEventFlagItemRenamed) != 0
      };
      // Then a root spelling must name a watched path: the target may lie outside every root.
      const bool followed =
        this->forEachFollowedSpelling_(cpath, scratch, [&](const std::string & path, bool /*whole*/) {
          this->handleLogical_(path, cpath, event, retiring, out, reconcileDirs);
        });
      size_t spellings = 0;
      for (const auto & remap : this->pathRemap_) {
        spellings += watch_path_under(cpath, remap.first) ? 1 : 0;
      }
      if (spellings == 0) {
        scratch.assign(cpath);
        if (!followed || watch_targets_cover(this->roots_, nullptr, scratch)) {
          this->handleLogical_(scratch, cpath, event, retiring, out, reconcileDirs);
        }
        return;
      }
      for (const auto & remap : this->pathRemap_) {
        if (watch_path_under(cpath, remap.first)) {
          scratch.assign(remap.second);
          scratch.append(cpath + remap.first.size());
          if ((spellings == 1 && !followed) || watch_targets_cover(this->roots_, nullptr, scratch)) {
            this->handleLogical_(scratch, cpath, event, retiring, out, reconcileDirs);
          }
        }
      }
    }

    /** treeLists_ for an event at `path` that came as `resolved`: a tree reached its folder through no link when the
     *  folder's resolved path is the tree root's with the same names below, so no folder is read (one replaced by a
     *  link since has its own event). */
    bool treeListsEvent_(const std::string & path, std::string_view resolved) {
      if (std::ranges::binary_search(*this->treeRoots_, path)) {
        return true;
      }
      const std::string folder = path.substr(0, watch_parent_folder_len(path));
      const std::string * root = nullptr;  // the innermost over the folder: an outer one sorts before it
      for (const std::string & candidate : *this->treeRoots_) {
        if (watch_root_covers(candidate, folder)) {
          root = &candidate;
        }
      }
      if (root == nullptr) {
        return false;
      }
      if (!this->follow_) {
        const auto at = std::ranges::lower_bound(*this->roots_, *root) - this->roots_->begin();
        const std::string_view real = this->rootReal_[static_cast<size_t>(at)];
        if (real.empty()) [[unlikely]] {
          return this->treeLists_(path);  // a root missing when the stream was made
        }
        const std::string_view below = std::string_view(folder).substr(root->size());
        resolved = resolved.substr(0, std::max<size_t>(resolved.rfind('/'), 1));
        if (
          resolved.size() != real.size() + below.size() || !resolved.starts_with(real) || !resolved.ends_with(below)
        ) {
          return false;
        }
      }
      return watch_tree_reaches(this->ignoreOrEmpty(), true, *this->treeRoots_, folder, true, watch_entry_kind);
    }

    /** A structural folder change queues the folder for a scoped post-batch rescan (which also emits its
     *  folder events when opted in); a file is meta-gated against known_, which suppresses no-op modifies
     *  (in-flight events for files already at baseline, touch/no-content saves). `resolved`: the path as it came. */
    void handleLogical_(
      const std::string & path,
      const char * resolved,
      const LogicalEvent & event,
      bool retiring,
      std::vector<RawEvent> & out,
      std::vector<std::string> & reconcileDirs
    ) {
      this->gitEntryEvent_(path);
      // A listed file, or a listed file's folder, is watched whatever the rules say.
      const bool overrides = this->members_ && (this->members_->contains(path) || this->isRoot_(path));
      bool isDir = event.isDir;
      if (event.linkFile && (overrides || this->isRoot_(path))) [[unlikely]] {
        // A link followed as a root or a listed member: a root's is presence's but in files mode, where it and a
        // member's are structural (targets read again), a tree's file too when only the link itself changed.
        if (
          !overrides ||
          !(event.structural ||
            (!this->members_->contains(path) && this->treeFile_(path) && !this->ignored_(path, false)))
        ) {
          return;
        }
        isDir = true;
      }
      const bool renamed = event.renamed;
      if (
        (!overrides && this->ignored_(path, isDir)) || (retiring && !watch_targets_cover(this->roots_, nullptr, path))
      ) {
        return;
      }
      std::string listed;
      if (renamed && !this->isRoot_(path) && !this->isListedMember_(path) && !spelledOnDisk_(path, listed))
        [[unlikely]] {
        // On a case- or normalization-insensitive volume the path stats under a spelling no listing gives. One recorded
        // was renamed in case alone: it and what no root below holds are gone, the new spelling has its own event. Any
        // other (a save naming a listed file otherwise, a rename never recorded, all it held held below): the listed.
        if (!this->forgetSpelling_(path, out)) {
          this->handleLogical_(
            listed,
            resolved,
            LogicalEvent{.isDir = isDir, .linkFile = false, .structural = event.structural, .renamed = false},
            retiring,
            out,
            reconcileDirs
          );
        }
        return;
      }
      if (
        this->members_ && !(isDir ? overrides : this->members_->contains(path)) &&
        !this->treeListsEvent_(path, resolved)
      ) {
        // The stream holds each member folder's whole subtree, yet a member lies directly in its folder: a folder no
        // tree lists, neither a member's folder nor a member, holds none. A file there: as classifiable_ says.
        return;
      }
      if (isDir) {
        reconcileDirs.push_back(path);  // a copy: the caller's buffer is reused by the next event
      } else {
        this->classifyStat_(path, out);
      }
    }

    /** Whether `path`'s last component is spelled so on disk (what a folder listing gives); else `listed` is the path
     *  as listed. True when it cannot be read, which classifying decides. Roots and members keep the caller's
     *  spelling, never asked. */
    static bool spelledOnDisk_(const std::string & path, std::string & listed) {
      struct alignas(4) {
        uint32_t length;
        attrreference_t name;
        char text[NAME_MAX * 3 + 1];
      } attrs;
      struct attrlist want = {};
      want.bitmapcount = ATTR_BIT_MAP_COUNT;
      want.commonattr = ATTR_CMN_NAME;
      if (::getattrlist(path.c_str(), &want, &attrs, sizeof(attrs), FSOPT_NOFOLLOW) != 0) {
        return true;
      }
      const char * name = reinterpret_cast<const char *>(&attrs.name) + attrs.name.attr_dataoffset;
      const size_t leaf = path.find_last_of('/') + 1;
      if (std::strcmp(name, path.c_str() + leaf) == 0) {
        return true;
      }
      listed.assign(path, 0, leaf);
      listed.append(name);
      return false;
    }

    /**
     * Physical prefix → caller's spelling, for roots whose realpath differs.
     *
     * Keyed on the differing *ancestor*, not the root: files-set mode derives one
     * root per parent directory, so a project under a symlinked path would
     * otherwise put hundreds of entries here and pay a scan of all of them on every
     * event. Trimming each pair's shared tail collapses them — 300 roots under one
     * symlinked ancestor dedup to the single `/private/tmp → /tmp` entry — so the
     * scan is normally one strncmp. Appending the untouched remainder keeps the
     * rewrite exact: physPrefix + tail is the real path iff logPrefix + tail is the
     * caller's. An unlinked root overlapping a linked root's physical prefix maps to
     * itself too, so a path both reach is handled under both spellings (handleOne_);
     * an entry another one covers with the same tail gives no other spelling.
     */
    void buildRemap_() {
      this->pathRemap_.clear();
      if (!this->roots_) {
        return;
      }
      std::vector<const std::string *> unlinked;  // roots that are their own physical path
      for (size_t i = 0; i < this->roots_->size(); ++i) {
        const std::string & root = (*this->roots_)[i];
        const std::string & phys = this->rootReal_[i];
        if (phys.empty()) {
          continue;  // missing
        }
        if (phys == root) {
          unlinked.push_back(&root);  // not symlinked — the overwhelmingly common case
          continue;
        }
        size_t physPos = phys.size();
        size_t rootPos = root.size();
        while (physPos > 0 && rootPos > 0 && phys[physPos - 1] == root[rootPos - 1]) {
          --physPos;
          --rootPos;
        }
        // Re-extend both by the same matched run to land on a '/', so the boundary
        // test in watch_path_under cannot reject a prefix that stopped mid-segment.
        while (physPos < phys.size() && phys[physPos] != '/') {
          ++physPos;
          ++rootPos;
        }
        this->pathRemap_.emplace_back(phys.substr(0, physPos), root.substr(0, rootPos));
      }
      const size_t linked = this->pathRemap_.size();
      for (const std::string * root : unlinked) {
        for (size_t k = 0; k < linked; ++k) {
          const std::string & phys = this->pathRemap_[k].first;
          if (watch_root_covers(phys, *root) || watch_root_covers(*root, phys)) {
            this->pathRemap_.emplace_back(*root, *root);  // a path a link root also reaches keeps this spelling too
            break;
          }
        }
      }
      std::ranges::sort(this->pathRemap_);  // a covering entry before the ones it covers
      size_t kept = 0;
      for (size_t i = 0; i < this->pathRemap_.size(); ++i) {
        const auto & remap = this->pathRemap_[i];
        bool same = false;
        for (size_t k = 0; k < kept && !same; ++k) {
          const auto & other = this->pathRemap_[k];
          same = watch_path_under(remap.first.c_str(), other.first) && remap.second.starts_with(other.second) &&
            remap.first.size() - other.first.size() == remap.second.size() - other.second.size() &&
            remap.first.compare(
              other.first.size(), std::string::npos, remap.second, other.second.size(), std::string::npos
            ) == 0;
        }
        if (!same) {
          if (kept != i) {
            this->pathRemap_[kept] = std::move(this->pathRemap_[i]);
          }
          ++kept;
        }
      }
      this->pathRemap_.resize(kept);
    }

    /** Stream the roots, the followed targets beyond them and the cookie directory, as `stream_`; a switch
     *  scans after this. */
    void buildStream_() {
      if (!this->roots_ || this->roots_->empty()) {
        return;  // nothing to stream
      }

      CFMutableArrayRef cfPaths = CFArrayCreateMutable(nullptr, 0, &kCFTypeArrayCallBacks);
      if (!this->cookieDir_.empty()) {
        CFStringRef cfPath = CFStringCreateWithCString(nullptr, this->cookieDir_.c_str(), kCFStringEncodingUTF8);
        if (cfPath != nullptr) {
          CFArrayAppendValue(cfPaths, cfPath);
          CFRelease(cfPath);
        }
      }
      this->watchedExtra_ = this->wantedExtra_();
      this->crossVolume_ = false;
      struct stat rst;
      for (const std::vector<std::string> * paths : {this->roots_.get(), &std::as_const(this->watchedExtra_)}) {
        for (const auto & path : *paths) {
          CFStringRef cfPath = CFStringCreateWithCString(nullptr, path.c_str(), kCFStringEncodingUTF8);
          if (cfPath != nullptr) {
            CFArrayAppendValue(cfPaths, cfPath);
            CFRelease(cfPath);
          }
          if (!this->crossVolume_ && ::stat(path.c_str(), &rst) == 0 && rst.st_dev != this->cookieDev_) {
            this->crossVolume_ = true;
          }
        }
      }

      this->excluded_ = this->wantedExclusions_();

      FSEventStreamContext ctx{};
      this->tag_ = std::make_unique<StreamTag>(StreamTag{.self = this, .number = ++this->streams_});
      ctx.info = this->tag_.get();
      this->stream_ = FSEventStreamCreate(
        nullptr,
        &callback_,
        &ctx,
        cfPaths,
        kFSEventStreamEventIdSinceNow,
        0.0,  // latency; the core debounce coalesces
        kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer
      );
      CFRelease(cfPaths);

      if (this->stream_ == nullptr) {
        this->w_->reportError("fast-fs-hash: FSEventStreamCreate failed");
        this->w_->requestFallback();  // nothing watched: polling takes over from the baseline
        return;
      }
      if (!this->excluded_.empty()) {
        CFMutableArrayRef cfExcluded = CFArrayCreateMutable(nullptr, 0, &kCFTypeArrayCallBacks);
        for (const auto & path : this->excluded_) {
          CFStringRef cfPath = CFStringCreateWithCString(nullptr, path.c_str(), kCFStringEncodingUTF8);
          if (cfPath != nullptr) {
            CFArrayAppendValue(cfExcluded, cfPath);
            CFRelease(cfPath);
          }
        }
        FSEventStreamSetExclusionPaths(this->stream_, cfExcluded);  // refused: the callback still filters them
        CFRelease(cfExcluded);
      }
      FSEventStreamSetDispatchQueue(this->stream_, this->delivery_);
      if (FSEventStreamStart(this->stream_) == 0U) {
        this->w_->reportError("fast-fs-hash: FSEventStreamStart failed");
        this->w_->requestFallback();  // nothing watched: polling takes over from the baseline
        FSEventStreamInvalidate(this->stream_);
        FSEventStreamRelease(this->stream_);
        this->stream_ = nullptr;  // a barrier then meets at once: nothing is watched
      }
    }

    /** Stops `stream` on delivery_: FSEvents does not say that a callback under way on another queue has ended when a
     *  stop returns. Under work_, on which delivery_ never waits. */
    void stop_(FSEventStreamRef stream) {
      if (this->inline_) [[unlikely]] {
        stopHere_(stream);  // on delivery_ already
      } else {
        dispatch_sync_f(this->delivery_, stream, &stopHere_);
      }
    }

    static void stopHere_(void * ref) {
      auto * const stream = static_cast<FSEventStreamRef>(ref);
      FSEventStreamStop(stream);
      FSEventStreamInvalidate(stream);
      FSEventStreamRelease(stream);
    }

    /** Stop every stream on the queue, so no callback runs after; then wait out the take one may have asked meanwhile.
     */
    void teardownStream_() {
      dispatch_sync_f(this->queue_, this, &teardown_cb_);
      dispatch_sync_f(this->queue_, nullptr, [](void *) {
      });
    }

    static void teardown_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      const QueueWork work(self);
      self->stopped_ = true;  // no later block reaches the core
      if (self->stallTimer_ != nullptr) {
        dispatch_source_cancel(self->stallTimer_);
      }
      self->stopRetiring_();
      if (self->stream_ != nullptr) {
        self->stop_(self->stream_);
        self->stream_ = nullptr;
      }
    }

    struct SwitchCall {
      FSEventsBackend * self;
      const std::vector<std::string> * moved;  // the roots a presence change moved, or null
      bool newStream;  // out: the stream was replaced (or, with nothing to watch, stopped)
      bool retiring;  // out: an older stream still runs beside the new one
    };

    /** On queue_, the streams' callbacks copying meanwhile. After a new stream, the removal of a cookie written
     *  after it started retires the older one and re-asks an outstanding barrier the new stream never saw (met at
     *  once with nothing watched). */
    void switch_(const std::vector<std::string> * moved) {
      SwitchCall call{.self = this, .moved = moved, .newStream = false, .retiring = false};
      dispatch_sync_f(this->queue_, &call, &switchAlone_cb_);  // after the copies waiting: they are still told
      if (call.newStream && (call.retiring || this->w_->barrierOutstanding() != 0)) {
        this->requestBarrier(this->w_->barrierAsked());
      }
    }

    static void switchAlone_cb_(void * ctx) {
      const QueueWork work(static_cast<SwitchCall *>(ctx)->self);
      switch_cb_(ctx);
    }

    /** Under work_, which checkResolutions_ holds already. */
    static void switch_cb_(void * ctx) {
      auto * call = static_cast<SwitchCall *>(ctx);
      FSEventsBackend * self = call->self;
      // What the running stream watches; none at start.
      WatchBaseline old{.known = {}, .roots = self->roots_, .members = self->members_, .treeRoots = self->treeRoots_};
      self->refreshConfig_();
      self->excludeCookieBase_();
      const bool started = old.roots != nullptr;
      if (!started) {
        self->readMounts_(nullptr);  // the baseline walk sees these: a later change is rescanned at a barrier
      }
      const bool presenceRewalk = (call->moved != nullptr) && self->members_;  // members listed: every root re-walked
      // A presence move in tree mode needs a new stream only where a root now resolves elsewhere.
      const bool newStream = !started || presenceRewalk || !self->roots_ || *old.roots != *self->roots_ ||
        ((call->moved != nullptr) && self->realMoved_(*call->moved));
      std::vector<std::string> memberAdded;  // files mode: the member links new or re-pointed
      bool memberLinksMoved = false;
      if (self->members_) {
        // Before a new stream: it streams their targets. Files mode before: only the members added are read (a kept
        // member's re-point is its own event).
        const std::unordered_set<std::string> * kept = old.members && !presenceRewalk ? old.members.get() : nullptr;
        memberLinksMoved = self->takeMemberLinks_(memberAdded, [kept](const std::string & member) {
          return !kept || !kept->contains(member);
        });
      } else if (!self->follow_) {
        self->setFollowed_({});
      }
      if (call->moved != nullptr) {
        for (const std::string & root : *call->moved) {
          self->noteReplaced_(root);  // one this switch walks is found walked
        }
      }
      std::vector<std::string> oldReal;
      if (newStream) {
        oldReal = std::move(self->rootReal_);
        self->resolveRoots_(presenceRewalk ? nullptr : old.roots.get(), oldReal);
        self->restream_();
      }
      // After the new stream started: a write during the scan is in it, or an event classified after it.
      std::vector<RawEvent> out;
      WalkLinks links;
      WalkLinks * walkLinks = self->followsLinks_() ? &links : nullptr;
      bool rewalked = true;
      std::vector<std::string> unitsWalked;  // followSymlinks, trees alone: the changed units, their links replaced
      bool unitsOnly = false;
      if (!started) {
        self->baselineKnown_(walkLinks);
        self->racy_->keepAll(self->known_);
        self->w_->reportStart(
          self->known_, self->treeRoots_, self->members_
        );  // on the queue owning known_, before the stream's events are read
      } else if (presenceRewalk || self->mixedChange_(old)) {
        old.known = std::move(self->known_);
        self->baselineKnown_(walkLinks);
        self->diffKept_(old, out);
      } else if (self->members_) {
        self->rediffMembers_(*old.members);
        rewalked = false;
      } else {
        if (newStream) {
          unitsWalked = self->rediffUnits_(old.roots, oldReal, out, nullptr, walkLinks);
          std::ranges::sort(unitsWalked);  // refollow_ reads them in string order
          unitsOnly = walkLinks != nullptr;
        }
        rewalked = false;
      }
      std::vector<std::string> added;
      const bool restreamed =
        ((rewalked || unitsOnly) && (walkLinks != nullptr) &&
         self->refollow_(unitsOnly ? &unitsWalked : nullptr, links, added) && self->followTargets_(added, out)) ||
        (memberLinksMoved && !newStream && self->followTargets_(memberAdded, out));
      self->pushEvents_(out);
      call->newStream = newStream || restreamed;  // switch_ asks the cookie retiring the stream replaced
      call->retiring = !self->retiring_.empty();
    }

    /** Whether a root of `moved` resolves elsewhere than its `rootReal_` (the roots unchanged). */
    bool realMoved_(const std::vector<std::string> & moved) const {
      std::string real;
      for (size_t i = 0; i < this->roots_->size(); ++i) {
        const std::string & root = (*this->roots_)[i];
        if (std::ranges::find(moved, root) != moved.end()) {
          watch_realpath(root.c_str(), real);
          if (this->rootReal_[i] != real) {
            return true;
          }
        }
      }
      return false;
    }

    /** The physical folders fseventsd drops (at most 8, existing first): what absolute `ignore` paths and final rules
     *  ignore as file and folder under every root reaching it, holding no streamed path (a listed file's folder is a
     *  root). One that is a link, or behind one, is left out, as fseventsd resolves each path when the stream is made
     * and never again. None with followSymlinks: a followed link may spell a path there otherwise. */
    std::vector<std::string> wantedExclusions_() const {
      std::vector<std::string> wanted;
      const IgnoreSet * ign = this->ignore_.get();
      if (ign == nullptr || this->follow_ || !this->roots_ || !this->treeRoots_) {
        return wanted;
      }
      const std::vector<std::string> & roots = *this->roots_;
      std::vector<std::string> candidates;
      for (size_t i = 0; i < roots.size() && i < this->rootReal_.size(); ++i) {
        const std::string & real = this->rootReal_[i];
        if (real.empty()) {
          continue;  // missing
        }
        const std::string & root = roots[i];
        const std::string_view realBase(real.data(), real.back() == '/' ? real.size() - 1 : real.size());
        const size_t rootLen = root.back() == '/' ? root.size() - 1 : root.size();
        for (const std::string & prefix : ign->prefixes) {
          if (prefix.size() > root.size() && watch_root_covers(root, prefix)) {
            candidates.emplace_back(realBase).append(prefix, rootLen);
          }
        }
        for (const IgnorePattern & pattern : ign->finalRules.patterns) {
          if (!pattern.negated && (pattern.kind == IgnoreKind::Literal || pattern.kind == IgnoreKind::PathSuffix)) {
            candidates.emplace_back(realBase).append(1, '/').append(pattern.glob);
          }
        }
      }
      if (candidates.empty()) {
        return wanted;
      }
      IgnoreSet fixed;  // what nothing re-includes: git's files, ignoreRules and the defaults change or yield
      fixed.prefixes = ign->prefixes;
      fixed.finalRules = ign->finalRules;
      IgnoreBases bases;
      std::vector<GitFrame> frames;
      const auto fixedIgnored = [&](const std::string & path) {
        watch_ignore_bases(*this->treeRoots_, path.c_str(), path.size(), bases);
        return watch_path_ignored(
                 fixed, path.c_str(), path.size(), bases.at.data(), bases.at.size(), bases.isRoot, false, frames
               ) &&
          watch_path_ignored(
                 fixed, path.c_str(), path.size(), bases.at.data(), bases.at.size(), bases.isRoot, true, frames
          );
      };
      std::vector<std::string> absent;
      std::string physical;
      for (const std::string & excluded : candidates) {
        bool safe = std::ranges::find(wanted, excluded) == wanted.end() &&
          std::ranges::find(absent, excluded) == absent.end() &&
          (this->cookieDir_.empty() || !watch_root_covers(excluded, this->cookieDir_));
        for (size_t j = 0; safe && j < roots.size() && j < this->rootReal_.size(); ++j) {
          const std::string & real = this->rootReal_[j];
          if (real.empty()) {
            continue;
          }
          if (watch_root_covers(excluded, real)) {
            safe = false;  // a root streams at or under it
          } else if (watch_root_covers(real, excluded)) {
            // The spelling this root gives the folder must be ignored too.
            const std::string & root = roots[j];
            const size_t rootLen = root.back() == '/' ? root.size() - 1 : root.size();
            const size_t realLen = real.back() == '/' ? real.size() - 1 : real.size();
            safe = fixedIgnored(root.substr(0, rootLen) + excluded.substr(realLen));
          }
        }
        if (safe && !watch_realpath(excluded.c_str(), physical)) {
          absent.push_back(excluded);
        } else if (safe && physical == excluded) {
          wanted.push_back(excluded);
        }
      }
      for (std::string & excluded : absent) {
        wanted.push_back(std::move(excluded));
      }
      if (wanted.size() > MAX_EXCLUSIONS) {
        wanted.resize(MAX_EXCLUSIONS);
      }
      return wanted;
    }

    struct RetiringStream {
      FSEventStreamRef stream;
      std::unique_ptr<StreamTag> tag;
      uint64_t retireAt;  // the cookie number from which a removal it reports retires it
    };

    static constexpr size_t PENDING_MAX = size_t{16}
      << 20;  // 10 s of 10,000 events a second, 60 times the longest walk
    static constexpr size_t KEPT_BYTES = size_t{64} << 10;  // of a Pending between bursts
    dispatch_queue_t queue_ = nullptr;
    static constexpr size_t INLINE_MAX = 1024;  // events classified on delivery_ at once: some 10 ms
    dispatch_queue_t delivery_ = nullptr;  // the streams': only tries work_, so no walk holds it
    std::mutex work_;  // the backend's state but pending_: each block of queue_, or a callback that found it free
    std::atomic<int> workWaits_{0};  // blocks of queue_ waiting for work_
    bool inline_ = false;  // work_ is a callback's, on delivery_
    std::mutex pendingMutex_;  // the two below; taken under work_ or alone
    Pending pending_;
    bool takeAsked_ = false;  // a take_cb_ is queued, for the copies in pending_; cleared under work_ too
    Pending taken_;  // the copies being classified, empty between takes (work_)
    size_t pendingMax_ = PENDING_MAX;  // bytes, past which the copies count as dropped
    std::unique_ptr<StreamTag> tag_;  // stream_'s (work_)
    uint64_t streams_ = 0;  // made so far (work_)
    FSEventStreamRef stream_ = nullptr;  // the current stream (work_)
    bool stopped_ = false;  // the teardown ran (work_)
    std::vector<RetiringStream> retiring_;  // older streams still delivering (work_)
    uint64_t seenSeq_ = 0;  // the highest cookie the current stream reported removed, met once none retires (work_)
    static constexpr size_t MAX_EXCLUSIONS = 8;  // FSEventStreamSetExclusionPaths refuses more
    std::vector<std::string> excluded_;  // the current stream's exclusion paths (work_)
    std::vector<std::pair<std::string, std::string>> pathRemap_;  // physical prefix → caller's root
    WatchWalkedIds walkedRoots_;  // each root's identity as last walked, else its rootReal_'s lstat at the resolve
    std::unordered_map<std::string, WatchPlace> foldersAbove_;  // by real path, as of the last root check (work_)
    std::vector<std::string> replacedRoots_;  // replaced at their real path, for walkReplaced_ (work_)
    std::vector<std::string> renamedRoots_;  // roots a stream saw renamed at their real path, case included (work_)
    bool checkEveryRoot_ = false;  // a dropped batch may have held a root's rename: the next check takes all (work_)
    std::string cookieDir_;  // this backend's barrier directory, physical; empty when none
    std::string cookieBase_;  // its parent as $TMPDIR spells it, and physical
    std::string cookieBasePhys_;
    dev_t cookieDev_ = 0;  // the cookie directory's volume
    bool crossVolume_ = false;  // a streamed path (root or followed target) lies on another volume than the cookie dir
    static constexpr uint64_t UNANSWERED = UINT64_MAX;  // barriers count from 1; 0 is none asked yet
    uint64_t answeredSeq_ = UNANSWERED;  // the last barrier answered for this stream, by cookie or rescan (work_)
    std::atomic<uint64_t> cookieNames_{0};  // the `-<n>` suffix of a cookie name (loop thread and queue)
    uint64_t cookieSeq_ = 0;  // the highest barrier a cookie was written for (work_)
    uint64_t metSeq_ = 0;  // the highest barrier this backend met (work_)
    uint64_t stallMs_ = 10000;  // a cookie normally arrives in milliseconds; FAST_FS_HASH_FSEVENTS_STALL_MS sets it
    uint64_t stallAt_ = 0;  // CLOCK_UPTIME_RAW ns the armed stall is due (work_)
    bool stallArmed_ = false;  // stallTimer_ runs: a barrier waits on a cookie (work_)
    bool stalled_ = false;  // a stall fired and no cookie came since: barriers are answered by rescan (work_)
    static constexpr uint64_t MAX_RESTREAM_BACKOFF_MS = 300000;
    uint64_t restreamBackoffMs_ = 0;  // the wait after the last stall's restream; 0 once a cookie arrives (work_)
    uint64_t nextRestreamMs_ = 0;  // CLOCK_UPTIME_RAW ms before which a stall keeps the stream (work_)
    dispatch_source_t stallTimer_ = nullptr;
    // `known_` (from SnapshotBackendBase) is written under work_, or on the loop
    // thread once the stream is stopped (the swap to poll).
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
