/**
 * AddonData implementation. Include after AddonWorker.h.
 */

#ifndef _FAST_FS_HASH_ADDON_DATA_IMPL_H
#define _FAST_FS_HASH_ADDON_DATA_IMPL_H

#include "AddonWorker.h"
#include "../watch/Watcher.h"

namespace fast_fs_hash {

  inline void AddonData::init(napi_env env) {
    auto * d = new (std::nothrow) AddonData();
    if (!d) [[unlikely]] {
      napi_throw_error(env, nullptr, "fast-fs-hash: out of memory allocating AddonData");
      return;
    }

    auto * handle = new (std::nothrow) uv_async_t();
    if (!handle) [[unlikely]] {
      delete d;
      napi_throw_error(env, nullptr, "fast-fs-hash: out of memory allocating async handle");
      return;
    }

    uv_loop_t * loop;
    napi_get_uv_event_loop(env, &loop);
    handle->data = d;
    d->async = handle;
    uv_async_init(loop, handle, drain_cb_);
    uv_unref(reinterpret_cast<uv_handle_t *>(handle));

    // Stable async resource reused by every drain_cb_ callback scope.
    d->env_ = env;
    napi_value resource;
    napi_create_object(env, &resource);
    napi_value resourceName;
    napi_create_string_utf8(env, "fast_fs_hash", NAPI_AUTO_LENGTH, &resourceName);
    napi_async_init(env, resource, resourceName, &d->async_context_);
    napi_create_reference(env, resource, 1, &d->async_resource_ref_);

    napi_set_instance_data(env, d, nullptr, nullptr);
    napi_add_async_cleanup_hook(env, async_cleanup_hook_, d, nullptr);
  }

  inline void AddonData::drain_cb_(uv_async_t * handle) {
    auto * d = static_cast<AddonData *>(handle->data);

    // Late callbacks after cleanup started can hit a tearing-down env. The
    // cleanup hook owns the head list at that point — bail without touching
    // napi (no Resolve/Reject) to avoid a fatal ThrowAsJavaScriptException.
    if (d->closing.load(std::memory_order_acquire)) [[unlikely]] {
      return;
    }

    AddonWorker * head = d->head.exchange(nullptr, std::memory_order_acquire);
    if (!head) [[unlikely]] {
      return;
    }

    // All workers on this list share one napi_env (instance data is per-env).
    Napi::Env env(head->env);
    Napi::HandleScope scope(env);

    // Without an open callback scope, resolving a Deferred from a raw uv callback
    // doesn't drain V8 microtasks, so awaits hang until unrelated loop activity
    // flushes them (reliable on Node 26+). See napi_open_callback_scope.
    napi_value asyncResource;
    napi_get_reference_value(env, d->async_resource_ref_, &asyncResource);
    napi_callback_scope callbackScope;
    napi_open_callback_scope(env, asyncResource, d->async_context_, &callbackScope);

    while (head) {
      auto * next = static_cast<AddonWorker *>(head->next_);
      {
        // Per-worker scope: a batch can settle thousands of promises — one shared
        // scope would keep every result's handles alive until the batch finished.
        Napi::HandleScope workerScope(env);
        if (head->error_) {
          head->OnError(Napi::Error::New(env, head->error_));
        } else {
          head->OnOK();
        }
        // A pending exception (e.g. OOM in OnOK) silently no-ops every later
        // Resolve/Reject, hanging those promises. Surface it as uncaughtException
        // (which also clears it) so the rest of the batch still settles.
        if (env.IsExceptionPending()) [[unlikely]] {
          Napi::Error pendingError = env.GetAndClearPendingException();
          napi_fatal_exception(env, pendingError.Value());
        }
      }
      d->unref_pending();
      delete head;
      head = next;
    }

    napi_close_callback_scope(env, callbackScope);
  }

  inline void AddonData::async_cleanup_hook_(napi_async_cleanup_hook_handle hook, void * data) {
    auto * d = static_cast<AddonData *>(data);

    // Publish closing BEFORE shutting down the pool. Pool threads may signal()
    // during drain and queue uv_async_send; drain_cb_ now bails on this flag.
    d->closing.store(true, std::memory_order_release);

    d->active_cancels.fire_all();
    d->pool.shutdown();

    // Force-close every still-registered watcher. The pool is down, so no scan can
    // run; detach JS refs while the env is valid, then begin uv_close. Each watcher
    // self-unregisters + self-deletes in onHandleClosed (which invalidates the
    // map), so snapshot the pointers first. CRUCIAL: the addon's own `async` handle
    // (whose close calls napi_remove_async_cleanup_hook and finalizes the env) is
    // NOT closed until every watcher's uv handles have drained — closing it early
    // would tear down the env with watcher handles still open (a teardown UAF).
    std::vector<Watcher *> live;
    live.reserve(d->heldWatchers.size());
    for (auto & kv : d->heldWatchers) {
      live.push_back(kv.second);
    }
    d->teardownWatchers_ = live.size();
    for (auto * w : live) {
      w->detachRefs();
      w->forceCloseAtTeardown();
    }

    AddonWorker * head = d->head.exchange(nullptr, std::memory_order_acquire);
    while (head) {
      auto * next = static_cast<AddonWorker *>(head->next_);
      delete head;
      head = next;
    }

    // Close any locked files still held by this env (e.g., abandoned FileHashCache instances).
    // FfshFile destructors release locks and close fds.
    d->heldFiles.clear();

    // Release this env's external-string buffers. Safe here and not a moment later: V8 disposes the
    // strings without ever reading their characters again, and no JS can run on a closing env.
    d->heldSourceText.clear();

    // And this env's resolution namespaces: the last holder frees the entries, which is the only thing
    // that bounds a cache whose whole value is outliving the isolate that filled it.
    d->heldResolutions.clear();

    // Release the drain callback-scope resource while the env is still valid.
    if (d->async_context_) {
      napi_async_destroy(d->env_, d->async_context_);
    }
    if (d->async_resource_ref_) {
      napi_delete_reference(d->env_, d->async_resource_ref_);
    }

    d->cleanup_hook_ = hook;
    if (d->teardownWatchers_ == 0) {
      uv_close(reinterpret_cast<uv_handle_t *>(d->async), on_async_close_);
    }
    // Otherwise onTeardownWatcherClosed_ closes `async` once the last watcher is gone.
  }

  inline void AddonData::onTeardownWatcherClosed_() noexcept {
    if (--this->teardownWatchers_ == 0) {
      uv_close(reinterpret_cast<uv_handle_t *>(this->async), on_async_close_);
    }
  }

  inline void AddonData::on_async_close_(uv_handle_t * handle) {
    auto * d = static_cast<AddonData *>(handle->data);
    delete reinterpret_cast<uv_async_t *>(handle);
    auto hook = d->cleanup_hook_;
    delete d;
    napi_remove_async_cleanup_hook(hook);
  }

}  // namespace fast_fs_hash

#endif
