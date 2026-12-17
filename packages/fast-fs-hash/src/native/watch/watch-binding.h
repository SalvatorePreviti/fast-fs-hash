#ifndef _FAST_FS_HASH_WATCH_BINDING_H
#define _FAST_FS_HASH_WATCH_BINDING_H

#include <algorithm>
#include <cmath>

#include "core/glob.h"
#include "core/napi-helpers.h"
#include "git/GitIgnoreCache.h"
#include "git/git-env-binding.h"
#include "io/path-spelling.h"
#include "watch/WatchGitIgnore.h"
#include "watch/WatchSnapshot.h"
#include "watch/WatchSnapshotFormat.h"
#include "watch/WatchTypes.h"
#include "watch/Watcher.h"
#include "watch/Watcher_impl.h"
#include "watch/backends/FSEventsBackend.h"
#include "watch/backends/InotifyBackend.h"  // IWYU pragma: keep
#include "watch/backends/KqueueBackend.h"  // IWYU pragma: keep
#include "watch/backends/PollBackend.h"
#include "watch/backends/Win32Backend.h"  // IWYU pragma: keep

namespace fast_fs_hash {

  static std::vector<std::string> watch_read_string_array_(Napi::Value value) {
    std::vector<std::string> out;
    if (!value.IsArray()) {
      return out;
    }
    const auto arr = value.As<Napi::Array>();
    const uint32_t n = arr.Length();
    out.reserve(n);
    for (uint32_t i = 0; i < n; ++i) {
      const Napi::Value item = arr.Get(i);
      if (item.IsString()) {
        out.push_back(item.As<Napi::String>().Utf8Value());
      }
    }
    return out;
  }

  /** Absolute paths from JS, each spelled as native code spells it (watch_native_path). */
  static std::vector<std::string> watch_read_path_array_(Napi::Value value) {
    std::vector<std::string> out = watch_read_string_array_(value);
    for (std::string & path : out) {
      watch_native_path(path);
    }
    return out;
  }

  /** An absolute path from JS (a string), spelled as native code spells it. */
  static std::string watch_read_path_(Napi::Value value) {
    std::string path = value.As<Napi::String>().Utf8Value();
    watch_native_path(path);
    return path;
  }

  static FSH_FORCE_INLINE uint32_t watch_read_u32_(Napi::Value value, uint32_t dflt) {
    if (!value.IsNumber()) {
      return dflt;
    }
    const uint64_t n = fsh_u64_saturating(value.As<Napi::Number>().DoubleValue());
    return n > UINT32_MAX ? UINT32_MAX : static_cast<uint32_t>(n);
  }

  static std::shared_ptr<const std::unordered_set<std::string>> watch_members_(Napi::Value value) {
    if (!value.IsArray()) {
      return nullptr;
    }
    auto vec = watch_read_path_array_(value);
    return std::make_shared<const std::unordered_set<std::string>>(vec.begin(), vec.end());
  }

  /** An ignore set as JS holds it, and the buffers its queries reuse (the JS thread only). */
  struct WatchIgnoreHandle {
    std::shared_ptr<IgnoreSet> set;
    IgnoreBases bases;
    std::vector<GitFrame> frames;
  };

  static WatchIgnoreHandle * watch_ignore_handle_(Napi::Value value) {
    return value.IsExternal() ? value.As<Napi::External<WatchIgnoreHandle>>().Data() : nullptr;
  }

  /** The ignore set a handle holds, shared; an empty one for anything else. */
  static std::shared_ptr<IgnoreSet> watch_ignore_(Napi::Value handle) {
    const WatchIgnoreHandle * ignoreHandle = watch_ignore_handle_(handle);
    return (ignoreHandle != nullptr) ? ignoreHandle->set : std::make_shared<IgnoreSet>();
  }

