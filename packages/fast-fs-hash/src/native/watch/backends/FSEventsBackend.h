#ifndef _FAST_FS_HASH_WATCH_FSEVENTS_BACKEND_H
#define _FAST_FS_HASH_WATCH_FSEVENTS_BACKEND_H

/**
 * macOS FSEvents backend.
 *
 * Schedules an FSEventStream (file-level events) on a serial GCD dispatch
 * queue — GCD owns the thread, not us (no hand-run CFRunLoop, no pool thread
 * parked). The stream callback runs on the GCD queue, classifies each changed
 * file (create/update/delete) against a lightweight existence set, applies the
 * ignore filter, and hands the batch to the core via
 * `pushEventsFromBackendThread()` (lock-guarded inbox + uv_async). The core's
 * membership filter + debounce do the rest.
 *
 * Start and every target or presence change switch inside one block on the queue: a
 * new stream starts beside the running one, which retires once it reports a cookie
 * written after the new one started; then only what changed is scanned (an added or
 * moved root's tree, an added member), so a write is in the scan or in a stream. A
 * stream is stopped, invalidated and released only on the queue, so no callback
 * runs beside a switch or after teardown — no mutex needed. With followSymlinks the
 * stream also watches each followed link's target; a scan finding that set
 * changed switches the stream the same way, on the queue. A link with no target cannot be
 * streamed: checkResolutions walks it once it resolves.
 */

#include "SnapshotBackendBase.h"  // known_ + classifyFile_ / baselineKnown_ / rescanAllAndDiff_

#ifdef __APPLE__

#  include <CoreServices/CoreServices.h>  // IWYU pragma: keep (the framework umbrella)
#  include <dirent.h>
#  include <dispatch/dispatch.h>
#  include <fcntl.h>
#  include <map>
#  include <signal.h>
#  include <sys/attr.h>
#  include <sys/stat.h>
#  include <unistd.h>

#  include <algorithm>
#  include <atomic>
#  include <cerrno>
#  include <climits>  // IWYU pragma: keep (PATH_MAX)
#  include <cstdlib>
#  include <cstring>
#  include <memory>
#  include <string>
#  include <unordered_map>
#  include <unordered_set>
#  include <utility>
#  include <vector>

namespace fast_fs_hash {

  class FSEventsBackend final : public SnapshotBackendBase {
   public:
    explicit FSEventsBackend(Watcher * w) noexcept : SnapshotBackendBase(w) {
      this->queue_ = dispatch_queue_create("fast_fs_hash.fsevents", DISPATCH_QUEUE_SERIAL);
    }

    ~FSEventsBackend() override {
      this->teardownStream_();
      if (!this->cookieDir_.empty()) {
        fsevents_remove_dir_(this->cookieDir_);
      }
      if (this->queue_) {
        dispatch_release(this->queue_);
        this->queue_ = nullptr;
      }
    }

    /** The stream starts, then the walk, on the queue; no barrier is asked of the backend before started(). */
    void start() override {
      this->makeCookieDir_();
      SwitchCall call{this, nullptr, false, false};
      dispatch_sync_f(this->queue_, &call, &switch_cb_);
    }

    /** Kept roots keep their baseline: only an added, removed or moved root's tree is rescanned and
     *  diffed (every tree with followSymlinks). */
    void onTargetsChanged() override { this->switch_(nullptr); }

    /** The stream stays: added members are baselined, removed ones forgotten. */
    void onMembersChanged() override { this->switch_(nullptr); }

    /** The stream follows paths: a root replaced in place needs nothing. One whose realpath moved (removed,
     *  created, a link retargeted) streams under its new physical path, its tree rescanned and diffed (every
     *  tree with followSymlinks); in files mode every member root is re-walked. */
    void onPresenceChanged(const std::vector<std::string> & moved, bool /*targetsChanged*/) override {
      this->switch_(&moved);
    }

    /** A cookie file in the folder only this backend's streams watch: one stream's events arrive in order,
     *  so its event follows every change made before it; met once the current stream passed it and every
     *  older one retired. A root on another volume has no proven order against it: a rescan answers instead.
     *  Decided on the queue, which owns the streams: a callback may replace them. */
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
    static constexpr FSEventStreamEventFlags DROP_FLAGS =
      kFSEventStreamEventFlagMustScanSubDirs | kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped;

