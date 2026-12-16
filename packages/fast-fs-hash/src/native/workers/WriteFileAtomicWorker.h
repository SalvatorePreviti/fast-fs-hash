#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_WORKER_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_WORKER_H

#include "includes.h"
#include "AddonWorker.h"
#include "io/write-file-atomic.h"

namespace fast_fs_hash {

  /**
   * Write a file through a temp + rename on a pool thread — see {@link fsh_write_file_atomic}.
   *
   * The bytes are copied into the worker rather than borrowed: the JS side is free to mutate or drop the
   * buffer the moment this returns a promise, and the write happens later, on another thread.
   *
   * Resolves to what happened, and never rejects: writing a cache file is something a caller decides
   * how to survive — retry, fall back, carry on — and an exception makes the common recoverable case
   * (a sibling process wrote the identical bytes first) look like a defect.
   */
  class WriteFileAtomicWorker final : public AddonWorker {
   public:
    WriteFileAtomicWorker(
      Napi::Env env, Napi::Promise::Deferred deferred, std::string path, std::string data, bool onlyIfChanged
    ) :
      AddonWorker(env, deferred), path_(std::move(path)), data_(std::move(data)), onlyIfChanged_(onlyIfChanged) {}

   protected:
    void Execute() override {
      const char * const path = this->path_.c_str();
      const char * const data = this->data_.data();
      const size_t len = this->data_.size();
      if (len >= READ_BUFFER_SIZE) {
        ThreadPool::long_walk();
      }
      if (this->onlyIfChanged_ && fsh_file_content_equals(path, data, len)) {
        this->result_ = FshWriteFileResult::UNCHANGED;
        this->signal();
        return;
      }
      const char * error = fsh_write_file_atomic(path, data, len);
      if (error == nullptr) [[likely]] {
        this->result_ = FshWriteFileResult::WRITTEN;
        this->signal();
        return;
      }
      // A concurrent writer of the SAME bytes leaves the caller with what it wanted, so it is not a
      // failure — unlike a write that failed and left the wrong bytes, which is the only "failed".
      this->result_ = fsh_file_content_equals(path, data, len) ? FshWriteFileResult::RACED : FshWriteFileResult::FAILED;
      this->signal();
    }

    void OnOK() override {
      this->deferred.Resolve(Napi::Number::New(Napi::Env(this->env), static_cast<int32_t>(this->result_)));
    }

   private:
    std::string path_;
    std::string data_;
    bool onlyIfChanged_;
    FshWriteFileResult result_ = FshWriteFileResult::WRITTEN;
  };

}  // namespace fast_fs_hash

#endif
