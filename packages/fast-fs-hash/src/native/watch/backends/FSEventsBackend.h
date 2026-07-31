#ifndef _FAST_FS_HASH_WATCH_FSEVENTS_BACKEND_H
#define _FAST_FS_HASH_WATCH_FSEVENTS_BACKEND_H

/**
 * macOS FSEvents backend.
 *
 * Schedules one FSEventStream (file-level events) on a serial GCD dispatch
 * queue — GCD owns the thread, not us (no hand-run CFRunLoop, no pool thread
 * parked). The stream callback runs on the GCD queue, classifies each changed
 * file (create/update/delete) against a lightweight existence set, applies the
 * ignore filter, and hands the batch to the core via
 * `pushEventsFromBackendThread()` (lock-guarded inbox + uv_async). The core's
 * membership filter + debounce do the rest.
 *
 * Teardown is stop → invalidate → release → `dispatch_sync` barrier, so no
 * callback can be in flight before we mutate/rebuild — no mutex needed.
 */

#include "SnapshotBackendBase.h"  // known_ + classifyFile_ / baselineKnown_ / rescanAllAndDiff_

#ifdef __APPLE__

#  include <CoreServices/CoreServices.h>
#  include <dispatch/dispatch.h>

#  include <algorithm>
#  include <climits>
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
      if (this->queue_) {
        dispatch_release(this->queue_);
        this->queue_ = nullptr;
      }
    }

    bool start() override {
      this->buildStream_();
      return true;
    }

    void onTargetsChanged() override {
      this->teardownStream_();
      this->buildStream_();
    }

    bool beginStop() override {
      this->teardownStream_();
      return true;  // fully synchronous — no callback can run after the barrier
    }

    int handleCount() const override { return 0; }
    void closeHandles() override {}  // delivery uses the core's uv_async; no own handles

   private:
    /** Empty barrier body for the teardown dispatch_sync_f (avoids the ^{} blocks extension). */
    static void barrier_noop_(void *) {}

    static constexpr FSEventStreamEventFlags DROP_FLAGS =
      kFSEventStreamEventFlagMustScanSubDirs | kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped;

    static void callback_(
      ConstFSEventStreamRef,
      void * info,
      size_t numEvents,
      void * eventPaths,
      const FSEventStreamEventFlags flags[],
      const FSEventStreamEventId[]
    ) {
      auto * self = static_cast<FSEventsBackend *>(info);
      auto ** paths = static_cast<char **>(eventPaths);
      std::vector<RawEvent> out;
      for (size_t i = 0; i < numEvents; ++i) {
        if (flags[i] & DROP_FLAGS) {
          // The kernel/user buffer dropped events: full rescan + diff, flagged overflow.
          self->rescanAllAndDiff_(out);
          self->w_->pushEventsFromBackendThread(std::move(out), /*overflow*/ true);
          return;
        }
      }
      out.reserve(numEvents);
      std::vector<std::string> reconcileDirs;
      std::string scratch;  // one warm path buffer for the whole batch
      for (size_t i = 0; i < numEvents; ++i) {
        self->handleOne_(paths[i], flags[i], out, reconcileDirs, scratch);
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
    }

    /** `scratch` is the batch-wide path buffer (see toLogical_). */
    void handleOne_(
      const char * cpath,
      FSEventStreamEventFlags flags,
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
          if (!this->ignored_(scratch)) {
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
      if (this->ignored_(scratch)) {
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

    void buildStream_() {
      this->refreshConfig_();
      this->buildRemap_();
      // Baseline existence set so create/update are classified accurately.
      this->baselineKnown_();
      if (!this->roots_ || this->roots_->empty()) {
        return;  // nothing to stream
      }

      CFMutableArrayRef cfPaths = CFArrayCreateMutable(nullptr, 0, &kCFTypeArrayCallBacks);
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
        return;
      }
      FSEventStreamSetDispatchQueue(this->stream_, this->queue_);
      if (!FSEventStreamStart(this->stream_)) {
        this->w_->reportError("fast-fs-hash: FSEventStreamStart failed");
      }
    }

    void teardownStream_() {
      if (!this->stream_) {
        return;
      }
      FSEventStreamStop(this->stream_);
      FSEventStreamInvalidate(this->stream_);
      FSEventStreamRelease(this->stream_);
      this->stream_ = nullptr;
      // Barrier: wait for any in-flight callback to finish before we let the
      // caller mutate known_/rebuild. No lock held here → no deadlock.
      dispatch_sync_f(this->queue_, nullptr, &barrier_noop_);
    }

    dispatch_queue_t queue_ = nullptr;
    FSEventStreamRef stream_ = nullptr;
    std::vector<std::pair<std::string, std::string>> pathRemap_;  // physical prefix → caller's root
    // `known_` (from SnapshotBackendBase) is set on the loop thread while the stream
    // is stopped and read on the GCD thread while running; the stop→barrier discipline
    // makes that safe without a lock (as does the base config trio, refreshed only while stopped).
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