    static void callback_(
      ConstFSEventStreamRef stream,
      void * info,
      size_t numEvents,
      void * eventPaths,
      const FSEventStreamEventFlags flags[],
      const FSEventStreamEventId[]
    ) {
      auto * self = static_cast<FSEventsBackend *>(info);
      auto ** paths = static_cast<char **>(eventPaths);
      const bool current = stream == self->stream_;
      uint64_t retireAt = 0;  // a retiring stream's: the first cookie number that retires it
      if (!current) {
        const auto r = std::find_if(self->retiring_.begin(), self->retiring_.end(), [&](const RetiringStream & s) {
          return s.stream == stream;
        });
        if (r == self->retiring_.end()) {
          return;  // stopped earlier in this queue's run
        }
        retireAt = r->retireAt;
      }
      bool dropped = false;
      for (size_t i = 0; i < numEvents && !dropped; ++i) {
        dropped = (flags[i] & DROP_FLAGS) != 0;
      }
      std::vector<RawEvent> out;
      out.reserve(dropped ? 0 : numEvents);
      std::vector<std::string> reconcileDirs;
      std::string scratch;  // one warm path buffer for the whole batch
      const std::string & cookieDir = self->cookieDir_;
      const size_t cookieLen = cookieDir.size();
      const std::string & cookieBase = self->cookieBasePhys_;
      uint64_t met = 0;
      bool retired = false;
      for (size_t i = 0; i < numEvents && !retired; ++i) {
        const char * p = paths[i];
        if (
          cookieLen != 0 && ::strncmp(p, cookieDir.c_str(), cookieLen) == 0 && (p[cookieLen] == '/' || p[cookieLen] == '\0')
        ) {
          char * end = nullptr;
          const uint64_t seq = p[cookieLen] == '/' ? std::strtoull(p + cookieLen + 1, &end, 10) : 0;
          if (end && *end == '-') {  // `<seq>-<n>`: anything else in the folder is not a cookie
            ::unlink(p);
            met = seq > met ? seq : met;
            // What follows the cookie, the newer stream holds: a retiring stream stops at it.
            retired = !current && std::strtoull(end + 1, nullptr, 10) >= retireAt;
          }
        } else if (!dropped && (cookieBase.empty() || !fsevents_under_(p, cookieBase))) {  // others' cookies too
          self->handleOne_(p, flags[i], !current, out, reconcileDirs, scratch);
          if (current && (flags[i] & kFSEventStreamEventFlagItemRenamed)) [[unlikely]] {
            self->noteRootRenamed_(p);
          }
        }
      }
      if (dropped) {
        // The OS lost events, and a drop names every path of the stream: rescan them all. The rescan
        // stops every retiring stream (this one too) and meets every barrier asked; a root's rename it held is lost
        // too, so the next root check checks every root.
        self->checkEveryRoot_ = true;
        self->rescanAndMeet_(true);
        return;
      }
      if (!reconcileDirs.empty()) {
        // A structural dir change (create/remove/rename) can move a subtree with no
        // per-descendant file events. Rescan+diff just the changed directories to
        // recover the nested create/delete (and any directories: true dir events)
        // instead of re-statting every root. Dedup first so several events on one
        // dir cost a single scan; nested dirs stay harmless (the second scan diffs
        // the already-adopted known_). known_ was updated by the per-file handling
        // above, so this adds no duplicates.
        std::sort(reconcileDirs.begin(), reconcileDirs.end());
        reconcileDirs.erase(std::unique(reconcileDirs.begin(), reconcileDirs.end()), reconcileDirs.end());
        if (self->followsLinks_()) {
          std::vector<std::string> added;
          if (self->rescanFollowing_(reconcileDirs, out, added) && self->followTargets_(added, out)) {
            self->requestBarrier(self->w_->barrierAsked());  // retires the stream replaced; re-asks a barrier
          }
        } else {
          self->rescanSubtreesAndDiff_(reconcileDirs, out);
          if (self->members_ && self->refreshMemberLinks_(reconcileDirs, out)) {  // a member link made, re-pointed or
                                                                                  // removed
            self->requestBarrier(self->w_->barrierAsked());  // retires the stream replaced
          }
        }
      }
      if (!out.empty()) {
        self->w_->pushEventsFromBackendThread(std::move(out));
      }
      if (retired) {
        self->retire_(stream);
      } else if (current && met != 0) {
        self->seenSeq_ = met > self->seenSeq_ ? met : self->seenSeq_;
        if (self->retiring_.empty()) {
          self->w_->barrierMet(self->seenSeq_);
        }
      }
    }

    /** A retiring stream reported its cookie: everything after it the newer stream holds. The
     *  barriers the current stream saw meanwhile are met once no older stream is left. */
    void retire_(ConstFSEventStreamRef stream) {
      for (auto it = this->retiring_.begin(); it != this->retiring_.end(); ++it) {
        if (it->stream == stream) {
          fsevents_stop_(it->stream);
          this->retiring_.erase(it);
          break;
        }
      }
      if (this->retiring_.empty() && this->seenSeq_ != 0) {
        this->w_->barrierMet(this->seenSeq_);
      }
    }

    /** Stop every retiring stream (on the queue): what they could still report is on disk now. */
    void stopRetiring_() {
      for (const auto & r : this->retiring_) {
        fsevents_stop_(r.stream);
      }
      this->retiring_.clear();
    }

