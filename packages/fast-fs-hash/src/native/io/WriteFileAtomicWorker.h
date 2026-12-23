#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_WORKER_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_WORKER_H

#include "core/includes.h"
#include "core/AddonWorker.h"
#include "io/write-file-atomic.h"

namespace fast_fs_hash {

  inline Napi::Error fsh_atomic_write_error(Napi::Env env, const FshAtomicWrite & write, int error) {
    return fsh_system_error(env, error, "writeFileAtomic", write.path);
  }

  /** {@link FshAtomicWrite} on a pool thread, with bytes of its own: JS may change its buffer meanwhile. */
  class WriteFileAtomicWorker final : public AddonWorker {
   public:
    WriteFileAtomicWorker(Napi::Env env, Napi::Promise::Deferred deferred, FshAtomicWrite write, std::string data) :
      AddonWorker(env, deferred), write_(std::move(write)), data_(std::move(data)) {
      this->walk = this->data_.size() >= READ_BUFFER_SIZE;
    }

   protected:
    void Execute() override {
      this->result_ = this->write_.run(this->data_.data(), this->data_.size());
      this->signal();
    }

    void OnOK() override {
      const Napi::Env jsEnv(this->env);
      if (this->result_ < 0) {
        this->deferred.Reject(fsh_atomic_write_error(jsEnv, this->write_, this->result_).Value());
        return;
      }
      this->deferred.Resolve(Napi::Boolean::New(jsEnv, this->result_ == 1));
    }

   private:
    FshAtomicWrite write_;
    std::string data_;
    int result_ = 0;
  };

}  // namespace fast_fs_hash

#endif