  /** ignoreCreate(spec, root) → handle, from `{ paths, final, depth, rules, defaults, gitignore }`: absolute paths,
   * three lists of gitignore lines, a level limit, and when git's own files are read the environment its config is
   * found by. `root`: the one folder the queries are asked under, whose git ceiling they keep to; undefined: none is
   * kept. */
  static Napi::Value bindIgnoreCreate(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * ignoreHandle = new WatchIgnoreHandle();
    ignoreHandle->set = std::make_shared<IgnoreSet>();
    IgnoreSet * ignore = ignoreHandle->set.get();
    auto external = Napi::External<WatchIgnoreHandle>::New(env, ignoreHandle, [](Napi::Env, WatchIgnoreHandle * owned) {
      delete owned;
    });
    const Napi::Value spec = info[0];
    if (!spec.IsObject()) {
      return external;
    }
    // Each read is type-checked before use: an Is* check of the empty value a throwing read leaves is false, while a
    // conversion of it aborts the process.
    const auto obj = spec.As<Napi::Object>();
    ignore->prefixes = watch_read_path_array_(obj.Get("paths"));
    for (const auto & line : watch_read_string_array_(obj.Get("final"))) {
      ignore->finalRules.add(line);
    }
    const Napi::Value depth = obj.Get("depth");
    if (depth.IsNumber()) {
      const double depthValue = depth.As<Napi::Number>().DoubleValue();
      if (depthValue >= 0 && depthValue < static_cast<double>(WATCH_NO_DEPTH)) {
        ignore->depth = static_cast<uint32_t>(depthValue);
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
      ignore->git = std::make_shared<GitIgnoreCache>(
        git_env_from_js(git.As<Napi::Object>()), info[1].IsString() ? watch_read_path_(info[1]) : std::string()
      );
    }
    return external;
  }

  /** ignoreTest(handle, path, roots, isDir, follow) → whether the rules ignore `path` (absolute, forward-slash) under
   *  `roots`; `isDir` undefined: its kind is stat'ed (the target's when `follow`) only when a folder-only line
   *  decides. */
  static Napi::Value bindIgnoreTest(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    WatchIgnoreHandle * ignoreHandle = watch_ignore_handle_(info[0]);
    if (ignoreHandle == nullptr) [[unlikely]] {
      Napi::TypeError::New(env, "isIgnored: not an ignore handle").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    if (!fsh_require_string(env, info[1], "isIgnored: path must be a string")) [[unlikely]] {
      return env.Undefined();
    }
    const std::string path = watch_read_path_(info[1]);
    IgnoreBases & bases = ignoreHandle->bases;
    bases.at.clear();
    bases.isRoot = false;
    if (info[2].IsArray()) [[likely]] {
      const auto roots = info[2].As<Napi::Array>();
      const uint32_t n = roots.Length();
      for (uint32_t i = 0; i < n; ++i) {
        const Napi::Value root = roots.Get(i);
        if (root.IsString()) [[likely]] {
          watch_ignore_base(watch_read_path_(root), path.c_str(), path.size(), bases);
        }
      }
      // The roots above one path nest, so by length is outermost first.
      std::ranges::sort(bases.at);
    }
    const IgnoreSet & ign = *ignoreHandle->set;
    std::vector<GitFrame> & frames = ignoreHandle->frames;
    if (info[3].IsBoolean()) {
      return Napi::Boolean::New(
        env,
        watch_path_ignored(
          ign,
          path.c_str(),
          path.size(),
          bases.at.data(),
          bases.at.size(),
          bases.isRoot,
          info[3].As<Napi::Boolean>().Value(),
          frames
        )
      );
    }
    const int verdict = watch_path_ignored_any_kind(
      ign, path.c_str(), path.size(), bases.at.data(), bases.at.size(), bases.isRoot, frames
    );
    if (verdict >= 0) [[likely]] {
      return Napi::Boolean::New(env, verdict != 0);
    }
    // A folder-only pattern decides: `frames` holds every frame judging the path.
    FileMeta meta;
    const bool isDir = poll_stat_dir(path.c_str(), meta, info[4].ToBoolean().Value());
    return Napi::Boolean::New(
      env,
      ign.pathIgnored(
        path.c_str(), path.size(), bases.at.data(), bases.at.size(), frames.data(), frames.size(), bases.isRoot, isDir
      )
    );
  }

  /** ignoreClear(handle) — forget every git file read. Only for a handle no watcher or snapshot shares. */
  static Napi::Value bindIgnoreClear(const Napi::CallbackInfo & info) {
    const WatchIgnoreHandle * ignoreHandle = watch_ignore_handle_(info[0]);
    if ((ignoreHandle != nullptr) && ignoreHandle->set->git) [[likely]] {
      ignoreHandle->set->git->clear();
    }
    return info.Env().Undefined();
  }

  /** The backends this build runs on this OS, the platform's default first; poll runs everywhere. */
  static constexpr const char * WATCH_BACKENDS[] = {
#ifdef __APPLE__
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
  static std::unique_ptr<IWatchBackend> watch_make_backend_(const std::string & name, Watcher * watcher) {
#ifdef __APPLE__
    if (name == "fsevents") {
      return std::make_unique<FSEventsBackend>(watcher);
    }
#endif
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__DragonFly__)
    if (name == "kqueue") {
      return std::make_unique<KqueueBackend>(watcher);
    }
#endif
#ifdef __linux__
    if (name == "inotify") {
      return std::make_unique<InotifyBackend>(watcher);
    }
#endif
#ifdef _WIN32
    if (name == "windows") {
      return std::make_unique<Win32Backend>(watcher);
    }
#endif
    return std::make_unique<PollBackend>(watcher);
  }

  /** watchBackends() → string[]: WATCH_BACKENDS, the platform's default first. */
  static Napi::Value bindWatchBackends(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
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
   *            directories, leading, alwaysStat, ref, backend, waitForGit, gitState, gitTracked, since, snapshot: path
   * | Uint8Array, snapshotKey } Paths are absolute, forward-slash normalized. `roots` are the trees to watch by the
   * rules; `files` (null: none) the files watched whatever the rules say.
   */
  static Napi::Value bindWatchStart(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon == nullptr) [[unlikely]] {
      return Napi::Number::New(env, WATCH_HANDLE_INVALID);
    }

    if (!info[0].IsObject() || !info[1].IsFunction()) [[unlikely]] {
      Napi::TypeError::New(env, "watchStart: expected (config: object, onChange: function)")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    // Every field and list element read before any is used: once a read throws, a later conversion (ToBoolean,
    // Utf8Value) aborts the process.
    const auto cfg = info[0].As<Napi::Object>();
    const Napi::Value roots = cfg.Get("roots");
    const Napi::Value files = cfg.Get("files");
    const Napi::Value ignore = cfg.Get("ignore");
    const Napi::Value followSymlinks = cfg.Get("followSymlinks");
    const Napi::Value directories = cfg.Get("directories");
    const Napi::Value waitForGit = cfg.Get("waitForGit");
    const Napi::Value gitState = cfg.Get("gitState");
    const Napi::Value gitTracked = cfg.Get("gitTracked");
    const Napi::Value pollIntervalMs = cfg.Get("pollIntervalMs");
    const Napi::Value debounceMs = cfg.Get("debounceMs");
    const Napi::Value maxDebounceMs = cfg.Get("maxDebounceMs");
    const Napi::Value leading = cfg.Get("leading");
    const Napi::Value alwaysStat = cfg.Get("alwaysStat");
    const Napi::Value ref = cfg.Get("ref");
    const Napi::Value backendName = cfg.Get("backend");
    const Napi::Value since = cfg.Get("since");
    const Napi::Value snapshot = cfg.Get("snapshot");
    const Napi::Value snapshotKey = cfg.Get("snapshotKey");
    std::vector<std::string> rootPaths = watch_read_path_array_(roots);
    std::shared_ptr<const std::unordered_set<std::string>> members = watch_members_(files);
    if (env.IsExceptionPending()) [[unlikely]] {
      return env.Undefined();
    }

    auto * watcher = new Watcher(env, addon);
    watcher->setOnChange(info[1].As<Napi::Function>());
    if (info.Length() > 2 && info[2].IsFunction()) {
      watcher->setOnError(info[2].As<Napi::Function>());
    }
    watcher->configure(
      std::move(rootPaths),
      std::move(members),
      watch_ignore_(ignore),
      followSymlinks.ToBoolean().Value(),
      directories.ToBoolean().Value(),
      waitForGit.ToBoolean().Value(),
      gitState.ToBoolean().Value(),
      gitTracked.ToBoolean().Value()
    );
    watcher->setDelivery(
      watch_read_u32_(pollIntervalMs, WATCH_DEFAULT_POLL_INTERVAL_MS),
      watch_read_u32_(debounceMs, WATCH_DEFAULT_DEBOUNCE_MS),
      watch_read_u32_(maxDebounceMs, WATCH_DEFAULT_MAX_DEBOUNCE_MS),
      leading.ToBoolean().Value(),
      alwaysStat.ToBoolean().Value()
    );
    watcher->setRef(ref.ToBoolean().Value());
    if (since.IsNumber()) {
      const double sinceMs = since.As<Napi::Number>().DoubleValue();
      if (std::isfinite(sinceMs)) {
        watcher->setSince(sinceMs);  // compared with each file's mtimeMs as Node computes it, on every platform
      }
    }
    if (snapshotKey.IsString()) {
      watcher->setSnapshotKey(snapshotKey.As<Napi::String>().Utf8Value());
    }
    if (snapshot.IsString()) {
      watcher->setSnapshot(snapshot.As<Napi::String>().Utf8Value(), std::string());
    } else if (snapshot.IsTypedArray()) {
      const auto bytes = snapshot.As<Napi::Uint8Array>();
      // Copied: the caller may change or transfer its buffer while the start task reads it.
      watcher->setSnapshot(
        std::string(), std::string(reinterpret_cast<const char *>(bytes.Data()), bytes.ByteLength())
      );
    }

    // A name, never coerced: a coercion runs JS that may throw.
    std::string backend = backendName.IsString() ? backendName.As<Napi::String>().Utf8Value() : std::string("poll");
    // Made before the name moves: arguments are evaluated in no set order (MSVC: right to left).
    std::unique_ptr<IWatchBackend> made = watch_make_backend_(backend, watcher);
    watcher->attachBackend(std::move(made), std::move(backend));
    watcher->start();

    const int32_t handle = addon->nextWatchHandle_++;
    watcher->setHandleKey(handle);
    addon->heldWatchers.emplace(handle, watcher);
    return Napi::Number::New(env, handle);
  }

  /** watchClose(handle) — idempotent; resolves once the watcher's OS resources are freed (an unknown handle: at once).
   */
  static Napi::Value bindWatchClose(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) [[likely]] {
        // Leave it in heldWatchers — close() begins the async handle teardown and the
        // watcher self-unregisters (+ self-deletes) in onHandleClosed. Keeping it
        // registered until then lets env teardown account for still-draining watchers.
        it->second->close(deferred);
        return deferred.Promise();
      }
    }
    deferred.Resolve(env.Undefined());
    return deferred.Promise();
  }

