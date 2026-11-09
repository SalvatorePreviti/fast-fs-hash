#ifndef _FAST_FS_HASH_WATCH_BINDING_H
#define _FAST_FS_HASH_WATCH_BINDING_H

#include "watch/WatchGitIgnore.h"
#include "watch/Watcher.h"
#include "watch/WatchSnapshot.h"
#include "watch/backends/PollBackend.h"
#include "watch/backends/FSEventsBackend.h"
#include "watch/backends/InotifyBackend.h"  // IWYU pragma: keep
#include "watch/backends/KqueueBackend.h"  // IWYU pragma: keep
#include "watch/backends/Win32Backend.h"  // IWYU pragma: keep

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

  /** The ignore set from `{ paths, final, rules, defaults, gitignore }`: absolute paths, three lists of gitignore
   *  lines, and when git's own files are read the environment its config is found by. */
  static std::shared_ptr<IgnoreSet> watch_ignore_(Napi::Value spec) {
    auto ignore = std::make_shared<IgnoreSet>();
    if (!spec.IsObject()) {
      return ignore;
    }
    const auto obj = spec.As<Napi::Object>();
    ignore->prefixes = watch_read_string_array_(obj.Get("paths"));
    for (const auto & line : watch_read_string_array_(obj.Get("final"))) {
      ignore->finalRules.add(line);
    }
    for (const auto & line : watch_read_string_array_(obj.Get("rules"))) {
      ignore->userRules.add(line);
    }
    for (const auto & line : watch_read_string_array_(obj.Get("defaults"))) {
      ignore->defaultRules.add(line);
    }
    const Napi::Value git = obj.Get("gitignore");
    if (git.IsObject()) {
      const auto env = git.As<Napi::Object>();
      const Napi::Value global = env.Get("configGlobal");
      ignore->git = std::make_shared<GitIgnoreCache>(GitEnv{
        env.Get("home").As<Napi::String>().Utf8Value(),
        env.Get("xdgConfigHome").As<Napi::String>().Utf8Value(),
        global.IsString() ? global.As<Napi::String>().Utf8Value() : std::string(),
        global.IsString(),
      });
    }
    return ignore;
  }

  /** The backends this build runs on this OS, the platform's default first; poll runs everywhere. */
  static constexpr const char * WATCH_BACKENDS[] = {
#if defined(__APPLE__)
    "fsevents",
    "kqueue",
#elif defined(__linux__)
    "inotify",
#elif defined(_WIN32)
    "windows",
#elif defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__DragonFly__)
    "kqueue",
#endif
    "poll",
  };

  /** Construct the backend `name` (one of WATCH_BACKENDS, resolved by the caller); poll otherwise. */
  static std::unique_ptr<IWatchBackend> watch_make_backend_(const std::string & name, Watcher * w) {
#if defined(__APPLE__)
    if (name == "fsevents") {
      return std::make_unique<FSEventsBackend>(w);
    }
#endif
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__DragonFly__)
    if (name == "kqueue") {
      return std::make_unique<KqueueBackend>(w);
    }
#endif
#if defined(__linux__)
    if (name == "inotify") {
      return std::make_unique<InotifyBackend>(w);
    }
#endif
#if defined(_WIN32)
    if (name == "windows") {
      return std::make_unique<Win32Backend>(w);
    }
#endif
    return std::make_unique<PollBackend>(w);
  }

  /** watchBackends() → string[]: WATCH_BACKENDS, the platform's default first. */
  static Napi::Value bindWatchBackends(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    constexpr size_t n = sizeof(WATCH_BACKENDS) / sizeof(WATCH_BACKENDS[0]);
    auto arr = Napi::Array::New(env, n);
    for (size_t i = 0; i < n; ++i) {
      arr.Set(static_cast<uint32_t>(i), Napi::String::New(env, WATCH_BACKENDS[i]));
    }
    return arr;
  }

  /**
   * watchStart(config, onChange, onError?) → handle:number
   *
   * config = { filesMode, roots[], files[], ignore: { paths[], final[], rules[], defaults[] },
   *            followSymlinks, pollIntervalMs, debounceMs, maxDebounceMs,
   *            directories, leading, ref, backend }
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
      watch_ignore_(cfg.Get("ignore")),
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

    std::string backend = cfg.Get("backend").ToString().Utf8Value();
    w->attachBackend(watch_make_backend_(backend, w), std::move(backend));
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

  /** watchWriteSnapshot(root, snapshotPath, ignore, followSymlinks) → Promise<string> */
  static Napi::Value bindWatchWriteSnapshot(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new WatchSnapshotWriteWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      info[1].As<Napi::String>().Utf8Value(),
      watch_ignore_(info[2]),
      info.Length() > 3 && info[3].ToBoolean().Value()
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** watchEventsSince(root, snapshotPath, ignore, followSymlinks) → Promise<batch> */
  static Napi::Value bindWatchEventsSince(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new WatchEventsSinceWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      info[1].As<Napi::String>().Utf8Value(),
      watch_ignore_(info[2]),
      info.Length() > 3 && info[3].ToBoolean().Value()
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** watchFlush(handle) → Promise<void>, resolved once every change on disk before the call is delivered. */
  static Napi::Value bindWatchFlush(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto promise = deferred.Promise();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        it->second->barrier(std::move(deferred));
        return promise;
      }
    }
    deferred.Resolve(env.Undefined());
    return promise;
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

  /** `watchSetHold(handle, paused, busy)`: the JS pause and a settling async listener. */
  static Napi::Value bindWatchSetHold(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        it->second->setHold(info[1].ToBoolean().Value(), info[2].ToBoolean().Value());
      }
    }
    return env.Undefined();
  }

  /** `watchBackend(handle)` → the backend running now ("poll" once a limit swapped it), or undefined once closed. */
  static Napi::Value bindWatchBackend(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        return Napi::String::New(env, it->second->backendName());
      }
    }
    return env.Undefined();
  }

  /** `watchPending(handle)` → the paths the core holds undelivered now (internal: the tests' "reached and held"). */
  static Napi::Value bindWatchPending(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        const std::vector<std::string> paths = it->second->pendingPaths();
        auto arr = Napi::Array::New(env, paths.size());
        for (size_t i = 0; i < paths.size(); ++i) {
          arr.Set(static_cast<uint32_t>(i), Napi::String::New(env, paths[i]));
        }
        return arr;
      }
    }
    return Napi::Array::New(env, 0);
  }

}  // namespace fast_fs_hash

#endif
