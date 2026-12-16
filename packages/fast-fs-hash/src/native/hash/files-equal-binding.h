#ifndef _FAST_FS_HASH_FILES_EQUAL_BINDING_H
#define _FAST_FS_HASH_FILES_EQUAL_BINDING_H

#include "hash/FilesEqualWorker.h"
#include "core/napi-helpers.h"

namespace fast_fs_hash {

  /** filesEqual(pathA, pathB) → Promise<boolean> */
  static Napi::Value bindFilesEqual(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (
      !fsh_require_string(env, info[0], "filesEqual: pathA must be a string") ||
      !fsh_require_string(env, info[1], "filesEqual: pathB must be a string")
    ) {
      return {env, nullptr};
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new FilesEqualWorker(
      env, deferred, info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::String>().Utf8Value()
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
