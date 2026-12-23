#ifndef _FAST_FS_HASH_WATCH_LOOP_FD_BACKEND_H
#define _FAST_FS_HASH_WATCH_LOOP_FD_BACKEND_H

/**
 * The backends whose OS queue is one fd read on the libuv loop thread (kqueue, inotify): start, the uv_poll on the
 * fd, barriers by draining it, retargets and teardown. A backend opens the fd, drains it, and makes its watches.
 */

#ifndef _WIN32

#  include "watch/backends/SnapshotBackendBase.h"

#  include <unistd.h>

#  include <string>
#  include <unordered_set>
#  include <vector>

namespace fast_fs_hash {

  class LoopFdBackend : public SnapshotBackendBase {
   public:
    explicit LoopFdBackend(Watcher * watcher) noexcept : SnapshotBackendBase(watcher) {}

    ~LoopFdBackend() override {
      if (this->fd_ >= 0) {
        ::close(this->fd_);
        this->fd_ = -1;
      }
    }

    void start() override {
      this->heardAtMs_ = uv_hrtime() / 1000000;  // on a pool thread: the loop's clock, not its time. A write before the
                                                 // walk reads a file is in its stat
      this->fd_ = this->openFd_();
      if (this->fd_ < 0) {  // nothing to watch with: polling takes over
        this->refreshConfig_();
        this->baselineKnown_();  // the poll taking over starts from it
        this->w_->reportStart(this->known_, this->treeRoots_, this->members_);
        this->w_->requestFallback();
        return;
      }
#  ifdef __linux__
      this->readMounts_(nullptr);  // the baseline walk sees these: a later change is rescanned at a barrier
#  endif
      this->rearm_();  // silent baseline: the watches' events queue in fd_ until started()
      this->w_->reportStart(this->known_, this->treeRoots_, this->members_);
    }

    void started() override {
      if (this->fd_ < 0) {
        return;
      }
      uv_poll_init(this->w_->loop(), &this->poll_, this->fd_);
      this->poll_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->poll_));  // keepalive is the core's deliverAsync_
      uv_poll_start(&this->poll_, UV_READABLE, poll_cb_);
      this->polling_ = true;
    }

    /** Events queued for the old watches, read while the old targets still judge them. */
    void drainForTargetChange() override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->read_(out);
        this->ingestSoon_(out);
      }
    }

    bool knows(const std::string & path) override { return this->known_.contains(path); }

    void onTargetsChanged() override { this->retarget_(nullptr); }

    void onMembersChanged() override { this->retarget_(nullptr); }

    /** A root moved (its kind or inode): a watch follows its inode, so one may watch a folder no longer at its path,
     *  with no event on it: they are made again (covering a target change made in the same call). */
    void onPresenceChanged(const std::vector<std::string> & moved, bool /*targetsChanged*/) override {
      this->retarget_(&moved);
    }

    bool beginStop() override {
      if (this->polling_) {
        uv_poll_stop(&this->poll_);
        this->polling_ = false;
      }
      return true;  // synchronous; fd_ closed in the destructor, once the poll handle has closed
    }

    /** The events still queued are dropped: a write since the last read of them shows in its stat to the poll's first
     *  scan, but for a racy file whose tick is open past that read, or that no event reaches (unsure_). No core call:
     *  the core holds no backend meanwhile. */
    WatchBaseline handOver() override {
      // Before beginStop, which may drop the watches.
      std::vector<std::string> unsure = this->unsure_(this->heardTo_());
      this->beginStop();
      WatchBaseline baseline = this->takeBaseline();
      baseline.unsure = std::move(unsure);
      return baseline;
    }

    int handleCount() const override { return this->fd_ >= 0 ? 1 : 0; }

    void closeHandles() override {
      if (this->fd_ >= 0) {
        uv_close(reinterpret_cast<uv_handle_t *>(&this->poll_), handle_closed_);
      }
    }

    /** The kernel queues an event before the syscall that caused it returns: draining the fd now takes every change
     *  made before the call. A mount tells inotify nothing: the mount table's change is asked of it on Linux. */
    void requestBarrier(uint64_t seq) override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->read_(out);
#  ifdef __linux__
        this->rescanCrossings_(out);
