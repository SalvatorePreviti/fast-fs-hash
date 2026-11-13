/**
 * SourceMapOpenWorker: reads and decodes a `.map` off the JS thread.
 *
 * Both halves are worth moving off-thread — the read is a multi-MB file and the
 * decode is the expensive part (millions of VLQ digits), so a sync open of a big
 * bundle's map would block the loop for milliseconds.
 */

#ifndef _FAST_FS_HASH_SOURCE_MAP_OPEN_WORKER_H
#define _FAST_FS_HASH_SOURCE_MAP_OPEN_WORKER_H

#include "../source-map-cache.h"
#include "../source-map-core.h"
#include "AddonWorker.h"

namespace fast_fs_hash {

  class SourceMapOpenWorker final : public AddonWorker {
   public:
    /** Supplied by the binding: turns the decoded data into the External handle. */
    using Publisher = napi_value (*)(napi_env, std::shared_ptr<const SourceMapData>);

    SourceMapOpenWorker(Napi::Env env, Napi::Promise::Deferred deferred, std::string path, Publisher publish) :
      AddonWorker(env, deferred), path_(std::move(path)), publish_(publish) {}

   protected:
    void Execute() override {
      // Through the shared cache, so a second worker thread opening the same map pays a stat instead of
      // a multi-MB read and a million VLQ digits — and the two end up on one decoded copy.
      const char * err = nullptr;
      this->data_ = SourceMapCache::open(this->path_.c_str(), err);
      if (!this->data_) {
        if (err != nullptr) {
          this->signal(err);
          return;
        }
        this->missing_ = true;  // no map here — resolves null, not an error
      }
      this->signal();
    }

    void OnOK() override {
      napi_env napiEnv = this->env;
      if (this->missing_) {
        napi_value nul;
        napi_get_null(napiEnv, &nul);
        this->deferred.Resolve(Napi::Value(napiEnv, nul));
        return;
      }
      napi_value handle = this->publish_(napiEnv, std::move(this->data_));
      if (handle == nullptr) {
        this->deferred.Reject(Napi::Error::New(Napi::Env(napiEnv), "SourceMap.open: failed to create handle").Value());
        return;
      }
      this->deferred.Resolve(Napi::Value(napiEnv, handle));
    }

   private:
    std::string path_;
    Publisher publish_ = nullptr;
    std::shared_ptr<const SourceMapData> data_;
    bool missing_ = false;
  };

}  // namespace fast_fs_hash

#endif
