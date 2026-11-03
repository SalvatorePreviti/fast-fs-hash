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
 * A target change starts a new stream beside the running one, which retires once
 * it reports a cookie written after the new one started. Streams are stopped,
 * invalidated and released only inside a block or callback on the queue, so no
 * callback runs beside a rebuild or after teardown — no mutex needed.
 */

#include "SnapshotBackendBase.h"  // known_ + classifyFile_ / baselineKnown_ / rescanAllAndDiff_

#ifdef __APPLE__

#  include <CoreServices/CoreServices.h>  // IWYU pragma: keep (the framework umbrella)
#  include <dirent.h>
#  include <dispatch/dispatch.h>
#  include <fcntl.h>
#  include <signal.h>
#  include <sys/stat.h>
#  include <unistd.h>

#  include <algorithm>
#  include <atomic>
#  include <cerrno>
#  include <climits>  // IWYU pragma: keep (PATH_MAX)
#  include <cstdlib>
#  include <cstring>
#  include <string>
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

    bool start() override {
      this->makeCookieDir_();
      this->switchStream_();
      return true;
    }

    /** Tree mode on the cookie folder's volume: a new stream starts before the added roots' scan and the old
     *  one runs until it reports a later cookie, kept roots unwalked (unless a root added on another volume
     *  makes the barrier a rescan). Otherwise every root is re-walked and diffed. */
    void onTargetsChanged() override {
      if (!this->members_ && !this->w_->snapshotConfig().members && !this->cookieDir_.empty() && !this->crossVolume_) {
        this->switchStream_();
      } else {
        this->rebuildAll_();
      }
    }

    /** A recreated root may be streamed under its physical path only by a new stream. */
    void onPresenceChanged() override { this->rebuildAll_(); }

    /** Run on the stream's queue: the callback reads `known_` and the members. */
    void onMembersChanged() override { dispatch_sync_f(this->queue_, this, &members_changed_cb_); }

    /** A cookie file in the folder only this backend's streams watch: one stream's events arrive in order,
     *  so its event follows every change made before it; met once every running stream passed it. A root
     *  on another volume has no proven order against it: a rescan answers instead. */
    void requestBarrier(uint64_t seq) override {
      if (!this->stream_) {
        this->w_->barrierMet(seq);  // nothing is watched
      } else if (this->crossVolume_ || !this->writeCookie_(seq)) {
        dispatch_async_f(this->queue_, this, &rescan_and_meet_cb_);
      }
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
        } else if (!dropped) {
          self->handleOne_(p, flags[i], !current, out, reconcileDirs, scratch);
        }
      }
      if (dropped) {
        // The OS lost events, and a drop names every path of the stream: rescan them all. The rescan
        // stops every retiring stream (this one too) and meets every barrier asked.
        self->rescanAndMeet_();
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
        for (const auto & dir : reconcileDirs) {
          self->rescanSubtreeAndDiff_(dir, out);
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

    /** Rescan every root on the stream's queue (serialised with the callback) and meet
     *  every barrier asked before it started: their changes are on disk by then. */
    void rescanAndMeet_() {
      const uint64_t asked = this->w_->barrierAsked();
      this->stopRetiring_();
      std::vector<RawEvent> out;
      this->rescanAllAndDiff_(out);
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));
      }
      if (asked != 0) {
        this->w_->barrierMet(asked);
      }
    }

    static void rescan_and_meet_cb_(void * ctx) { static_cast<FSEventsBackend *>(ctx)->rescanAndMeet_(); }

    static void members_changed_cb_(void * ctx) {
      auto * self = static_cast<FSEventsBackend *>(ctx);
      WatchBaseline old = self->takeBaseline();
      self->refreshConfig_();
      self->excludeCookieBase_();
      self->baselineKnown_();
      std::vector<RawEvent> out;
      self->diffKept_(old, out);
      if (!out.empty()) {
        self->w_->pushEventsFromBackendThread(std::move(out));
      }
    }

    /** Create cookie `<seq>-<n>` (a fresh name: an existing file raises no event),
     *  recreating the directory once if it is gone. */
    bool writeCookie_(uint64_t seq) {
      if (this->cookieDir_.empty()) {
        return false;
      }
      const std::string cookie = this->cookieDir_ + "/" + std::to_string(seq) + "-" + std::to_string(this->cookieNames_++);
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
      char resolved[PATH_MAX];
      if (
        ::lstat(base.c_str(), &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != ::getuid() ||
        ::realpath(base.c_str(), resolved) == nullptr
      ) {
        return;  // not ours: barriers fall back to a rescan
      }
      this->cookieBase_ = base;
      this->cookieBasePhys_ = resolved;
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

    /** Roots containing `$TMPDIR` must not report any watcher's cookies: the cookie
     *  base joins the ignore prefixes, in both spellings, only then. */
    void excludeCookieBase_() {
      if (this->cookieBase_.empty() || !this->roots_) {
        return;
      }
      if (
        !watch_targets_cover(this->roots_, nullptr, this->cookieBase_) &&
        !watch_targets_cover(this->roots_, nullptr, this->cookieBasePhys_)
      ) {
        return;
      }
      auto ign = std::make_shared<IgnoreSet>();
      if (this->ignore_) {
        ign->prefixes = this->ignore_->prefixes;
        ign->globs = this->ignore_->globs;
      }
      ign->prefixes.push_back(this->cookieBase_);
      ign->prefixes.push_back(this->cookieBasePhys_);
      this->ignore_ = std::move(ign);
    }

    void refreshTargets_() {
      this->refreshConfig_();
      this->buildRemap_();
      this->excludeCookieBase_();
      this->crossVolume_ = false;
      if (this->roots_) {
        struct stat rst;
        for (const auto & root : *this->roots_) {
          if (::stat(root.c_str(), &rst) == 0 && rst.st_dev != this->cookieDev_) {
            this->crossVolume_ = true;
            break;
          }
        }
      }
    }

    /** `scratch` is the batch-wide path buffer (see toLogical_). A retiring stream (`retiring`) still
     *  streams the roots the targets dropped: its events there are skipped. */
    void handleOne_(
      const char * cpath,
      FSEventStreamEventFlags flags,
      bool retiring,
      std::vector<RawEvent> & out,
      std::vector<std::string> & reconcileDirs,
      std::string & scratch
    ) {
      const bool isFile = (flags & kFSEventStreamEventFlagItemIsFile) != 0;
      const bool isDir = (flags & kFSEventStreamEventFlagItemIsDir) != 0;
      if (isDir) {
        // Plain dir "modified" arrives as per-child file events; only a structural
        // change (create/remove/rename) can move a subtree without them — queue that
        // directory for a scoped post-batch rescan (and emit dir events when opted in).
        constexpr FSEventStreamEventFlags STRUCTURAL =
          kFSEventStreamEventFlagItemCreated | kFSEventStreamEventFlagItemRemoved | kFSEventStreamEventFlagItemRenamed;
        if (flags & STRUCTURAL) {
          this->toLogical_(cpath, scratch);
          if (!this->ignored_(scratch) && (!retiring || watch_targets_cover(this->roots_, nullptr, scratch))) {
            reconcileDirs.push_back(scratch);  // copy: scratch is reused by the next event
          }
        }
        return;
      }
      // Symlink/other non-file events are skipped — descendant file events cover content.
      if (!isFile) {
        return;
      }
      this->toLogical_(cpath, scratch);
      if (this->ignored_(scratch) || (retiring && !watch_targets_cover(this->roots_, nullptr, scratch))) {
        return;
      }
      // Meta-gate against known_: suppresses no-op modifies (FSEvents' in-flight
      // events for files that existed at baseline, and touch/no-content saves).
      this->classifyFile_(scratch, out);
    }

    /**
     * FSEvents reports *physical* paths — on macOS `/tmp/x` arrives as
     * `/private/tmp/x`, and any root reached through a symlink is resolved. Every
     * other part of the watcher (known_, the ignore prefixes, the files-set
     * membership filter) is keyed on the spelling the caller passed, so an
     * unmapped path matches nothing: files-set mode never fires, ignore prefixes
     * never hit, and each event looks like a create of an unknown file. Map back
     * to the caller's root here, the single place raw FSEvents paths enter.
     *
     * Writes into a caller-owned `out` reused for the whole batch: assigning into
     * a warm buffer keeps its capacity, so a 1000-event batch does not do 1000
     * allocations. `pathRemap_` is empty unless a root really is symlinked, so the
     * usual cost is one `assign`. strncmp stays first — it stops at cpath's NUL,
     * whereas probing `cpath[n]` on a shorter path would read out of bounds.
     */
    void toLogical_(const char * cpath, std::string & out) const {
      for (const auto & m : this->pathRemap_) {
        const size_t n = m.first.size();
        if (::strncmp(cpath, m.first.c_str(), n) == 0 && (cpath[n] == '/' || cpath[n] == '\0')) {
          out.assign(m.second);
          out.append(cpath + n);
          return;
        }
      }
      out.assign(cpath);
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
     * caller's. Longest first so a more specific mapping wins.
     */
    void buildRemap_() {
      this->pathRemap_.clear();
      if (!this->roots_) {
        return;
      }
      char resolved[PATH_MAX];
      for (const auto & root : *this->roots_) {
        if (::realpath(root.c_str(), resolved) == nullptr) {
          continue;
        }
        const std::string phys(resolved);
        if (phys == root) {
          continue;  // not symlinked — the overwhelmingly common case
        }
        size_t p = phys.size();
        size_t l = root.size();
        while (p > 0 && l > 0 && phys[p - 1] == root[l - 1]) {
          --p;
          --l;
        }
        // Re-extend both by the same matched run to land on a '/', so the boundary
        // test in toLogical_ can't reject a prefix that stopped mid-segment.
        while (p < phys.size() && phys[p] != '/') {
          ++p;
          ++l;
        }
        this->pathRemap_.emplace_back(phys.substr(0, p), root.substr(0, l));
      }
      std::sort(this->pathRemap_.begin(), this->pathRemap_.end(), [](const auto & a, const auto & b) noexcept {
        return a.first.size() != b.first.size() ? a.first.size() > b.first.size() : a.first < b.first;
      });
      this->pathRemap_.erase(std::unique(this->pathRemap_.begin(), this->pathRemap_.end()), this->pathRemap_.end());
    }

    /** Stream the roots and the cookie directory, as `stream_`. A switch scans what it adds after this. */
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
      for (const auto & root : *this->roots_) {
        CFStringRef s = CFStringCreateWithCString(nullptr, root.c_str(), kCFStringEncodingUTF8);
        if (s) {
          CFArrayAppendValue(cfPaths, s);
          CFRelease(s);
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

    /** Every root re-walked and diffed against the old baseline, the new stream started after. */
    void rebuildAll_() {
      this->teardownStream_();
      WatchBaseline old = this->takeBaseline();
      this->refreshTargets_();
      this->baselineKnown_();
      std::vector<RawEvent> out;
      this->diffKept_(old, out);
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));  // before the new stream's events
      }
      this->buildStream_();
      if (const uint64_t seq = this->w_->barrierOutstanding()) {
        this->requestBarrier(seq);
      }
    }

    /** The switch runs on the queue, so the streams' callbacks wait it out; its cookie, written after
     *  the new stream started, retires the old ones and re-asks the outstanding barrier of it. */
    void switchStream_() {
      std::pair<FSEventsBackend *, bool> ctx{this, false};  // the backend, and whether a stream retires
      dispatch_sync_f(this->queue_, &ctx, &switch_cb_);
      if (ctx.second || this->w_->barrierOutstanding()) {
        this->requestBarrier(this->w_->barrierAsked());
      }
    }

    static void switch_cb_(void * ctx) {
      auto * c = static_cast<std::pair<FSEventsBackend *, bool> *>(ctx);
      FSEventsBackend * self = c->first;
      const auto kept = self->roots_;  // what the running stream watches; none at start
      self->refreshTargets_();
      if (kept) {
        for (auto it = self->known_.begin(); it != self->known_.end();) {
          it = watch_targets_cover(self->roots_, nullptr, it->first) ? std::next(it) : self->known_.erase(it);
        }
      }
      if (self->stream_) {
        self->retiring_.push_back(RetiringStream{self->stream_, self->cookieNames_});
        self->stream_ = nullptr;
      }
      self->buildStream_();
      if (!self->stream_) {
        self->stopRetiring_();  // nothing is watched now
      }
      // After the start: a write during the scan is in it, or an event classified after it.
      if (!kept) {
        self->baselineKnown_();
      } else if (self->roots_) {
        for (const auto & root : *self->roots_) {
          if (!watch_targets_cover(kept, nullptr, root)) {
            // emplace: a kept path's entry is the live one an unread event of the old stream is judged by
            watch_scan_root_each(
              root,
              self->ignoreOrEmpty(),
              self->follow_,
              [self](const std::string & abs, const FileMeta & m) {
                self->known_.emplace(abs, m);
              },
              self->directories_
            );
          }
        }
      }
      c->second = !self->retiring_.empty();
    }

    struct RetiringStream {
      FSEventStreamRef stream;
      uint64_t retireAt;  // the cookie number from which a cookie it reports retires it
    };

    dispatch_queue_t queue_ = nullptr;
    FSEventStreamRef stream_ = nullptr;  // the current stream: written on the queue, or while none runs
    std::vector<RetiringStream> retiring_;  // older streams still delivering (queue only)
    uint64_t seenSeq_ = 0;  // the highest cookie the current stream reported, met once none retires (queue)
    std::vector<std::pair<std::string, std::string>> pathRemap_;  // physical prefix → caller's root
    std::string cookieDir_;  // this backend's barrier directory, physical; empty when none
    std::string cookieBase_;  // its parent as $TMPDIR spells it, and physical
    std::string cookieBasePhys_;
    dev_t cookieDev_ = 0;  // the cookie directory's volume
    bool crossVolume_ = false;  // a root lies on another volume than the cookie directory
    uint64_t cookieNames_ = 0;  // the `-<n>` suffix of a cookie name (loop thread)
    // `known_` (from SnapshotBackendBase) is written on the stream's queue, or on the loop
    // thread while the stream is stopped: never beside a running callback, so no lock.
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
