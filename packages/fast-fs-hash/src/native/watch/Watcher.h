#ifndef _FAST_FS_HASH_WATCH_WATCHER_H
#define _FAST_FS_HASH_WATCH_WATCHER_H

/**
 * Per-instance watcher core (backend-agnostic).
 *
 * Owns the per-path coalescing map, the debounce timer, the persistent JS
 * delivery path (Napi::FunctionReference under the addon's async context), an
 * optional "watched set" membership filter, and lifecycle/teardown. The actual
 * OS/poll backend is an `IWatchBackend` plugged in via `attachBackend()`:
 *
 *   - loop-thread backends (poll timer, inotify/kqueue uv_poll) hand raw events
 *     straight to `ingest()`;
 *   - off-loop backends (FSEvents GCD queue, Windows IOCP) call
 *     `pushEventsFromBackendThread()` which enqueues on a lock-guarded inbox and
 *     wakes the loop via the core's uv_async.
 *
 * Both paths funnel into the same coalesce → debounce → membership-filter →
 * batch-deliver pipeline. All core uv handles are unref'd by default so a
 * watcher never holds the process open.
 */

#include "../core/AddonData.h"
#include "../core/AddonTask.h"
#include "WatchGlob.h"
#include "WatchTypes.h"

#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  class Watcher;

  /** Thread-safe snapshot of a watcher's config, copied by a backend at scan/setup time. */
  struct WatchConfigSnapshot {
    std::shared_ptr<const std::vector<std::string>> roots;  // dirs/files to watch
    std::shared_ptr<const std::unordered_set<std::string>> members;  // membership filter, null = tree mode
    std::shared_ptr<const IgnoreSet> ignore;
    bool followSymlinks = false;
    bool directories = false;  // also emit directory create/delete events
    /** Files-set mode: watch each root's direct entries only. The members' exact
     *  parent dirs are known, so descending would baseline (and subscribe to) a
     *  whole tree — a single member at a repo root otherwise pulls in node_modules. */
    bool shallowRoots = false;
  };

  /**
   * Backend interface. One concrete backend per watcher, chosen by platform /
   * the `backend` option. Lives and is driven entirely on the loop thread
   * except where noted; delivers events to the core via the watcher.
   */
  struct IWatchBackend {
    virtual ~IWatchBackend() = default;

    /** Arm the backend (initial baseline + subscribe). Runs on the loop thread. */
    virtual bool start() = 0;

    /** Re-read roots/members from the watcher after a dynamic set change. */
    virtual void onTargetsChanged() = 0;

    /** Membership changed but the roots did not. The default re-runs the full
     *  targets path, which is always correct; backends whose subscription does
     *  not depend on the member set override it with a cheaper re-baseline. */
    virtual void onMembersChanged() { this->onTargetsChanged(); }

    /** Begin stopping delivery. Return true if fully stopped synchronously, or
     *  false if teardown completes asynchronously (the backend then calls
     *  Watcher::onBackendStopped() on the loop thread). */
    virtual bool beginStop() = 0;

    /** Number of uv handles the backend will uv_close in closeHandles(). */
    virtual int handleCount() const = 0;

    /** uv_close all backend-owned handles. Each MUST use a close callback that
     *  recovers the owning Watcher and calls `Watcher::onHandleClosed()` (the
     *  handles' `.data` points to the backend, not the Watcher — so the generic
     *  Watcher close callback cannot be reused here). */
    virtual void closeHandles() = 0;
  };

  class Watcher : NonCopyable {
   public:
    Watcher(napi_env env, AddonData * addon) noexcept : env_(env), addon_(addon) {
      napi_get_uv_event_loop(env, &this->loop_);

      uv_timer_init(this->loop_, &this->debounceTimer_);
      this->debounceTimer_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->debounceTimer_));

      uv_async_init(this->loop_, &this->deliverAsync_, deliver_async_cb_);
      this->deliverAsync_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->deliverAsync_));
    }

    // ---- Configuration (JS thread) ----

    void setOnChange(Napi::Function fn) { this->onChange_ = Napi::Persistent(fn); }
    void setOnError(Napi::Function fn) { this->onError_ = Napi::Persistent(fn); }

    void configure(
      std::vector<std::string> roots,
      std::shared_ptr<const std::unordered_set<std::string>> members,
      std::shared_ptr<const IgnoreSet> ignore,
      bool followSymlinks,
      bool directories
    ) {
      std::lock_guard<std::mutex> lk(this->cfgMu_);
      this->roots_ = std::make_shared<const std::vector<std::string>>(std::move(roots));
      this->members_ = std::move(members);
      this->ignore_ = ignore ? std::move(ignore) : std::make_shared<const IgnoreSet>();
      this->followSymlinks_ = followSymlinks;
      this->directories_ = directories;
    }

    void setTiming(uint32_t pollIntervalMs, uint32_t debounceMs, uint32_t maxDebounceMs, bool leading) noexcept {
      this->pollIntervalMs_ = pollIntervalMs ? pollIntervalMs : WATCH_DEFAULT_POLL_INTERVAL_MS;
      this->debounceMs_ = debounceMs;
      this->maxDebounceMs_ = maxDebounceMs;
      this->leading_ = leading;
    }

    void attachBackend(std::unique_ptr<IWatchBackend> backend) noexcept { this->backend_ = std::move(backend); }

    /** Record this watcher's key in AddonData::heldWatchers so it can self-unregister. */
    void setHandleKey(int32_t key) noexcept { this->handleKey_ = key; }

    /** Replace roots + membership in place, then let the backend reconcile.
     *  A membership-only change still needs a notify: the snapshot backends
     *  baseline from the member set, and kqueue registers an fd per member, so
     *  neither can be left describing the previous set. */
    void updateTargets(std::vector<std::string> roots, std::shared_ptr<const std::unordered_set<std::string>> members) {
      bool rootsChanged;
      bool membersChanged;
      {
        std::lock_guard<std::mutex> lk(this->cfgMu_);
        rootsChanged = !this->roots_ || *this->roots_ != roots;
        if (rootsChanged) {
          this->roots_ = std::make_shared<const std::vector<std::string>>(std::move(roots));
        }
        membersChanged = static_cast<bool>(this->members_) != static_cast<bool>(members) ||
          (members && this->members_ && *this->members_ != *members);
        this->members_ = std::move(members);
      }
      if (!this->backend_) {
        return;
      }
      if (rootsChanged) {
        this->backend_->onTargetsChanged();  // subsumes the membership change
      } else if (membersChanged) {
        this->backend_->onMembersChanged();
      }
    }

    bool start() { return this->backend_ ? this->backend_->start() : false; }

    /** Keepalive rides on `deliverAsync_`: it is the one handle every backend owns
     *  and it is active for the watcher's whole life, so `ref` behaves identically
     *  on FSEvents/Win32 (which hold no uv handle of their own) as on the others. */
    void setRef(bool keepAlive) noexcept {
      auto h = reinterpret_cast<uv_handle_t *>(&this->deliverAsync_);
      if (keepAlive) {
        uv_ref(h);
      } else {
        uv_unref(h);
      }
    }

    void detachRefs() noexcept {
      this->onChange_.Reset();
      this->onError_.Reset();
    }

    void close() {
      if (this->closing_) {
        return;
      }
      this->closing_ = true;
      uv_timer_stop(&this->debounceTimer_);
      this->pending_.clear();
      this->detachRefs();
      const bool stopped = this->backend_ ? this->backend_->beginStop() : true;
      if (stopped) {
        this->beginHandleClose_();
      } else {
        this->wantClose_ = true;  // backend stop drains async; onBackendStopped finishes it
      }
      // The watcher stays in AddonData::heldWatchers until its uv handles finish
      // closing (self-erased in onHandleClosed), so env teardown always sees it.
    }

    void forceCloseAtTeardown() {
      this->closing_ = true;
      this->teardownClosing_ = true;  // onHandleClosed notifies AddonData when this one is gone
      uv_timer_stop(&this->debounceTimer_);
      if (this->backend_) {
        this->backend_->beginStop();  // best-effort; pool already down so no scan runs
      }
      this->beginHandleClose_();  // idempotent (guarded) if a deferred close already began it
    }

    // ---- Backend-facing API ----

    napi_env env() const noexcept { return this->env_; }
    uv_loop_t * loop() const noexcept { return this->loop_; }
    AddonData * addon() const noexcept { return this->addon_; }

    WatchConfigSnapshot snapshotConfig() {
      std::lock_guard<std::mutex> lk(this->cfgMu_);
      // Shallow exactly when a membership filter is active — files-set mode.
      return {
        this->roots_,
        this->members_,
        this->ignore_,
        this->followSymlinks_,
        this->directories_,
        static_cast<bool>(this->members_)
      };
    }

    /** Ingest raw events on the loop thread (loop-thread backends call directly).
     *  `overflow` marks a batch produced by a dropped-event recovery rescan. */
    void ingest(const std::vector<RawEvent> & evs, bool overflow = false) {
      if (this->closing_) {
        return;
      }
      this->overflowPending_ |= overflow;
      for (const auto & e : evs) {
        this->merge_(e.path, e.type, e.isDir);
      }
      this->armDebounce_();
    }

    /** Enqueue raw events from a backend thread; wakes the loop (off-loop backends). */
    void pushEventsFromBackendThread(std::vector<RawEvent> evs, bool overflow = false) {
      {
        std::lock_guard<std::mutex> lk(this->inboxMu_);
        if (this->inbox_.empty()) {
          this->inbox_ = std::move(evs);
        } else {
          this->inbox_.insert(this->inbox_.end(), std::make_move_iterator(evs.begin()), std::make_move_iterator(evs.end()));
        }
        this->inboxOverflow_ |= overflow;
      }
      uv_async_send(&this->deliverAsync_);
    }

    /** Report a backend failure to the JS `onError` listener. Thread-safe.
     *  `code` becomes the `WatchError.code` on the JS side (default "EBACKEND"). */
    void reportError(std::string msg, std::string code = "EBACKEND") {
      {
        std::lock_guard<std::mutex> lk(this->inboxMu_);
        this->errorInbox_.push_back({std::move(msg), std::move(code)});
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

    static void deliver_async_cb_(uv_async_t * h) {
      auto * w = static_cast<Watcher *>(h->data);
      std::vector<RawEvent> evs;
      std::vector<std::pair<std::string, std::string>> errs;
      bool overflow;
      {
        std::lock_guard<std::mutex> lk(w->inboxMu_);
        evs.swap(w->inbox_);
        errs.swap(w->errorInbox_);
        overflow = w->inboxOverflow_;
        w->inboxOverflow_ = false;
      }
      for (auto & e : errs) {
        w->deliverError_(e.first, e.second);
      }
      w->ingest(evs, overflow);
    }

    static void debounce_timer_cb_(uv_timer_t * h) {
      auto * w = static_cast<Watcher *>(h->data);
      w->debounceActive_ = false;
      w->flush_();
    }

    /** One of this watcher's uv handles finished closing. When the last closes,
     *  unregister + delete, and (at teardown) tell AddonData. Backends call this
     *  from their own close callbacks; the two core handles use core_handle_closed_.
     *  Public because backend close callbacks (in other classes) invoke it. */
   public:
    void onHandleClosed() noexcept {
      if (++this->closedHandles_ == this->totalHandles_) {
        AddonData * addon = this->addon_;
        const bool teardown = this->teardownClosing_;
        const int32_t key = this->handleKey_;
        delete this;
        addon->heldWatchers.erase(key);
        if (teardown) {
          addon->onTeardownWatcherClosed_();
        }
      }
    }

   private:
    static void core_handle_closed_(uv_handle_t * h) {
      static_cast<Watcher *>(h->data)->onHandleClosed();  // core handles: data == Watcher*
    }

    void beginHandleClose_() {
      if (this->handlesClosing_) {
        return;  // idempotent: a deferred close (onBackendStopped) and teardown
                 // force-close can both reach here — uv_close-ing twice would abort
      }
      this->handlesClosing_ = true;
      this->wantClose_ = false;
      this->totalHandles_ = 2 + (this->backend_ ? this->backend_->handleCount() : 0);
      uv_close(reinterpret_cast<uv_handle_t *>(&this->debounceTimer_), core_handle_closed_);
      uv_close(reinterpret_cast<uv_handle_t *>(&this->deliverAsync_), core_handle_closed_);
      if (this->backend_) {
        this->backend_->closeHandles();  // each backend uses a close cb that recovers its Watcher
      }
    }

    // ---- Coalescing + delivery (loop thread) ----

    void merge_(const std::string & path, WatchEventType type, bool isDir) {
      auto it = this->pending_.find(path);
      if (it == this->pending_.end()) {
        this->pending_.emplace(path, PendingEvent{type, isDir});
        return;
      }
      it->second.isDir = isDir;  // isDir is stable per path; keep the latest
      switch (type) {
        case WatchEventType::Create:
          it->second.type = (it->second.type == WatchEventType::Delete) ? WatchEventType::Update : WatchEventType::Create;
          break;
        case WatchEventType::Delete:
          if (it->second.type == WatchEventType::Create) {
            this->pending_.erase(it);
          } else {
            it->second.type = WatchEventType::Delete;
          }
          break;
        case WatchEventType::Update: break;  // update never overrides a pending create/delete
        default: break;
      }
    }

    void armDebounce_() {
      if (this->pending_.empty() && !this->overflowPending_) {
        return;  // an overflow with no diff still needs to be delivered as a signal
      }
      const uint64_t now = uv_now(this->loop_);
      if (!this->debounceActive_) {
        this->debounceActive_ = true;
        this->burstStart_ = now;
        if (this->leading_) {
          this->flush_();  // delivers synchronously; a JS onChange may close() us here
          if (this->closing_) {
            return;  // the timer is already uv_close'd — never uv_timer_start it
          }
        }
      }
      const uint64_t elapsed = now - this->burstStart_;
      uint64_t delay = this->debounceMs_;
      const uint64_t cap = elapsed >= this->maxDebounceMs_ ? 0 : this->maxDebounceMs_ - elapsed;
      if (delay > cap) {
        delay = cap;
      }
      uv_timer_start(&this->debounceTimer_, debounce_timer_cb_, delay, 0);
    }

    void flush_() {
      if (this->pending_.empty() && !this->overflowPending_) {
        return;
      }
      std::shared_ptr<const std::unordered_set<std::string>> members;
      {
        std::lock_guard<std::mutex> lk(this->cfgMu_);
        members = this->members_;
      }
      std::vector<RawEvent> out;
      out.reserve(this->pending_.size());
      for (auto & kv : this->pending_) {
        if (members && !members->count(kv.first)) {
          continue;  // watched-set filter: only members wake onChange
        }
        out.push_back(RawEvent{kv.first, kv.second.type, kv.second.isDir});
      }
      const bool overflow = this->overflowPending_;
      this->overflowPending_ = false;
      this->pending_.clear();
      // Deliver when there are events, or on an overflow-only batch (a drop the
      // consumer may act on even if the recovery diff netted no change).
      if (this->onChange_.IsEmpty() || (out.empty() && !overflow)) {
        return;
      }
      this->deliver_(out, overflow);
    }

    void deliver_(const std::vector<RawEvent> & evs, bool overflow) {
      Napi::Env env(this->env_);
      Napi::HandleScope scope(env);
      auto batch = watch_build_batch(env, evs, overflow);

      this->onChange_.MakeCallback(env.Global(), {batch}, this->addon_->async_context_);

      if (env.IsExceptionPending()) [[unlikely]] {
        Napi::Error pendingError = env.GetAndClearPendingException();
        napi_fatal_exception(env, pendingError.Value());
      }
    }

    void deliverError_(const std::string & msg, const std::string & code) {
      if (this->onError_.IsEmpty()) {
        return;
      }
      Napi::Env env(this->env_);
      Napi::HandleScope scope(env);
      auto errObj = Napi::Error::New(env, msg);
      errObj.Set("code", Napi::String::New(env, code));  // surfaced as WatchError.code in JS
      auto err = errObj.Value();
      this->onError_.MakeCallback(env.Global(), {err}, this->addon_->async_context_);
      if (env.IsExceptionPending()) [[unlikely]] {
        Napi::Error pendingError = env.GetAndClearPendingException();
        napi_fatal_exception(env, pendingError.Value());
      }
    }

    // ---- Members ----

    napi_env env_;
    AddonData * addon_;
    uv_loop_t * loop_ = nullptr;

    uv_timer_t debounceTimer_;
    uv_async_t deliverAsync_;
    std::unique_ptr<IWatchBackend> backend_;

    Napi::FunctionReference onChange_;
    Napi::FunctionReference onError_;

    // Config (guarded by cfgMu_).
    std::mutex cfgMu_;
    std::shared_ptr<const std::vector<std::string>> roots_;
    std::shared_ptr<const std::unordered_set<std::string>> members_;
    std::shared_ptr<const IgnoreSet> ignore_;
    bool followSymlinks_ = false;
    bool directories_ = false;

    // Timing (loop-thread-only after construction). pollIntervalMs is read by the poll backend.
    uint32_t pollIntervalMs_ = WATCH_DEFAULT_POLL_INTERVAL_MS;
    uint32_t debounceMs_ = WATCH_DEFAULT_DEBOUNCE_MS;
    uint32_t maxDebounceMs_ = WATCH_DEFAULT_MAX_DEBOUNCE_MS;
    bool leading_ = false;

   public:
    uint32_t pollIntervalMs() const noexcept { return this->pollIntervalMs_; }

   private:
    // Cross-thread inbox for off-loop backends (events + errors, guarded by inboxMu_).
    std::mutex inboxMu_;
    std::vector<RawEvent> inbox_;
    std::vector<std::pair<std::string, std::string>> errorInbox_;  // (message, code)
    bool inboxOverflow_ = false;

    // Coalescing + debounce (loop-thread-only).
    struct PendingEvent {
      WatchEventType type;
      bool isDir;
    };
    std::unordered_map<std::string, PendingEvent> pending_;
    bool debounceActive_ = false;
    bool overflowPending_ = false;  // next flushed batch came from a drop-recovery rescan
    uint64_t burstStart_ = 0;

    // Lifecycle (loop-thread-only).
    bool closing_ = false;
    bool wantClose_ = false;
    bool handlesClosing_ = false;  // beginHandleClose_ ran — guards against a double uv_close
    bool teardownClosing_ = false;  // closed by env teardown — notify AddonData when fully gone
    int32_t handleKey_ = 0;  // key in AddonData::heldWatchers, for self-unregister
    int closedHandles_ = 0;
    int totalHandles_ = 0;
  };

}  // namespace fast_fs_hash

#endif
