#ifndef _FAST_FS_HASH_CACHE_OPEN_LOCK_ONLY_H
#define _FAST_FS_HASH_CACHE_OPEN_LOCK_ONLY_H

#include <string>

#include "../file-hash-cache-format.h"
#include "AddonWorker.h"

namespace fast_fs_hash {

  /**
   * Acquire an exclusive lock on the cache file without reading or writing.
   *
   * Same lock primitive as {@link CacheOpen} (FfshFile::open_locked → flock /
   * LockFileEx) so a "lock-only" session correctly mutually excludes against
   * both other lock-only sessions and full open() sessions on the same path.
   *
   * Resolves with napi_undefined. Result fields on CacheStateBuf:
   *   - status     = MISSING on success (lock held, no data read),
   *                  LOCK_FAILED on timeout/cancel.
   *   - fileHandle = held fd registered with AddonData (or INVALID on failure).
   *   - cacheFileStat0/1 = unchanged; lock-only sessions ignore them.
   */
  class CacheOpenLockOnly final : public AddonWorker {
   public:
    CacheOpenLockOnly(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      CacheStateBuf * state,
      Napi::ObjectReference && stateRef,
      const char * cachePath,
      int timeoutMs
    ) :
      AddonWorker(env, deferred),
      state_(state),
      timeoutMs_(timeoutMs),
      cachePath_(cachePath),
      stateRef_(std::move(stateRef)) {
      this->cancel_.cancelByte_ = state->cancelByte();
      AddonData * d = this->addon;
      if (d) {
        d->active_cancels.add(&this->cancel_);
      }
    }

    ~CacheOpenLockOnly() override {
      AddonData * d = this->addon;
      if (d) {
        d->active_cancels.remove(&this->cancel_);
      }
      this->cancel_.fire();
    }

    void Start() { this->Queue(); }

    void Execute() override {
      AddonData * d = this->addon;
      if (this->cancel_.is_fired() || d->pool.is_shutdown()) [[unlikely]] {
        this->lockFailed_ = true;
        this->signal();
        return;
      }
      this->lockedFile_ = FfshFile::open_locked(this->cachePath_.c_str(), this->timeoutMs_, &this->cancel_);
      if (!this->lockedFile_) [[unlikely]] {
        this->lockFailed_ = true;
      }
      this->signal();
    }

    void OnOK() override {
      Napi::Env napiEnv = Napi::Env(this->env);
      Napi::HandleScope scope(napiEnv);

      CacheStateBuf * state = this->state_;

      if (this->lockFailed_) [[unlikely]] {
        state->status = static_cast<uint32_t>(CacheStatus::LOCK_FAILED);
        state->fileHandle = FFSH_FILE_HANDLE_INVALID;
        this->deferred.Resolve(napiEnv.Undefined());
        return;
      }

      state->status = static_cast<uint32_t>(CacheStatus::MISSING);
      const int32_t fh = this->addon->registerHeldFile(std::move(this->lockedFile_));
      state->fileHandle = fh;
      this->deferred.Resolve(napiEnv.Undefined());
    }

   private:
    CacheStateBuf * state_;
    int timeoutMs_;
    const std::string cachePath_;  // owned: the path no longer lives in stateBuf

    FfshFile::LockCancel cancel_;
    FfshFile lockedFile_;
    bool lockFailed_ = false;

    Napi::ObjectReference stateRef_;
  };

}  // namespace fast_fs_hash

#endif
