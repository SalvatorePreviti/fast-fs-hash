/**
 * SourceMapOpenWorker: reads and decodes a `.map` off the JS thread.
 *
 * Both halves are worth moving off-thread — the read is a multi-MB file and the
 * decode is the expensive part (millions of VLQ digits), so a sync open of a big
 * bundle's map would block the loop for milliseconds.
 */

#ifndef _FAST_FS_HASH_SOURCE_MAP_OPEN_WORKER_H
#define _FAST_FS_HASH_SOURCE_MAP_OPEN_WORKER_H

#include "../source-map-core.h"
#include "AddonWorker.h"

namespace fast_fs_hash {

  class SourceMapOpenWorker final : public AddonWorker {
   public:
    /** Supplied by the binding: turns the decoded data into the External handle. */
    using Publisher = napi_value (*)(napi_env, SourceMapData &);

    SourceMapOpenWorker(Napi::Env env, Napi::Promise::Deferred deferred, std::string path, Publisher publish) :
      AddonWorker(env, deferred), path_(std::move(path)), publish_(publish) {}

    void Execute() override {
      OwnedBuf<char> raw;
      if (!source_map_read_file(this->path_.c_str(), raw)) {
        this->missing_ = true;  // no map here — resolves null, not an error
        this->signal();
        return;
      }
      const char * err = nullptr;
      if (!source_map_parse(std::move(raw), this->data_, err)) {
        this->signal(err ? err : "invalid source map");
        return;
      }
      this->signal();
    }

    void OnOK() override {
      napi_env e = this->env;
      if (this->missing_) {
        napi_value nul;
        napi_get_null(e, &nul);
        this->deferred.Resolve(Napi::Value(e, nul));
        return;
      }
      napi_value handle = this->publish_(e, this->data_);
      if (!handle) {
        this->deferred.Reject(Napi::Error::New(Napi::Env(e), "SourceMap.open: failed to create handle").Value());
        return;
      }
      this->deferred.Resolve(Napi::Value(e, handle));
    }

   private:
    std::string path_;
    Publisher publish_ = nullptr;
    SourceMapData data_;
    bool missing_ = false;
  };

}  // namespace fast_fs_hash

#endif
