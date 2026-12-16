#ifndef _FAST_FS_HASH_HASH_SEQUENTIAL_WORKER_H
#define _FAST_FS_HASH_HASH_SEQUENTIAL_WORKER_H

#include <utility>

#include "includes.h"
#include "AlignedPtr.h"
#include "PathIndex.h"
#include "FfshFile.h"
#include "AddonWorker.h"

/**
 * Async worker for sequential file hashing on the pool thread.
 *
 * Two modes:
 *
 * 1. **Instance mode** (setState): streams file data directly into the
 *    caller's XXH3_state_t on the pool thread. Safe because JS does not
 *    touch the state while the promise is pending.
 *
 * 2. **Static/digest mode** (setExternalOutput): uses a local
 *    XXH3_state_t, finalizes the digest, and writes 16 bytes to the
 *    caller-provided output buffer.
 *
 * When throw_on_error is false, files that cannot be opened or read
 * are silently skipped.
 *
 * Resolves with null (instance mode) or the output buffer (static mode).
 */
class HashSequentialWorker final : public fast_fs_hash::AddonWorker {
 public:
  HashSequentialWorker(Napi::Env env, Napi::Promise::Deferred deferred, bool throw_on_error = true) :
    AddonWorker(env, deferred), throw_on_error_(throw_on_error) {}

  /** Set paths from a JS typed array (caller must ref the buffer). */
  void setPaths(Napi::ObjectReference paths_ref, const uint8_t * data, size_t len) {
    this->paths_ref_ = std::move(paths_ref);
    this->paths_data_ = data;
    this->paths_len_ = len;
  }

  /** Instance mode: feed file data into an existing streaming state on pool thread. */
  void setState(Napi::ObjectReference state_ref, uint8_t * state_ptr) {
    this->state_ref_ = std::move(state_ref);
    this->state_ptr_ = state_ptr;
  }

  /** Static/digest mode: write final hash to an external output buffer. The
   *  digest is copied in OnOK (JS thread), not on the pool thread — see
   *  HashFileWorker::setExternalOutput. */
  void setExternalOutput(uint32_t offset, size_t available, Napi::ObjectReference ref) {
    this->external_offset_ = offset;
    this->external_available_ = available;
    this->external_ref_ = std::move(ref);
    this->has_external_ = true;
  }

 protected:
  void Execute() override {
    const bool is_static = this->has_external_;

    if (is_static && this->external_available_ < 16) [[unlikely]] {
      this->signal("hashFilesSequential: output buffer too small");
      return;
    }

    const PathIndex paths(this->paths_data_, this->paths_len_);
    if (paths.oom()) [[unlikely]] {
      this->signal("hashFilesSequential: out of memory");
      return;
    }

    const size_t fileCount = paths.count;
    fast_fs_hash::ThreadPool::long_walk();

    // Hashed into a local state: fresh for static mode, a copy of the instance's committed only once every file went
    // in, so a rejected call leaves the instance's state as it was.
    XXH3_state_t local_state;
    XXH3_state_t * const state = &local_state;
    auto * const instance = is_static ? nullptr : reinterpret_cast<XXH3_state_t *>(this->state_ptr_);

    if (fileCount == 0) [[unlikely]] {
      if (is_static) {
        XXH3_128bits_reset(state);
        XXH128_canonicalFromHash(reinterpret_cast<XXH128_canonical_t *>(this->digest_), XXH3_128bits_digest(state));
      }
      this->signal();
      return;
    }

    if (is_static) {
      XXH3_128bits_reset(state);
    } else {
      XXH3_copyState(state, instance);
    }

    const AlignedPtr<uint8_t> rbuf(64, fast_fs_hash::READ_BUFFER_SIZE);
    if (!rbuf) [[unlikely]] {
      this->signal("hashFilesSequential: out of memory");
      return;
    }

    for (size_t i = 0; i < fileCount; ++i) {
      const char * path = paths.segments[i];
      if (path[0] == '\0') [[unlikely]] {
        continue;
      }

      fast_fs_hash::FfshFile file(path);
      if (!file) [[unlikely]] {
        if (this->throw_on_error_) {
          this->signal("hashFilesSequential: cannot open file");
          return;
        }
        continue;
      }

      bool advised = false;
      for (;;) {
        const int64_t n = file.read(rbuf.ptr, fast_fs_hash::READ_BUFFER_SIZE);
        if (n < 0) [[unlikely]] {
          if (this->throw_on_error_) {
            this->signal("hashFilesSequential: read error");
            return;
          }
          break;
        }
        if (n == 0) {
          break;
        }
        if (!advised && std::cmp_equal(n, fast_fs_hash::READ_BUFFER_SIZE)) [[unlikely]] {
          // First read filled the buffer → large file: prefetch the remainder to EOF.
          file.advise_read(static_cast<int64_t>(fast_fs_hash::READ_BUFFER_SIZE), 0);
          fast_fs_hash::ThreadPool::long_task();
          advised = true;
        }
        XXH3_128bits_update(state, rbuf.ptr, static_cast<size_t>(n));
      }
    }

    if (is_static) {
      XXH128_canonicalFromHash(reinterpret_cast<XXH128_canonical_t *>(this->digest_), XXH3_128bits_digest(state));
    } else {
      XXH3_copyState(instance, state);
    }

    this->signal();
  }

  void OnOK() override {
    if (this->state_ptr_ != nullptr) {
      fast_fs_hash::clearStreamBusy(this->state_ptr_);
    }
    const auto env = Napi::Env(this->env);
    const Napi::HandleScope scope(env);

    if (this->has_external_) {
      // Copy the digest into the live backing store on the JS thread — it may
      // have been detached/resized while pending; re-check bounds.
      auto out = this->external_ref_.Value().As<Napi::Uint8Array>();
      uint8_t * bytes = out.Data();
      const size_t len = out.ByteLength();
      if ((bytes != nullptr) && static_cast<size_t>(this->external_offset_) + 16 <= len) {
        memcpy(bytes + this->external_offset_, this->digest_, 16);
      }
      this->deferred.Resolve(out);
    } else {
      this->deferred.Resolve(env.Null());
    }
  }

  void OnError(const Napi::Error & error) override {
    if (this->state_ptr_ != nullptr) {
      fast_fs_hash::clearStreamBusy(this->state_ptr_);
    }
    this->deferred.Reject(error.Value());
  }

 private:
  bool throw_on_error_;

  // Paths
  Napi::ObjectReference paths_ref_;
  const uint8_t * paths_data_ = nullptr;
  size_t paths_len_ = 0;

  // Instance mode
  Napi::ObjectReference state_ref_;
  uint8_t * state_ptr_ = nullptr;

  // Static/digest mode
  bool has_external_ = false;
  uint32_t external_offset_ = 0;
  size_t external_available_ = 0;
  Napi::ObjectReference external_ref_;
  uint8_t digest_[16] = {};
};

#endif
