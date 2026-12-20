#ifndef _FAST_FS_HASH_ADDON_WORKER_H
#define _FAST_FS_HASH_ADDON_WORKER_H

#include "core/AddonData.h"
#include "core/napi-helpers.h"

namespace fast_fs_hash {

  /**
   * Async work with completion signaled back to the JS thread.
   *
   * Subclasses implement:
   *   Execute() — runs on a worker thread, must call signal() when complete.
   *   OnOK() — runs on the JS thread after successful completion.
   *
   * IMPORTANT: After signal(), `this` may be deleted by the JS thread
   * at any time. Do not access any member after calling it.
   *
   * Use Queue() to run on the compute ThreadPool.
   */
  class AddonWorker : public AddonTask {
   public:
    AddonWorker(Napi::Env pEnv, Napi::Promise::Deferred pDeferred, bool pWalk = false) noexcept :
      deferred(pDeferred), addon(AddonData::get(pEnv)), env(pEnv) {
      this->walk = pWalk;
    }

    /** Queue on the compute thread pool. Ref's the event loop handle. Where reading the arguments threw, nothing runs:
     *  the promise rejects with that. */
    void Queue() {
      AddonData * addonData = this->addon;
      if (addonData == nullptr || Napi::Env(this->env).IsExceptionPending()) [[unlikely]] {
        fsh_reject_pending(Napi::Env(this->env), this->deferred);
        delete this;
        return;
      }
      addonData->ref_pending();
      addonData->pool.enqueue(*this);
    }

    void run() noexcept override { this->Execute(); }

   protected:
    Napi::Promise::Deferred deferred;
    AddonData * addon;
    napi_env env;

    virtual void Execute() = 0;
    virtual void OnOK() = 0;
    virtual void OnError(const Napi::Error & error) { this->deferred.Reject(error.Value()); }

    /** Signal successful completion. `this` may be deleted after this call. */
    void signal() {
      AddonData * addonData = this->addon;
      if (addonData == nullptr) [[unlikely]] {
        delete this;
        return;
      }
      ThreadPool::end_long_task();

      AddonWorker * head = addonData->head.load(std::memory_order_relaxed);
      for (;;) {
        this->next_ = head;
        if (addonData->head.compare_exchange_weak(head, this, std::memory_order_release, std::memory_order_relaxed))
          [[likely]] {
          break;
        }
        cpu_pause();
      }

      uv_async_send(addonData->async);
    }

    /** Signal error + completion. `this` may be deleted after this call. */
    void signal(const char * error) {
      this->error_ = error;
      this->signal();
    }

   private:
    friend struct AddonData;

    const char * error_ = nullptr;
  };

}  // namespace fast_fs_hash

#endif
