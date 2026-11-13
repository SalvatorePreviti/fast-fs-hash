#ifndef _FAST_FS_HASH_ADDON_DATA_H
#define _FAST_FS_HASH_ADDON_DATA_H

#include "ThreadPool.h"
#include "../io/FfshFile.h"
#include <uv.h>
#include <memory>
#include <unordered_map>
#include <vector>

namespace fast_fs_hash {

  class AddonWorker;
  class Watcher;
  struct SourceTextData;
  class ResolutionNamespace;

  /**
   * Per-addon-instance state. One per napi_env.
   *
   * Uses a raw uv_async_t for pool→JS completion signaling.
   * The handle is ref'd while AddonWorkers are in-flight so the
   * event loop stays alive until all results are delivered.
   */
  struct AddonData {
    ThreadPool pool;
    uv_async_t * async;
    std::atomic<AddonWorker *> head{nullptr};
    std::atomic<int> pending{0};
    napi_async_cleanup_hook_handle cleanup_hook_ = nullptr;

    /** JS env — JS/loop-thread-only, so no synchronization is needed on it. */
    napi_env env_ = nullptr;
    /** Async resource for drain_cb_'s callback scope. Held once (not re-created
     *  per drain) to avoid async_hooks churn; resource_ref_ pins its object. */
    napi_async_context async_context_ = nullptr;
    napi_ref async_resource_ref_ = nullptr;
    /** Set true at the start of async_cleanup_hook_. Guards drain_cb_ against
     *  calling napi functions (Resolve/Reject) after the env starts tearing
     *  down. uv_async_send may queue a drain callback that fires during loop
     *  flush AFTER the cleanup hook returns — without this flag, those late
     *  callbacks invoke napi_resolve_deferred on a closing env and produce a
     *  fatal `ThrowAsJavaScriptException` on the worker thread. */
    std::atomic<bool> closing{false};

    /** Active lock cancels — JS-thread-only list. fire_all() before pool.shutdown()
     *  to unblock threads polling on flock(LOCK_NB) (POSIX) or LockFileEx (Win32). */
    FfshFile::LockCancelList active_cancels;

    /** RAII file handles held by JS for this env — closed on cleanup or erase.
     *  All operations are JS-thread-only (register in OnOK, take/close in binding/close). */
    std::unordered_map<int32_t, FfshFile> heldFiles;

    /**
     * Shared buffers this env has handed to V8 as external strings, kept alive until the env goes away.
     *
     * Not a finalizer, which is what this would normally be: node's external-string resource calls back
     * through its `napi_env` when V8 disposes the string, and at isolate teardown that env is already
     * destroyed — a use-after-free that segfaults reliably. A string cannot outlive its isolate, so
     * pinning per env is the tightest bound that is actually observable. JS-thread-only, like heldFiles.
     */
    std::vector<std::shared_ptr<const SourceTextData>> heldSourceText;

    /** Pin `text` for this env's lifetime, once. Linear scan: one entry per distinct file loaded. */
    void holdSourceText(const std::shared_ptr<const SourceTextData> & text) {
      for (const auto & held : this->heldSourceText) {
        if (held == text) {
          return;
        }
      }
      this->heldSourceText.push_back(text);
    }

    /**
     * Resolution namespaces this env opened, kept alive until it goes away.
     *
     * The entries are strong and deliberately outlive the isolate that computed them — that is what
     * makes them worth having — so nothing here is reclaimable by a garbage collector. This is the
     * owner instead: a namespace lives while some env holds it, and its whole map is freed when the
     * last one is torn down. JS-thread-only, like heldSourceText.
     */
    std::vector<std::shared_ptr<ResolutionNamespace>> heldResolutions;

    /** Hold `ns` for this env's lifetime, once. Linear scan: one entry per distinct key scheme. */
    void holdResolutions(const std::shared_ptr<ResolutionNamespace> & ns) {
      for (const auto & held : this->heldResolutions) {
        if (held == ns) {
          return;
        }
      }
      this->heldResolutions.push_back(ns);
    }

    /** Live watchers keyed by an int32 handle stored in the JS wrapper.
     *  JS-thread-only. The map owns each Watcher*; normal close() erases it and
     *  the watcher self-deletes once its uv handles close. Env teardown
     *  force-closes any survivors (see async_cleanup_hook_). */
    std::unordered_map<int32_t, Watcher *> heldWatchers;
    int32_t nextWatchHandle_ = 1;

    /** During env teardown: how many watchers are still draining their uv handles.
     *  The addon's own `async` handle (whose close finalizes the env) is not closed
     *  until this hits 0, so no watcher is deleted against a half-torn-down env. */
    size_t teardownWatchers_ = 0;

    /** Called on the loop thread as each teardown watcher finishes closing; closes
     *  the addon async (completing env teardown) once the last one is gone. */
    void onTeardownWatcherClosed_() noexcept;

    /** Register a locked file, transferring ownership to this map. JS thread only.
     *  Returns the raw fd value (for embedding in the JS-side header). */
    int32_t registerHeldFile(FfshFile && file) noexcept {
      const auto key = static_cast<int32_t>(file.fd);
      if (key < 0) [[unlikely]] {
        return FFSH_FILE_HANDLE_INVALID;
      }
      // Overwrite, not emplace: a stale entry for a reused fd number must not
      // shadow the live handle, or its lock leaks.
      this->heldFiles.insert_or_assign(key, std::move(file));
      return key;
    }

    /** Take ownership of a held file back from JS (e.g. before passing to CacheWriter).
     *  Returns the FfshFile (caller owns it). JS thread only. */
    FfshFile takeHeldFile(int32_t key) noexcept {
      FfshFile result;
      if (key == FFSH_FILE_HANDLE_INVALID) [[unlikely]] {
        return result;
      }
      const auto it = this->heldFiles.find(key);
      if (it != this->heldFiles.end()) {
        result = std::move(it->second);
        this->heldFiles.erase(it);
      }
      return result;
    }

    /** Close and unregister a held file. JS thread only. */
    void closeHeldFile(int32_t key) noexcept {
      if (key == FFSH_FILE_HANDLE_INVALID) [[unlikely]] {
        return;
      }
      const auto it = this->heldFiles.find(key);
      if (it != this->heldFiles.end()) {
        it->second.unlock_close();  // explicit unlock so the release isn't lagged
        this->heldFiles.erase(it);
      }
    }

    /** Retrieve the AddonData for the current napi_env. */
    static FSH_FORCE_INLINE AddonData * get(napi_env env) noexcept {
      void * data = nullptr;
      napi_get_instance_data(env, &data);
      return static_cast<AddonData *>(data);
    }

    static void init(napi_env env);

    /** Ref the event loop handle so Node.js stays alive while workers are pending.
     *  JS-thread-only. */
    FSH_FORCE_INLINE void ref_pending() noexcept {
      if (this->pending.fetch_add(1, std::memory_order_relaxed) == 0) {
        uv_ref(reinterpret_cast<uv_handle_t *>(this->async));
      }
    }

    /** Unref the event loop handle when a worker completes.
     *  JS-thread-only. */
    FSH_FORCE_INLINE void unref_pending() noexcept {
      if (this->pending.fetch_sub(1, std::memory_order_relaxed) == 1) {
        uv_unref(reinterpret_cast<uv_handle_t *>(this->async));
      }
    }

   private:
    static void drain_cb_(uv_async_t * handle);
    static void async_cleanup_hook_(napi_async_cleanup_hook_handle hook, void * data);
    static void on_async_close_(uv_handle_t * handle);
  };

}  // namespace fast_fs_hash

#endif