  /** watchSetTargets(handle, roots[], files[]|null) — replace the trees and the files in place. */
  static Napi::Value bindWatchSetTargets(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      const auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        // Both lists are read whole before the watcher changes: a getter that throws leaves its targets as they were.
        std::vector<std::string> roots = watch_read_path_array_(info[1]);
        std::shared_ptr<const std::unordered_set<std::string>> members = watch_members_(info[2]);
        if (env.IsExceptionPending()) [[unlikely]] {
          return env.Undefined();
        }
        it->second->updateTargets(std::move(roots), std::move(members));
      }
    }
    return env.Undefined();
  }

  /** watchWriteSnapshot(root, snapshotPath, ignore, followSymlinks) → Promise<string> */
  static Napi::Value bindWatchWriteSnapshot(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsString() || !info[1].IsString()) [[unlikely]] {
      Napi::TypeError::New(env, "watchWriteSnapshot: expected (root: string, snapshotPath: string, ...)")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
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
    const auto env = info.Env();
    if (!info[0].IsString() || !info[1].IsString()) [[unlikely]] {
      Napi::TypeError::New(env, "watchEventsSince: expected (root: string, snapshotPath: string, ...)")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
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
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto promise = deferred.Promise();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        it->second->barrier(deferred);
        return promise;
      }
    }
    deferred.Resolve(env.Undefined());
    return promise;
  }

  /** watchSetRef(handle, keepAlive) */
  static Napi::Value bindWatchSetRef(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      const auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        it->second->setRef(info[1].ToBoolean().Value());
      }
    }
    return env.Undefined();
  }

  /** `watchSetHold(handle, paused, busy)`: the JS pause and a settling async listener. */
  static Napi::Value bindWatchSetHold(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const int32_t handle = info[0].As<Napi::Number>().Int32Value();
      const auto it = addon->heldWatchers.find(handle);
      if (it != addon->heldWatchers.end()) {
        it->second->setHold(info[1].ToBoolean().Value(), info[2].ToBoolean().Value());
      }
    }
    return env.Undefined();
  }

  /** `watchIsListed(handle, path)` → whether the watcher watches `path` (absolute, '/') as a listed file. */
  static Napi::Value bindWatchIsListed(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        return Napi::Boolean::New(env, it->second->isListed(info[1].As<Napi::String>().Utf8Value()));
      }
    }
    return Napi::Boolean::New(env, false);
  }

  /** `watchBackend(handle)` → the backend running now ("poll" once a limit swapped it), or undefined once closed. */
  static Napi::Value bindWatchBackend(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        return Napi::String::New(env, it->second->backendName());
      }
    }
    return env.Undefined();
  }

  /** `watchSnapshot(handle, list)` → Promise<Buffer | string[]>: the baseline as a snapshot, or with `list` its
   *  paths, once every change before the call is delivered; rejected once closed. */
  static Napi::Value bindWatchSnapshot(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto promise = deferred.Promise();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        it->second->snapshot(deferred, info[1].ToBoolean().Value());
        return promise;
      }
    }
    deferred.Reject(Napi::Error::New(env, "Watcher is closed").Value());
    return promise;
  }

  /** `watchPending(handle, inboxed)` → the paths the core holds undelivered now (internal: the tests' "reached and
   *  held"); with `inboxed`, those still in the inbox, which the loop thread has not taken in. */
  static Napi::Value bindWatchPending(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        const std::vector<std::string> paths =
          info[1].ToBoolean().Value() ? it->second->inboxedPaths() : it->second->pendingPaths();
        auto arr = Napi::Array::New(env, paths.size());
        for (size_t i = 0; i < paths.size(); ++i) {
          arr.Set(static_cast<uint32_t>(i), watch_js_path(env, paths[i]));
        }
        return arr;
      }
    }
    return Napi::Array::New(env, 0);
  }

  /** `watchStartTaskDone(handle)` → whether the start task has ended, the loop thread not yet having taken its end
   *  in (internal: tests). */
  static Napi::Value bindWatchStartTaskDone(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * addon = AddonData::get(env);
    if (addon != nullptr) [[likely]] {
      const auto it = addon->heldWatchers.find(info[0].As<Napi::Number>().Int32Value());
      if (it != addon->heldWatchers.end()) {
        return Napi::Boolean::New(env, it->second->startTaskDone());
      }
    }
    return Napi::Boolean::New(env, false);
  }

}  // namespace fast_fs_hash

#endif
