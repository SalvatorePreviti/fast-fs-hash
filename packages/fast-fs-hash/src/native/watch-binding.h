#ifndef _FAST_FS_HASH_WATCH_BINDING_H
#define _FAST_FS_HASH_WATCH_BINDING_H

#include "napi-helpers.h"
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

  /** Absolute paths from JS, each spelled as native code spells it (watch_native_path). */
  static std::vector<std::string> watch_read_path_array_(Napi::Value v) {
    std::vector<std::string> out = watch_read_string_array_(v);
    for (std::string & path : out) {
      watch_native_path(path);
    }
    return out;
  }

  /** An absolute path from JS (a string), spelled as native code spells it. */
  static std::string watch_read_path_(Napi::Value v) {
    std::string path = v.As<Napi::String>().Utf8Value();
    watch_native_path(path);
    return path;
  }

  static FSH_FORCE_INLINE uint32_t watch_read_u32_(Napi::Value v, uint32_t dflt) {
    if (!v.IsNumber()) {
      return dflt;
    }
    const uint64_t n = fsh_u64_saturating(v.As<Napi::Number>().DoubleValue());
    return n > UINT32_MAX ? UINT32_MAX : static_cast<uint32_t>(n);
  }

  static std::shared_ptr<const std::unordered_set<std::string>> watch_members_(Napi::Value v) {
    if (!v.IsArray()) {
      return nullptr;
    }
    auto vec = watch_read_path_array_(v);
    return std::make_shared<const std::unordered_set<std::string>>(vec.begin(), vec.end());
  }

  /** An ignore set as JS holds it, and the buffers its queries reuse (the JS thread only). */
  struct WatchIgnoreHandle {
    std::shared_ptr<IgnoreSet> set;
    IgnoreBases bases;
    std::vector<GitFrame> frames;
  };

  static WatchIgnoreHandle * watch_ignore_handle_(Napi::Value v) {
    return v.IsExternal() ? v.As<Napi::External<WatchIgnoreHandle>>().Data() : nullptr;
  }

  /** The ignore set a handle holds, shared; an empty one for anything else. */
  static std::shared_ptr<IgnoreSet> watch_ignore_(Napi::Value handle) {
    WatchIgnoreHandle * h = watch_ignore_handle_(handle);
    return h ? h->set : std::make_shared<IgnoreSet>();
  }

  /** ignoreCreate(spec) → handle, from `{ paths, final, depth, rules, defaults, gitignore }`: absolute paths, three
   *  lists of gitignore lines, a level limit, and when git's own files are read the environment its config is found by.
   */
  static Napi::Value bindIgnoreCreate(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * h = new WatchIgnoreHandle();
    h->set = std::make_shared<IgnoreSet>();
    IgnoreSet * ignore = h->set.get();
    auto external = Napi::External<WatchIgnoreHandle>::New(env, h, [](Napi::Env, WatchIgnoreHandle * p) {
      delete p;
    });
    const Napi::Value spec = info[0];
    if (!spec.IsObject()) {
      return external;
    }
    const auto obj = spec.As<Napi::Object>();
    ignore->prefixes = watch_read_path_array_(obj.Get("paths"));
    for (const auto & line : watch_read_string_array_(obj.Get("final"))) {
      ignore->finalRules.add(line);
    }
    const Napi::Value depth = obj.Get("depth");
    if (depth.IsNumber()) {
      const double d = depth.As<Napi::Number>().DoubleValue();
      if (d >= 0 && d < static_cast<double>(WATCH_NO_DEPTH)) {
        ignore->depth = static_cast<uint32_t>(d);
      }
    }
    for (const auto & line : watch_read_string_array_(obj.Get("rules"))) {
      ignore->userRules.add(line);
    }
    for (const auto & line : watch_read_string_array_(obj.Get("defaults"))) {
      ignore->defaultRules.add(line);
    }
    const Napi::Value git = obj.Get("gitignore");
    if (git.IsObject()) {
      const auto gitEnv = git.As<Napi::Object>();
      const Napi::Value global = gitEnv.Get("configGlobal");
      ignore->git = std::make_shared<GitIgnoreCache>(GitEnv{
        gitEnv.Get("home").As<Napi::String>().Utf8Value(),
        gitEnv.Get("xdgConfigHome").As<Napi::String>().Utf8Value(),
        global.IsString() ? global.As<Napi::String>().Utf8Value() : std::string(),
        global.IsString(),
      });
    }
    return external;
  }

  /** ignoreTest(handle, path, roots, isDir, follow) → whether the rules ignore `path` (absolute, forward-slash) under
   *  `roots`; `isDir` undefined: its kind is stat'ed (the target's when `follow`) only when a folder-only line
   *  decides. */
  static Napi::Value bindIgnoreTest(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    WatchIgnoreHandle * h = watch_ignore_handle_(info[0]);
    if (!h) [[unlikely]] {
      Napi::TypeError::New(env, "isIgnored: not an ignore handle").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    if (!fsh_require_string(env, info[1], "isIgnored: path must be a string")) [[unlikely]] {
      return env.Undefined();
    }
    const std::string path = watch_read_path_(info[1]);
    IgnoreBases & bases = h->bases;
    bases.at.clear();
    bases.isRoot = false;
    if (info[2].IsArray()) [[likely]] {
      const auto roots = info[2].As<Napi::Array>();
      const uint32_t n = roots.Length();
      for (uint32_t i = 0; i < n; ++i) {
        const Napi::Value r = roots.Get(i);
        if (r.IsString()) [[likely]] {
          watch_ignore_base(watch_read_path_(r), path.c_str(), path.size(), bases);
        }
      }
      // The roots above one path nest, so by length is outermost first.
      std::sort(bases.at.begin(), bases.at.end());
    }
    const IgnoreSet & ign = *h->set;
    h->frames.clear();
    if (ign.git && !bases.at.empty() && !bases.isRoot) {
      ign.git->pathFrames(path.c_str(), path.size(), bases.at.back() - 1, h->frames);
    }
    const auto judged = [&](bool isDir) {
      return ign.pathIgnored(
        path.c_str(),
        path.size(),
        bases.at.data(),
        bases.at.size(),
        h->frames.data(),
        h->frames.size(),
        bases.isRoot,
        isDir
      );
    };
    if (info[3].IsBoolean()) {
      return Napi::Boolean::New(env, judged(info[3].As<Napi::Boolean>().Value()));
    }
    const int v = ign.pathIgnoredAnyKind(
      path.c_str(), path.size(), bases.at.data(), bases.at.size(), h->frames.data(), h->frames.size(), bases.isRoot
    );
    if (v >= 0) [[likely]] {
      return Napi::Boolean::New(env, v != 0);
    }
    FileMeta meta;
    return Napi::Boolean::New(env, judged(poll_stat_dir(path.c_str(), meta, info[4].ToBoolean().Value())));
  }

  /** ignoreClear(handle) — forget every git file read. Only for a handle no watcher or snapshot shares. */
  static Napi::Value bindIgnoreClear(const Napi::CallbackInfo & info) {
    WatchIgnoreHandle * h = watch_ignore_handle_(info[0]);
    if (h && h->set->git) [[likely]] {
      h->set->git->clear();
    }
    return info.Env().Undefined();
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
   * config = { roots[], files[]|null, ignore: an ignoreCreate handle,
   *            followSymlinks, pollIntervalMs, debounceMs, maxDebounceMs,
   *            directories, leading, alwaysStat, ref, backend, waitForGit }
   * Paths are absolute, forward-slash normalized. `roots` are the trees to watch by
   * the rules; `files` (null: none) the files watched whatever the rules say.
   */
  static Napi::Value bindWatchStart(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (!addon) [[unlikely]] {
      return Napi::Number::New(env, WATCH_HANDLE_INVALID);
    }

    auto cfg = info[0].As<Napi::Object>();
    auto onChange = info[1].As<Napi::Function>();

    auto * w = new Watcher(env, addon);
    w->setOnChange(onChange);
    if (info.Length() > 2 && info[2].IsFunction()) {
      w->setOnError(info[2].As<Napi::Function>());
    }
    w->configure(
      watch_read_path_array_(cfg.Get("roots")),
      watch_members_(cfg.Get("files")),
      watch_ignore_(cfg.Get("ignore")),
      cfg.Get("followSymlinks").ToBoolean().Value(),
      cfg.Get("directories").ToBoolean().Value(),
      cfg.Get("waitForGit").ToBoolean().Value()
    );
    w->setDelivery(
      watch_read_u32_(cfg.Get("pollIntervalMs"), WATCH_DEFAULT_POLL_INTERVAL_MS),
      watch_read_u32_(cfg.Get("debounceMs"), WATCH_DEFAULT_DEBOUNCE_MS),
      watch_read_u32_(cfg.Get("maxDebounceMs"), WATCH_DEFAULT_MAX_DEBOUNCE_MS),
      cfg.Get("leading").ToBoolean().Value(),
      cfg.Get("alwaysStat").ToBoolean().Value()
    );
    w->setRef(cfg.Get("ref").ToBoolean().Value());

    std::string backend = cfg.Get("backend").ToString().Utf8Value();
    // Made before the name moves: arguments are evaluated in no set order (MSVC: right to left).
    std::unique_ptr<IWatchBackend> made = watch_make_backend_(backend, w);
    w->attachBackend(std::move(made), std::move(backend));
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

  /** watchSetTargets(handle, roots[], files[]|null) — replace the trees and the files in place. */
  static Napi::Value bindWatchSetTargets(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        it->second->updateTargets(watch_read_path_array_(info[1]), watch_members_(info[2]));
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
      watch_read_path_(info[0]),
      info[1].As<Napi::String>().Utf8Value(),
      watch_ignore_(info[2]),
      info.Length() > 3 && info[3].ToBoolean().Value()
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** watchEventsSince(root, snapshotPath, ignore, followSymlinks, alwaysStat) → Promise<batch> */
  static Napi::Value bindWatchEventsSince(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new WatchEventsSinceWorker(
      env,
      deferred,
      watch_read_path_(info[0]),
      info[1].As<Napi::String>().Utf8Value(),
      watch_ignore_(info[2]),
      info.Length() > 3 && info[3].ToBoolean().Value(),
      info.Length() > 4 && info[4].ToBoolean().Value()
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
          arr.Set(static_cast<uint32_t>(i), watch_js_path(env, paths[i]));
        }
        return arr;
      }
    }
    return Napi::Array::New(env, 0);
  }

}  // namespace fast_fs_hash

#endif