#  endif
        this->ingestSoon_(out);
      }
      this->w_->barrierMet(seq, this);
    }

    /** The rule files no tree event reaches checked (checkRuleFiles_); a dangling link whose folder is still watched
     *  and that resolves now is watched, its files classified; one no longer a link there is forgotten. */
    void checkResolutions(bool /*barrier*/) override {
      this->checkRuleFiles_();
      std::vector<RawEvent> out;
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        const std::string & link = *it;
        const size_t slash = watch_parent_folder_len(link);
        if (slash == 0 || !this->watchesFolder_(link.substr(0, slash)) || !this->followedLink_(link)) {
          it = this->dangling_.erase(it);
        } else if (watch_resolves(link.c_str())) {
          const std::string path = link;
          it = this->dangling_.erase(it);
          this->watchResolved_(path, out);  // may note dangling links under it: a set insert keeps `it` valid
        } else {
          ++it;
        }
      }
      this->rewalkKeptRoots_(out);
      this->ingestSoon_(out);
    }

   protected:
    /** The OS queue's fd, or -1 with its failure reported. */
    virtual int openFd_() = 0;

    /** Every queued event read and classified into `out`. */
    virtual void drain_(std::vector<RawEvent> & out) = 0;

    /** Whether folder `dir` is watched. */
    virtual bool watchesFolder_(const std::string & dir) const = 0;

    /** `path`, a followed link resolving now, watched and its files classified into `out`. */
    virtual void watchResolved_(const std::string & path, std::vector<RawEvent> & out) = 0;

    /** Every watch made again for the current config, silently. */
    virtual void rearm_() = 0;

    /** Files mode: the watches of removed members and roots dropped, added ones made and baselined silently. */
    virtual void retargetMembers_(
      const std::vector<std::string> & oldRoots, const std::unordered_set<std::string> & oldMembers
    ) = 0;

    int fd_ = -1;

   private:
    /** Trees alone re-walk the changed walk units (rediffUnits_), the `moved` roots' too; files alone the changed
     *  members and roots (retargetMembers_); files at a presence move, followSymlinks with trees alone and a mixed
     *  change (mixedChange_) every watch. What changed after the drain, under paths both sets watch, is diffed. */
    void retarget_(const std::vector<std::string> * moved) {
      if (this->fd_ < 0) {
        return;
      }
      WatchBaseline old = this->takeBaseline();
      const std::vector<std::string> oldReal = std::move(this->rootReal_);
      this->refreshConfig_();
      std::vector<RawEvent> out;
      const bool mixed = this->mixedChange_(old);
      if (moved == nullptr && !mixed && this->members_) {
        this->known_ = std::move(old.known);
        this->retargetMembers_(*old.roots, *old.members);
      } else if (!mixed && !this->members_ && !this->follow_) {
        this->known_ = std::move(old.known);
        this->resolveRootReal_();
        this->rediffUnits_(old.roots, oldReal, out, moved);
      } else {
        this->retargetGit_();
        this->rearm_();
        this->diffKept_(old, out);
      }
      this->ingestSoon_(out);
    }

    static void poll_cb_(uv_poll_t * handle, int status, int /*events*/) {
      auto * self = static_cast<LoopFdBackend *>(handle->data);
      if (status < 0) {
        self->reportWatchFailure_(-status, "uv_poll", {});  // the fd can no longer be read: polling takes over
        self->w_->requestFallback();
        return;
      }
      std::vector<RawEvent> out;
      self->read_(out);
      self->ingest_(out);
    }

    /** fd_'s queued events into `out`, the loop's time noted (heardAtMs_). */
    void read_(std::vector<RawEvent> & out) {
      this->heardAtMs_ = uv_now(this->w_->loop());
      this->drain_(out);
    }

    /** heardAtMs_ on the wall clock. Loop time lags uv_hrtime, so it is at or before the read: the unsure set errs
     *  larger, never missing a racy file. */
    uint64_t heardTo_() const {
      const uint64_t mono = uv_hrtime();
      const uint64_t elapsed = mono - std::min<uint64_t>(mono, this->heardAtMs_ * 1000000ULL);
      const uint64_t now = fsh_clock_ns();
      return this->heardAtMs_ == 0 || elapsed >= now ? 0 : now - elapsed;
    }

    /** Close cb for `poll_` (`.data` == this backend); recovers the Watcher. */
    static void handle_closed_(uv_handle_t * handle) {
      auto * self = static_cast<LoopFdBackend *>(handle->data);
      self->w_->onHandleClosed(self);
    }

    uv_poll_t poll_{};
    bool polling_ = false;
    uint64_t heardAtMs_ = 0;  // uv_now at the last read of fd_'s events (or the start): every write before is known
  };

}  // namespace fast_fs_hash

#endif  // !_WIN32

#endif  // _FAST_FS_HASH_WATCH_LOOP_FD_BACKEND_H
