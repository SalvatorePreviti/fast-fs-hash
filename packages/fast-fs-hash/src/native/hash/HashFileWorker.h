/**
 * Async worker that hashes a single file entirely off the main thread.
 *
 * Supports:
 *  - Optional external output buffer (writes 16-byte digest at a given offset)
 *  - One-shot fast path for small files (< 128 KiB)
 */

#ifndef _FAST_FS_HASH_HASH_FILE_WORKER_H
#define _FAST_FS_HASH_HASH_FILE_WORKER_H

#include "core/includes.h"
#include "io/FfshFile.h"
#include "core/AddonWorker.h"

class HashFileWorker final : public fast_fs_hash::AddonWorker {
 public:
  HashFileWorker(Napi::Env env, Napi::Promise::Deferred deferred, std::string path, bool throw_on_error = true) :
    AddonWorker(env, deferred), path_(std::move(path)), throw_on_error_(throw_on_error) {}

  /** Attach an externally-owned output buffer — the digest is written at
   *  `offset` into the referenced typed array in OnOK (JS thread), NOT on the
   *  pool thread, so a detach/resize while the promise is pending can't corrupt
   *  freed memory. Bounds are re-checked against the live buffer in OnOK. */
  void setExternalOutput(uint32_t offset, Napi::ObjectReference ref) {
    this->output_offset_ = offset;
    this->output_ref_ = std::move(ref);
    this->has_external_ = true;
  }

  static_assert(
    fast_fs_hash::READ_BUFFER_SIZE <= fast_fs_hash::ThreadPool::THREAD_STACK_SIZE - (64 * 1024),
    "read buffer exceeds pool thread usable stack"
  );

 protected:
  void Execute() override {
    fast_fs_hash::FfshFile file(this->path_.c_str());
    if (!file) [[unlikely]] {
      if (this->throw_on_error_) {
        this->signal("hashFile: cannot open file");
      } else {
        this->signal();
      }
      return;
    }

    alignas(64) uint8_t rbuf[fast_fs_hash::READ_BUFFER_SIZE];

    // Try one-shot for small files.
    const int64_t n = file.read_at_most(rbuf, fast_fs_hash::READ_BUFFER_SIZE);
    if (n < 0) [[unlikely]] {
      if (this->throw_on_error_) {
        this->signal("hashFile: read error");
      } else {
        this->signal();
      }
      return;
    }

    const auto bytes = static_cast<size_t>(n);
    if (bytes < fast_fs_hash::READ_BUFFER_SIZE) [[likely]] {
      // Entire file in one read — one-shot hash (fast path).
      XXH128_canonicalFromHash(reinterpret_cast<XXH128_canonical_t *>(this->digest_), XXH3_128bits(rbuf, bytes));
    } else {
      // Large file — streaming. Prefetch the remainder to EOF while we hash buf 0.
      file.advise_read(static_cast<int64_t>(bytes), 0);
      fast_fs_hash::ThreadPool::long_task();
      XXH3_state_t state;
      XXH3_128bits_reset(&state);
      XXH3_128bits_update(&state, rbuf, bytes);

      for (;;) {
        const int64_t readMore = file.read(rbuf, fast_fs_hash::READ_BUFFER_SIZE);
        if (readMore <= 0) [[unlikely]] {
          if (readMore < 0) {
            if (this->throw_on_error_) {
              this->signal("hashFile: read error");
            } else {
              this->signal();
            }
            return;
          }
          break;
        }
        XXH3_128bits_update(&state, rbuf, static_cast<size_t>(readMore));
      }

      XXH128_canonicalFromHash(reinterpret_cast<XXH128_canonical_t *>(this->digest_), XXH3_128bits_digest(&state));
    }

    this->hashed_ = true;
    // The digest lives in digest_; the external buffer is written in OnOK on
    // the JS thread (digest_ stays zero when the file couldn't be hashed).
    this->signal();
  }

  void OnOK() override {
    const auto env = Napi::Env(this->env);
    const Napi::HandleScope scope(env);
    if (this->has_external_) {
      // Re-resolve the backing store on the JS thread: the ArrayBuffer may have
      // been detached/resized while the async op was pending. digest_ is zeroed
      // at construction, so the not-hashed (throwOnError=false) case writes zero.
      auto out = this->output_ref_.Value().As<Napi::Uint8Array>();
      uint8_t * bytes = out.Data();
      const size_t len = out.ByteLength();
      if ((bytes != nullptr) && static_cast<size_t>(this->output_offset_) + 16 <= len) {
        memcpy(bytes + this->output_offset_, this->digest_, 16);
      }
      this->deferred.Resolve(out);
    } else {
      this->deferred.Resolve(Napi::Buffer<uint8_t>::Copy(env, this->digest_, 16));
    }
  }

 private:
  std::string path_;
  bool throw_on_error_;
  bool has_external_ = false;
  bool hashed_ = false;
  uint32_t output_offset_ = 0;
  Napi::ObjectReference output_ref_;
  uint8_t digest_[16] = {};
};

#endif
