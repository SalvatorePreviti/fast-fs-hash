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
#  include <string>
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
      for (size_t i = 0; i < numEvents; ++i) {
        self->handleOne_(paths[i], flags[i], out, reconcileDirs);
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

    void handleOne_(
      const char * cpath,
      FSEventStreamEventFlags flags,
      std::vector<RawEvent> & out,
      std::vector<std::string> & reconcileDirs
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
          std::string abs(cpath);
          if (!this->ignored_(abs)) {
            reconcileDirs.push_back(std::move(abs));
          }
        }
        return;
      }
      // Symlink/other non-file events are skipped — descendant file events cover content.
      if (!isFile) {
        return;
      }
      std::string abs(cpath);
      if (this->ignored_(abs)) {
        return;
      }
      // Meta-gate against known_: suppresses no-op modifies (FSEvents' in-flight
      // events for files that existed at baseline, and touch/no-content saves).
      this->classifyFile_(abs, out);
    }

    void buildStream_() {
      this->refreshConfig_();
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
    // `known_` (from SnapshotBackendBase) is set on the loop thread while the stream
    // is stopped and read on the GCD thread while running; the stop→barrier discipline
    // makes that safe without a lock (as does the base config trio, refreshed only while stopped).
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__

#endif
