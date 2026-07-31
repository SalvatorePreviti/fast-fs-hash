#ifndef _FAST_FS_HASH_WATCH_BINDING_H
#define _FAST_FS_HASH_WATCH_BINDING_H

#include "watch/Watcher.h"
#include "watch/WatchSnapshot.h"
#include "watch/backends/PollBackend.h"
#include "watch/backends/FSEventsBackend.h"
#include "watch/backends/InotifyBackend.h"
#include "watch/backends/KqueueBackend.h"
#include "watch/backends/Win32Backend.h"

namespace fast_fs_hash {

  static std::vector<std::string> watch_read_string_array_(Napi::Value v) {
    std::vector<std::string> out;
    if (!v.IsArray()) {
      return out;
    }
    auto arr = v.As<Napi::Array>();
    const uint32_t n = arr.Length();
    out.reserve(n);
    for (uint32_t i = 0; i < n; ++i) {
      Napi::Value e = arr.Get(i);
      if (e.IsString()) {
        out.push_back(e.As<Napi::String>().Utf8Value());
      }
    }
    return out;
  }

  static FSH_FORCE_INLINE uint32_t watch_read_u32_(Napi::Value v, uint32_t dflt) {
    if (!v.IsNumber()) {
      return dflt;
    }
    const double d = v.As<Napi::Number>().DoubleValue();
    return d > 0 ? static_cast<uint32_t>(d) : 0;
  }

  static std::shared_ptr<const std::unordered_set<std::string>> watch_members_(Napi::Value v) {
    if (!v.IsArray()) {
      return nullptr;
    }
    auto vec = watch_read_string_array_(v);
    return std::make_shared<const std::unordered_set<std::string>>(vec.begin(), vec.end());
  }

  static std::shared_ptr<IgnoreSet> watch_ignore_(Napi::Value paths, Napi::Value globs) {
    auto ignore = std::make_shared<IgnoreSet>();
    ignore->prefixes = watch_read_string_array_(paths);
    ignore->globs = watch_read_string_array_(globs);
    return ignore;
  }

  /** Whether this platform has an OS-event backend compiled in (else the poll
   *  fallback is the only option, so `default` == poll). Compile-time constant —
   *  the single source of truth JS reads via `watchHasNativeBackend`. */
  static constexpr bool watch_has_native_backend_() {
#if defined(__APPLE__) || defined(__linux__) || defined(_WIN32) || defined(__FreeBSD__) || defined(__OpenBSD__) || \
  defined(__DragonFly__)
    return true;
#else
    return false;
#endif
  }

  /** Construct the backend: the portable poll fallback when forced (`polling`) or
   *  when the platform has no OS-event backend; otherwise the platform's native one. */
  static std::unique_ptr<IWatchBackend> watch_make_backend_(bool polling, Watcher * w) {
    if (!polling) {
#if defined(__APPLE__)
      return std::make_unique<FSEventsBackend>(w);
#elif defined(__linux__)
      return std::make_unique<InotifyBackend>(w);
#elif defined(_WIN32)
      return std::make_unique<Win32Backend>(w);
#elif defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__DragonFly__)
      return std::make_unique<KqueueBackend>(w);
#endif
    }
    return std::make_unique<PollBackend>(w);
  }

  /** watchHasNativeBackend() → true when this platform runs OS events (not just poll). */
  static Napi::Value bindWatchHasNativeBackend(const Napi::CallbackInfo & info) {
    return Napi::Boolean::New(info.Env(), watch_has_native_backend_());
  }

  /**
   * watchStart(config, onChange, onError?) → handle:number
   *
   * config = { filesMode, roots[], files[], ignorePaths[], ignoreGlobs[],
   *            followSymlinks, pollIntervalMs, debounceMs, maxDebounceMs,
   *            directories, leading, ref, polling }
   * Paths are absolute, forward-slash normalized. `roots` are the dirs/files to
   * watch (always present); `files` (when filesMode) is the membership filter.
   */
  static Napi::Value bindWatchStart(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (!addon) [[unlikely]] {
      return Napi::Number::New(env, WATCH_HANDLE_INVALID);
    }

    auto cfg = info[0].As<Napi::Object>();
    auto onChange = info[1].As<Napi::Function>();

    const bool filesMode = cfg.Get("filesMode").ToBoolean().Value();

    auto * w = new Watcher(env, addon);
    w->setOnChange(onChange);
    if (info.Length() > 2 && info[2].IsFunction()) {
      w->setOnError(info[2].As<Napi::Function>());
    }
    w->configure(
      watch_read_string_array_(cfg.Get("roots")),
      filesMode ? watch_members_(cfg.Get("files")) : nullptr,
      watch_ignore_(cfg.Get("ignorePaths"), cfg.Get("ignoreGlobs")),
      cfg.Get("followSymlinks").ToBoolean().Value(),
      cfg.Get("directories").ToBoolean().Value()
    );
    w->setTiming(
      watch_read_u32_(cfg.Get("pollIntervalMs"), WATCH_DEFAULT_POLL_INTERVAL_MS),
      watch_read_u32_(cfg.Get("debounceMs"), WATCH_DEFAULT_DEBOUNCE_MS),
      watch_read_u32_(cfg.Get("maxDebounceMs"), WATCH_DEFAULT_MAX_DEBOUNCE_MS),
      cfg.Get("leading").ToBoolean().Value()
    );
    w->setRef(cfg.Get("ref").ToBoolean().Value());

    w->attachBackend(watch_make_backend_(cfg.Get("polling").ToBoolean().Value(), w));
    w->start();

    const int32_t handle = addon->nextWatchHandle_++;
    w->setHandleKey(handle);
    addon->heldWatchers.emplace(handle, w);
    return Napi::Number::New(env, handle);
  }

  /** watchClose(handle) — idempotent. */
  static Napi::Value bindWatchClose(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        // Leave it in heldWatchers — close() begins the async handle teardown and the
        // watcher self-unregisters (+ self-deletes) in onHandleClosed. Keeping it
        // registered until then lets env teardown account for still-draining watchers.
        it->second->close();
      }
    }
    return env.Undefined();
  }

  /** watchSetTargets(handle, roots[], files[]|null) — replace roots/members in place. */
  static Napi::Value bindWatchSetTargets(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        it->second->updateTargets(watch_read_string_array_(info[1]), watch_members_(info[2]));
      }
    }
    return env.Undefined();
  }

  /** watchWriteSnapshot(root, snapshotPath, ignorePaths[], ignoreGlobs[], followSymlinks) → Promise<string> */
  static Napi::Value bindWatchWriteSnapshot(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new WatchSnapshotWriteWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      info[1].As<Napi::String>().Utf8Value(),
      watch_ignore_(info[2], info[3]),
      info.Length() > 4 && info[4].ToBoolean().Value()
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** watchEventsSince(root, snapshotPath, ignorePaths[], ignoreGlobs[], followSymlinks) → Promise<batch> */
  static Napi::Value bindWatchEventsSince(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new WatchEventsSinceWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      info[1].As<Napi::String>().Utf8Value(),
      watch_ignore_(info[2], info[3]),
      info.Length() > 4 && info[4].ToBoolean().Value()
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** watchSetRef(handle, keepAlive) */
  static Napi::Value bindWatchSetRef(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        it->second->setRef(info[1].ToBoolean().Value());
      }
    }
    return env.Undefined();
  }

}  // namespace fast_fs_hash

#endif