    /** Rescan every root on the stream's queue (serialised with the callback) and meet every barrier asked before it
     *  started: their changes are on disk by then. `dropped`: the OS lost events, a member link's re-point too. */
    void rescanAndMeet_(bool dropped) {
      const uint64_t asked = this->w_->barrierAsked();
      this->stopRetiring_();
      std::vector<RawEvent> out;
      bool restreamed = false;
      if (this->followsLinks_()) {
        WalkLinks links;
        this->rescanAllAndDiff_(out, &links);
        std::vector<std::string> added;
        restreamed = this->refollow_(nullptr, links, added) && this->followTargets_(added, out);
      } else {
        this->rescanAllAndDiff_(out);
        if (dropped && this->members_) {
          // A member link re-pointed in the dropped batch: every member link read again, as a presence move does.
          std::vector<std::string> added;
          restreamed = this->takeMemberLinks_(
                         added,
                         [](const std::string &) {
                           return true;
                         }
                       ) &&
            this->followTargets_(added, out);
        }
      }
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));
      }
      if (asked != 0) {
        this->w_->barrierMet(asked);
      }
      if (restreamed) {
        this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced
      }
    }

    /** requestBarrier on the queue, for the highest barrier asked by now: a cookie the current stream will see,
     *  written after that barrier was asked, already covers it and every earlier one. */
    void askBarrier_() {
      const uint64_t seq = this->w_->barrierAsked();
      if (!this->stream_) {
        this->w_->barrierMet(seq);  // nothing is watched
      } else if (seq != this->cookieSeq_) {
        if (!this->crossVolume_ && this->writeCookie_(seq)) {
          this->cookieSeq_ = seq;
        } else {
          this->rescanAndMeet_(false);
        }
      }
    }

    static void barrier_cb_(void * ctx) { static_cast<FSEventsBackend *>(ctx)->askBarrier_(); }

    /** A rename at a root's real path (its folder or file moved, or its name's case changed): the root is checked at the
     *  next root check (the link that keeps its path reaching it may come after this event). A folder above a root
     *  renamed sends no event here: checked at each barrier. */
    void noteRootRenamed_(const char * real) {
      if (!this->roots_) {
        return;
      }
      const size_t len = ::strlen(real);
      for (size_t i = 0; i < this->rootReal_.size() && i < this->roots_->size(); ++i) {
        const std::string & r = this->rootReal_[i];
        if (r.size() == len && std::memcmp(r.data(), real, len) == 0) [[unlikely]] {
          const std::string & root = (*this->roots_)[i];
          if (std::find(this->renamedRoots_.begin(), this->renamedRoots_.end(), root) == this->renamedRoots_.end()) {
            this->renamedRoots_.push_back(root);
          }
        }
      }
    }

    /** On the queue, with the roots' check (every root at a barrier or after a dropped batch, else those a stream saw
     *  renamed; one lstat each): a root whose real path moved is streamed anew, as a presence move would; one replaced
     *  at the same real path only has its node recorded. Then each dangling link that resolves now is followed. */
    void checkResolutions_(bool barrier) {
      const bool every = barrier || this->checkEveryRoot_;
      this->checkEveryRoot_ = false;
      if ((every || !this->renamedRoots_.empty()) && this->roots_ && this->rootRealIds_.size() == this->roots_->size()) {
        std::vector<std::string> moved;
        std::vector<std::string> pending;  // renamed roots not reached by their path yet: checked again next time
        std::string listed;
        struct stat st;
        for (size_t i = 0; i < this->roots_->size(); ++i) {
          const std::string & root = (*this->roots_)[i];
          const auto id = this->rootRealIds_[i];
          const bool renamed =
            std::find(this->renamedRoots_.begin(), this->renamedRoots_.end(), root) != this->renamedRoots_.end();
          if (
            (every || renamed) && id.second != 0 &&
            (::lstat(this->rootReal_[i].c_str(), &st) != 0 || static_cast<uint64_t>(st.st_dev) != id.first ||
             static_cast<uint64_t>(st.st_ino) != id.second ||
             (renamed && !spelledOnDisk_(this->rootReal_[i], listed)))  // its name's case changed: its real path did
          ) [[unlikely]] {
            std::string real;
            if (::stat(root.c_str(), &st) != 0) {
              if (renamed) {
                pending.push_back(root);
              }
            } else if (watch_realpath(root.c_str(), real) && real == this->rootReal_[i]) {
              // Replaced at the same real path: the presence check's; the stream still watches the right path.
              this->rootRealIds_[i] = {static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
            } else {
              moved.push_back(root);
            }
          }
        }
        this->renamedRoots_ = std::move(pending);
        if (!moved.empty()) [[unlikely]] {
          SwitchCall call{this, &moved, false, false};
          switch_cb_(&call);
          if (call.newStream) {
            this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced
          }
        }
      }
      if (this->dangling_.empty() || (!this->followsLinks_() && !this->members_)) {
        return;
      }
      std::vector<std::string> resolved;  // sorted, as dangling_ is
      struct stat st;
      for (const std::string & link : this->dangling_) {
        if (::stat(link.c_str(), &st) == 0) {
          resolved.push_back(link);
        }
      }
      if (resolved.empty()) {
        return;
      }
      std::vector<RawEvent> out;
      std::vector<std::string> added;
      bool restreamed;
      if (this->members_) {
        restreamed = this->refreshMemberLinks_(resolved, out);
        for (const std::string & member : resolved) {
          this->classifyFile_(member, out);  // its target may lie where a stream already watched
        }
      } else {
        restreamed = this->rescanFollowing_(resolved, out, added) && this->followTargets_(added, out);
      }
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));
      }
      if (restreamed) {
        this->requestBarrier(this->w_->barrierAsked());  // retires the stream replaced
      }
    }

    static void resolutions_cb_(void * ctx) { static_cast<FSEventsBackend *>(ctx)->checkResolutions_(false); }
    static void resolutionsAtBarrier_cb_(void * ctx) { static_cast<FSEventsBackend *>(ctx)->checkResolutions_(true); }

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
      const char * t = ::getenv("TMPDIR");
      std::string base = (t && *t) ? t : "/tmp";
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
      if (DIR * d = ::opendir(dir.c_str())) {
        while (const struct dirent * e = ::readdir(d)) {
          if (e->d_name[0] != '.') {
            ::unlink((dir + "/" + e->d_name).c_str());
          }
        }
        ::closedir(d);
      }
      ::rmdir(dir.c_str());
    }

    static void fsevents_sweep_dead_(const std::string & base) {
      DIR * d = ::opendir(base.c_str());
      if (!d) {
        return;
      }
      std::vector<std::string> dead;
      while (const struct dirent * e = ::readdir(d)) {
        const long pid = std::strtol(e->d_name, nullptr, 10);
        if (pid > 0 && pid != ::getpid() && ::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH) {
          dead.push_back(base + "/" + e->d_name);
        }
      }
      ::closedir(d);
      for (const auto & dir : dead) {
        fsevents_remove_dir_(dir);
      }
    }

    /** No watcher's cookies are reported: a root containing `$TMPDIR` ignores the cookie base, in both spellings;
     *  a walk following links never enters it (an event there is dropped before its spellings, in callback_). */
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

    /** Each root's realpath (rootReal_), the spelling map and the followed links' cuts, for the roots in place. */
    void resolveRoots_() {
      this->resolveRootReal_();
      this->rootRealIds_.clear();
      this->rootRealIds_.reserve(this->rootReal_.size());
      struct stat st;
      for (const std::string & real : this->rootReal_) {
        const bool named = !real.empty() && ::lstat(real.c_str(), &st) == 0;
        this->rootRealIds_.emplace_back(
          named ? static_cast<uint64_t>(st.st_dev) : 0, named ? static_cast<uint64_t>(st.st_ino) : 0
        );
      }
      this->buildRemap_();
      this->deriveCuts_();
    }

    /** Tree mode with followSymlinks: the targets of the links the walks follow are streamed too. */
    bool followsLinks_() const { return this->follow_ && !this->members_; }

    /** Rescan `dirs` (sorted; rescanSubtreesAndDiff_) and replace the followed links under them: whether they
     *  changed. */
    bool rescanFollowing_(
      const std::vector<std::string> & dirs, std::vector<RawEvent> & out, std::vector<std::string> & added
    ) {
      WalkLinks links;
      this->rescanSubtreesAndDiff_(dirs, out, &links);
      return this->refollow_(&dirs, links, added);
    }

    /** Replace the followed and dangling links under `dirs` (sorted; every one when null) by `links`, the links the
     *  walks there met, each followed one with its target's realpath: whether the followed set changed; a link new
     *  or re-pointed goes to `added`. */
    bool refollow_(const std::vector<std::string> * dirs, const WalkLinks & links, std::vector<std::string> & added) {
      std::vector<std::pair<std::string, std::string>> next;
      if (dirs) {
        for (const auto & f : this->followed_) {
          if (!under_any_(*dirs, f.first)) {
            next.push_back(f);
          }
        }
        for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
          it = under_any_(*dirs, *it) ? this->dangling_.erase(it) : std::next(it);
        }
      } else {
        this->dangling_.clear();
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

    /** The followed set changed: a running stream whose paths no longer match is replaced, and each link in `added`
     *  whose target only the new stream watches is rescanned after (a write before it started), until the set
     *  holds. Whether the stream was replaced: the caller asks the cookie that retires the old one. */
    bool followTargets_(std::vector<std::string> & added, std::vector<RawEvent> & out) {
      bool restreamed = false;
      while (this->stream_ && this->streamExtra_ != this->wantedExtra_()) {
        const std::vector<std::string> oldExtra = std::move(this->streamExtra_);
        this->restream_();
        restreamed = true;
        std::sort(added.begin(), added.end());
        std::vector<std::string> rescan;  // sorted, outermost: a link's walk covers the links under it
        for (const auto & link : added) {
          if ((rescan.empty() || !watch_root_covers(rescan.back(), link)) && this->newlyStreamed_(link, oldExtra)) {
            rescan.push_back(link);
          }
        }
        if (this->members_) {
          for (const std::string & member : rescan) {
            this->classifyFile_(member, out);  // a member link: its target only the new stream watches
          }
          break;
        }
        std::vector<std::string> again;
        if (rescan.empty() || !this->rescanFollowing_(rescan, out, again)) {
          break;
        }
        added = std::move(again);
      }
      return restreamed;
    }

    /** Files mode: the member links with their targets' realpaths as the followed set (followed, as a root is), one
     *  with no target in dangling_; only the members `reads` names are read, the others keep their entries. Whether
     *  the set changed; a member link new or re-pointed goes to `added`. */
    template <typename Reads>
    bool takeMemberLinks_(std::vector<std::string> & added, const Reads & reads) {
      std::vector<std::pair<std::string, std::string>> next;
      for (const auto & f : this->followed_) {
        if (this->members_->count(f.first) && !reads(f.first)) {
          next.push_back(f);
        }
      }
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        it = this->members_->count(*it) && !reads(*it) ? std::next(it) : this->dangling_.erase(it);
      }
      std::string real;
      struct stat st;
      for (const std::string & member : *this->members_) {
        if (reads(member) && ::lstat(member.c_str(), &st) == 0 && S_ISLNK(st.st_mode)) {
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

    /** Files mode, on the queue: the member links under `paths` (sorted), the members rescanSubtreesAndDiff_ read
     *  there, read again; a changed set restreams (followTargets_). Whether the stream was replaced. */
    bool refreshMemberLinks_(const std::vector<std::string> & paths, std::vector<RawEvent> & out) {
      std::vector<std::string> added;
      const auto reads = [&paths](const std::string & m) {
        return under_any_(paths, m);
      };
      return this->takeMemberLinks_(added, reads) && this->followTargets_(added, out);
    }

    /** Whether followed link `link`'s target lies outside what a stream over the roots and `oldExtra` watched. */
    bool newlyStreamed_(const std::string & link, const std::vector<std::string> & oldExtra) const {
      const auto f =
        std::lower_bound(this->followed_.begin(), this->followed_.end(), std::pair<std::string, std::string>{link, {}});
      if (f == this->followed_.end() || f->first != link) {
        return false;  // dangling or gone: nothing streamed for it
      }
      for (const std::string & real : this->rootReal_) {
        if (!real.empty() && watch_root_covers(real, f->second)) {
          return false;
        }
      }
      return std::find_if(oldExtra.begin(), oldExtra.end(), [&](const std::string & e) {
               return watch_root_covers(e, f->second);
             }) == oldExtra.end();
    }

    /** The followed targets no root's realpath covers, sorted: what the stream watches beyond the roots. */
    std::vector<std::string> wantedExtra_() const {
      std::vector<std::string> extra;
      for (const auto & f : this->followed_) {
        bool covered = false;
        for (size_t i = 0; i < this->rootReal_.size() && !covered; ++i) {
          covered = !this->rootReal_[i].empty() && watch_root_covers(this->rootReal_[i], f.second);
        }
        if (!covered) {
          extra.push_back(f.second);
        }
      }
      std::sort(extra.begin(), extra.end());
      extra.erase(std::unique(extra.begin(), extra.end()), extra.end());
      return extra;
    }

    /** A new stream beside the current one, which retires at a cookie named after the new one started. */
    void restream_() {
      this->cookieSeq_ = NO_COOKIE;  // the new stream never sees a cookie written before it started
      if (this->stream_) {
        this->retiring_.push_back(RetiringStream{this->stream_, 0});
        this->stream_ = nullptr;
      }
      this->buildStream_();
      if (!this->stream_) {
        this->stopRetiring_();  // nothing is watched now
      } else if (!this->retiring_.empty()) {
        this->retiring_.back().retireAt = this->cookieNames_.load();
      }
    }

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
      // Per-child file events cover a folder's content; only a structural change (create/remove/rename) moves a
      // subtree without them, a followed link's too (rescanned as a folder). Other non-file events are skipped.
      constexpr FSEventStreamEventFlags STRUCTURAL =
        kFSEventStreamEventFlagItemCreated | kFSEventStreamEventFlagItemRemoved | kFSEventStreamEventFlagItemRenamed;
      const bool isDir = (flags & kFSEventStreamEventFlagItemIsDir) != 0 ||
        ((this->follow_ || this->members_) && (flags & kFSEventStreamEventFlagItemIsSymlink) != 0);
      if (isDir ? (flags & STRUCTURAL) == 0 : (flags & kFSEventStreamEventFlagItemIsFile) == 0) {
        return;
      }
      const bool renamed = (flags & kFSEventStreamEventFlagItemRenamed) != 0;
      bool followed = false;  // then a root spelling must name a watched path: the target may lie outside every root
      if (!this->followed_.empty()) {
        // The followed links whose target is cpath or a folder above it: a lookup per '/' in cpath.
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
              followed = true;
              scratch.assign(f.first);
              scratch.append(cpath + end);
              this->handleLogical_(scratch, isDir, renamed, retiring, out, reconcileDirs);
            }
          }
        }
      }
      size_t spellings = 0;
      for (const auto & m : this->pathRemap_) {
        spellings += fsevents_under_(cpath, m.first) ? 1 : 0;
      }
      if (spellings == 0) {
        scratch.assign(cpath);
        if (!followed || watch_targets_cover(this->roots_, nullptr, scratch)) {
          this->handleLogical_(scratch, isDir, renamed, retiring, out, reconcileDirs);
        }
        return;
      }
      for (const auto & m : this->pathRemap_) {
        if (fsevents_under_(cpath, m.first)) {
          scratch.assign(m.second);
          scratch.append(cpath + m.first.size());
          if ((spellings == 1 && !followed) || watch_targets_cover(this->roots_, nullptr, scratch)) {
            this->handleLogical_(scratch, isDir, renamed, retiring, out, reconcileDirs);
          }
        }
      }
    }

    /** A structural folder change queues the folder for a scoped post-batch rescan (which also emits its
     *  folder events when opted in); a file is meta-gated against known_, which suppresses no-op modifies
     *  (in-flight events for files that existed at baseline, touch/no-content saves). */
    void handleLogical_(
      const std::string & path,
      bool isDir,
      bool renamed,
      bool retiring,
      std::vector<RawEvent> & out,
      std::vector<std::string> & reconcileDirs
    ) {
      if (this->ignored_(path, isDir) || (retiring && !watch_targets_cover(this->roots_, nullptr, path))) {
        return;
      }
      std::string listed;
      if (renamed && !this->isRoot_(path) && !this->isListedMember_(path) && !spelledOnDisk_(path, listed)) [[unlikely]] {
        // On a case- or normalization-insensitive volume the path stats under a spelling no listing gives. One the
        // backend recorded was renamed away (a case-only rename): it and what is under it are gone, the new spelling
        // has its own event. Any other (a save naming a listed file otherwise, a rename never recorded): the listed.
        if (!this->forgetSpelling_(path, out)) {
          this->handleLogical_(listed, isDir, false, retiring, out, reconcileDirs);
        }
        return;
      }
      if (isDir && this->members_) {
        // Files-set mode streams each derived root's whole subtree, yet a member lies directly in a root:
        // a folder neither a root nor a member holds none, and its rescan would find nothing.
        if (!this->members_->count(path) && !std::binary_search(this->roots_->begin(), this->roots_->end(), path)) {
          return;
        }
      }
      if (isDir) {
        reconcileDirs.push_back(path);  // a copy: the caller's buffer is reused by the next event
      } else {
        this->classifyFile_(path, out);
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

    /** Whether a walk entering followed link `f` reached `cpath`, under its target, through it: not when the way down
     *  passes a folder on the link's own path, a cycle the walk skipped (followCuts_). */
    bool spelledThrough_(const std::pair<std::string, std::string> & f, const char * cpath) const {
      for (auto it = std::lower_bound(
             this->followCuts_.begin(), this->followCuts_.end(), std::pair<std::string, std::string>{f.first, {}}
           );
           it != this->followCuts_.end() && it->first == f.first;
           ++it) {
        if (fsevents_under_(cpath, it->second)) {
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

    /** Each followed link's cuts, from followed_, roots_ and rootReal_ (every writer of those calls it): the realpath of
     *  each folder on the link's own path, from its outermost root down, that lies inside its target. A folder's realpath is
     * its root's, each step down appending a name, or a followed link's target where the step is one: no syscall. */
    void deriveCuts_() {
      this->followCuts_.clear();
      if (!this->roots_ || this->rootReal_.size() != this->roots_->size()) {
        return;  // the roots not resolved yet: resolveRoots_ derives them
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

    static bool fsevents_under_(const char * cpath, const std::string & prefix) noexcept {
      const size_t n = prefix.size();
      return ::strncmp(cpath, prefix.c_str(), n) == 0 && (cpath[n] == '/' || cpath[n] == '\0');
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
        size_t p = phys.size();
        size_t l = root.size();
        while (p > 0 && l > 0 && phys[p - 1] == root[l - 1]) {
          --p;
          --l;
        }
        // Re-extend both by the same matched run to land on a '/', so the boundary
        // test in fsevents_under_ cannot reject a prefix that stopped mid-segment.
        while (p < phys.size() && phys[p] != '/') {
          ++p;
          ++l;
        }
        this->pathRemap_.emplace_back(phys.substr(0, p), root.substr(0, l));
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
      std::sort(this->pathRemap_.begin(), this->pathRemap_.end());  // a covering entry before the ones it covers
      size_t kept = 0;
      for (size_t i = 0; i < this->pathRemap_.size(); ++i) {
        const auto & e = this->pathRemap_[i];
        bool same = false;
        for (size_t k = 0; k < kept && !same; ++k) {
          const auto & c = this->pathRemap_[k];
          same = fsevents_under_(e.first.c_str(), c.first) && e.second.compare(0, c.second.size(), c.second) == 0 &&
            e.first.size() - c.first.size() == e.second.size() - c.second.size() &&
            e.first.compare(c.first.size(), std::string::npos, e.second, c.second.size(), std::string::npos) == 0;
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
        CFStringRef s = CFStringCreateWithCString(nullptr, this->cookieDir_.c_str(), kCFStringEncodingUTF8);
        if (s) {
          CFArrayAppendValue(cfPaths, s);
          CFRelease(s);
        }
      }
      this->streamExtra_ = this->wantedExtra_();
      this->crossVolume_ = false;
      struct stat rst;
      for (const std::vector<std::string> * paths : {this->roots_.get(), &std::as_const(this->streamExtra_)}) {
        for (const auto & path : *paths) {
          CFStringRef s = CFStringCreateWithCString(nullptr, path.c_str(), kCFStringEncodingUTF8);
          if (s) {
            CFArrayAppendValue(cfPaths, s);
            CFRelease(s);
          }
          if (!this->crossVolume_ && ::stat(path.c_str(), &rst) == 0 && rst.st_dev != this->cookieDev_) {
            this->crossVolume_ = true;
          }
        }
      }

      FSEventStreamContext ctx{};
      ctx.info = this;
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

      if (!this->stream_) {
        this->w_->reportError("fast-fs-hash: FSEventStreamCreate failed");
        this->w_->requestFallback();  // nothing watched: polling takes over from the baseline
        return;
      }
      FSEventStreamSetDispatchQueue(this->stream_, this->queue_);
      if (!FSEventStreamStart(this->stream_)) {
        this->w_->reportError("fast-fs-hash: FSEventStreamStart failed");
        this->w_->requestFallback();  // nothing watched: polling takes over from the baseline
        FSEventStreamInvalidate(this->stream_);
        FSEventStreamRelease(this->stream_);
        this->stream_ = nullptr;  // a barrier then meets at once: nothing is watched
      }
    }

    static void fsevents_stop_(FSEventStreamRef stream) {
      FSEventStreamStop(stream);
      FSEventStreamInvalidate(stream);
      FSEventStreamRelease(stream);
    }

    /** Stop every stream on the queue, so no callback runs beside it or after. */
    void teardownStream_() { dispatch_sync_f(this->queue_, this, &teardown_cb_); }

    static void teardown_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      self->stopRetiring_();
      if (self->stream_) {
        fsevents_stop_(self->stream_);
        self->stream_ = nullptr;
      }
    }

    struct SwitchCall {
      FSEventsBackend * self;
      const std::vector<std::string> * moved;  // the roots a presence change moved, or null
      bool newStream;  // out: the stream was replaced (or, with nothing to watch, stopped)
      bool retiring;  // out: an older stream still runs beside the new one
    };

    /** On the queue, so the streams' callbacks wait it out. After a new stream, a cookie written after it
     *  started retires the older one and re-asks an outstanding barrier the new stream never saw (met at
     *  once with nothing watched). */
    void switch_(const std::vector<std::string> * moved) {
      SwitchCall call{this, moved, false, false};
      dispatch_sync_f(this->queue_, &call, &switch_cb_);
      if (call.newStream && (call.retiring || this->w_->barrierOutstanding() != 0)) {
        this->requestBarrier(this->w_->barrierAsked());
      }
    }

    static void switch_cb_(void * ctx) {
      auto * call = static_cast<SwitchCall *>(ctx);
      FSEventsBackend * self = call->self;
      WatchBaseline old{{}, self->roots_, self->members_};  // what the running stream watches; none at start
      self->refreshConfig_();
      self->excludeCookieBase_();
      const bool started = old.roots != nullptr;
      const bool presenceRewalk = call->moved && self->members_;  // files mode: every member root re-walked
      // A presence move in tree mode needs a new stream only where a root now resolves elsewhere.
      const bool newStream = !started || presenceRewalk || !self->roots_ || *old.roots != *self->roots_ ||
        (call->moved && self->realMoved_(*call->moved));
      std::vector<std::string> memberAdded;  // files mode: the member links new or re-pointed
      bool memberLinksMoved = false;
      if (self->members_) {
        // Before a new stream: it streams their targets. Files mode before: only the members added are read (a kept
        // member's re-point is its own event).
        const std::unordered_set<std::string> * kept = old.members && !presenceRewalk ? old.members.get() : nullptr;
        memberLinksMoved = self->takeMemberLinks_(memberAdded, [kept](const std::string & m) {
          return !kept || !kept->count(m);
        });
      } else if (!self->follow_) {
        self->setFollowed_({});
      }
      std::vector<std::string> oldReal;
      if (newStream) {
        oldReal = std::move(self->rootReal_);
        self->resolveRoots_();
        self->restream_();
      }
      // After the new stream started: a write during the scan is in it, or an event classified after it.
      std::vector<RawEvent> out;
      WalkLinks links;
      WalkLinks * walkLinks = self->followsLinks_() ? &links : nullptr;
      bool rewalked = true;
      if (!started) {
        self->baselineKnown_(walkLinks);
      } else if (presenceRewalk || (walkLinks && newStream)) {
        old.known = std::move(self->known_);
        self->baselineKnown_(walkLinks);
        self->diffKept_(old, out);
      } else if (self->members_) {
        self->rediffMembers_(*old.members);
        rewalked = false;
      } else {
        if (newStream) {
          self->rediffUnits_(old.roots, oldReal, out);
        }
        rewalked = false;
      }
      std::vector<std::string> added;
      const bool restreamed =
        (rewalked && walkLinks && self->refollow_(nullptr, links, added) && self->followTargets_(added, out)) ||
        (memberLinksMoved && !newStream && self->followTargets_(memberAdded, out));
      if (!out.empty()) {
        self->w_->pushEventsFromBackendThread(std::move(out));
      }
      call->newStream = newStream || restreamed;  // switch_ asks the cookie retiring the stream replaced
      call->retiring = !self->retiring_.empty();
    }

    /** Whether a root of `moved` resolves elsewhere than its `rootReal_` (the roots unchanged). */
    bool realMoved_(const std::vector<std::string> & moved) const {
      std::string real;
      for (size_t i = 0; i < this->roots_->size(); ++i) {
        const std::string & root = (*this->roots_)[i];
        if (std::find(moved.begin(), moved.end(), root) != moved.end()) {
          watch_realpath(root.c_str(), real);
          if (this->rootReal_[i] != real) {
            return true;
          }
        }
      }
      return false;
    }

    struct RetiringStream {
      FSEventStreamRef stream;
      uint64_t retireAt;  // the cookie number from which a cookie it reports retires it
    };

    dispatch_queue_t queue_ = nullptr;
    FSEventStreamRef stream_ = nullptr;  // the current stream: written on the queue
    std::vector<RetiringStream> retiring_;  // older streams still delivering (queue only)
    uint64_t seenSeq_ = 0;  // the highest cookie the current stream reported, met once none retires (queue)
    std::vector<std::pair<std::string, std::string>> pathRemap_;  // physical prefix → caller's root
    std::vector<std::pair<uint64_t, uint64_t>> rootRealIds_;  // lstat (dev, ino) of each rootReal_, (0, 0) if none
    std::vector<std::string> renamedRoots_;  // roots a stream saw renamed at their real path, case included (queue)
    bool checkEveryRoot_ = false;  // a dropped batch may have held a root's rename: the next check takes all (queue)
    std::string cookieDir_;  // this backend's barrier directory, physical; empty when none
    std::string cookieBase_;  // its parent as $TMPDIR spells it, and physical
    std::string cookieBasePhys_;
    dev_t cookieDev_ = 0;  // the cookie directory's volume
    bool crossVolume_ = false;  // a streamed path (root or followed target) lies on another volume than the cookie dir
    static constexpr uint64_t NO_COOKIE = UINT64_MAX;  // barriers count from 1; 0 is none asked yet
    uint64_t cookieSeq_ = NO_COOKIE;  // the barrier the last cookie written for the current stream covers (queue)
    std::atomic<uint64_t> cookieNames_{0};  // the `-<n>` suffix of a cookie name (loop thread and queue)
    std::vector<std::pair<std::string, std::string>> followed_;  // followed link → target realpath, sorted (queue)
    std::vector<uint32_t> byTarget_;  // followed_'s indices sorted by target (setFollowed_)
    std::vector<std::pair<std::string, std::string>> followCuts_;  // link → a cycle's realpath under it (deriveCuts_)
    std::vector<std::string> streamExtra_;  // the targets the current stream watches beyond the roots (queue)
    // `known_` (from SnapshotBackendBase) is written on the stream's queue, or on the loop
    // thread once the stream is stopped (the swap to poll): never beside a callback, so no lock.
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
