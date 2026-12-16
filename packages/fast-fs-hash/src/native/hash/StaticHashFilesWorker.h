/**
 * StaticHashFilesWorker — async worker for parallel file hashing.
 * Runs entirely on pool threads via AddonWorker. No libuv worker consumed.
 */

#ifndef _FAST_FS_HASH_STATIC_HASH_FILES_WORKER_H
#define _FAST_FS_HASH_STATIC_HASH_FILES_WORKER_H

#include "core/includes.h"
#include "core/AlignedPtr.h"
#include "io/PathIndex.h"
#include "hash/HashFilesWorker.h"
#include "core/AddonWorker.h"

class StaticHashFilesWorker final : public fast_fs_hash::AddonWorker {
 public:
  StaticHashFilesWorker(Napi::Env env, Napi::Promise::Deferred deferred, int concurrency, bool throw_on_error = true) :
    AddonWorker(env, deferred), concurrency_(concurrency), throw_on_error_(throw_on_error) {}

  void setPaths(Napi::ObjectReference paths_ref, const uint8_t * data, size_t len) {
    this->paths_ref_ = std::move(paths_ref);
    this->paths_data_ = data;
    this->paths_len_ = len;
  }

  void setExternalOutput(uint32_t offset, size_t available, Napi::ObjectReference ref) {
    this->external_offset_ = offset;
    this->external_available_ = available;
    this->external_ref_ = std::move(ref);
  }

 protected:
  void Execute() override {
    if (this->external_available_ < 16) [[unlikely]] {
      signal("digestFilesParallelTo: output buffer too small");
      return;
    }

    this->paths_index_.init(this->paths_data_, this->paths_len_);
    if (this->paths_index_.oom()) [[unlikely]] {
      signal("digestFilesParallelTo: out of memory");
      return;
    }

    const size_t fileCount = this->paths_index_.count;
    if (fileCount == 0) [[unlikely]] {
      XXH128_canonicalFromHash(reinterpret_cast<XXH128_canonical_t *>(this->digest_), XXH3_128bits(nullptr, 0));
      this->signal();
      return;
    }

    this->fileCount_ = fileCount;
    const size_t perFileBytes = fileCount * 16;
    this->tmp_ = AlignedPtr<uint8_t>(fast_fs_hash::OUTPUT_ALIGNMENT, perFileBytes);
    if (!this->tmp_) [[unlikely]] {
      signal("digestFilesParallelTo: out of memory");
      return;
    }

    this->worker_.init(this->paths_index_.segments, fileCount, this->tmp_.ptr);
    this->worker_.throwOnError = this->throw_on_error_;

    auto * addonData = this->addon;
    this->worker_.run(addonData->pool, this->concurrency_, onHashDone_, this);
  }

  void OnOK() override {
    const auto env = Napi::Env(this->env);
    const Napi::HandleScope scope(env);
    // Copy the aggregate digest into the live backing store on the JS thread —
    // it may have been detached/resized while pending; re-check bounds.
    auto out = this->external_ref_.Value().As<Napi::Uint8Array>();
    uint8_t * bytes = out.Data();
    const size_t len = out.ByteLength();
    if ((bytes != nullptr) && static_cast<size_t>(this->external_offset_) + 16 <= len) {
      memcpy(bytes + this->external_offset_, this->digest_, 16);
    }
    this->deferred.Resolve(out);
  }

 private:
  Napi::ObjectReference paths_ref_;
  const uint8_t * paths_data_ = nullptr;
  size_t paths_len_ = 0;
  int concurrency_ = 0;
  bool throw_on_error_;
  uint32_t external_offset_ = 0;
  size_t external_available_ = 0;
  Napi::ObjectReference external_ref_;
  uint8_t digest_[16] = {};

  size_t fileCount_ = 0;
  PathIndex<> paths_index_;
  AlignedPtr<uint8_t> tmp_;
  fast_fs_hash::HashFilesWorker worker_;

  static void onHashDone_(void * raw) {
    auto * self = static_cast<StaticHashFilesWorker *>(raw);

    if (self->throw_on_error_ && self->worker_.hasError.load(std::memory_order_relaxed)) {
      self->signal("digestFilesParallelTo: one or more files could not be read");
      return;
    }

    const size_t perFileBytes = self->fileCount_ * 16;
    XXH128_canonicalFromHash(
      reinterpret_cast<XXH128_canonical_t *>(self->digest_), XXH3_128bits(self->tmp_.ptr, perFileBytes)
    );

    self->signal();
  }
};

#endif
