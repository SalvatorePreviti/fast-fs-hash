#ifndef _FAST_FS_HASH_FILES_EQUAL_BINDING_H
#define _FAST_FS_HASH_FILES_EQUAL_BINDING_H

#include "hash/FilesEqualWorker.h"
#include "core/napi-helpers.h"

namespace fast_fs_hash {

  /** Whether both arguments are strings; false with a TypeError pending. */
  static bool files_equal_args_ok_(const Napi::CallbackInfo & info) {
    return fsh_require_string(info.Env(), info[0], "filesEqual: pathA must be a string") &&
      fsh_require_string(info.Env(), info[1], "filesEqual: pathB must be a string");
  }

  /** filesEqualSync(pathA, pathB) → boolean */
  static Napi::Value bindFilesEqualSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!files_equal_args_ok_(info)) {
      return {env, nullptr};
    }
    bool same = false;
    files_equal_run(
      info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::String>().Utf8Value(), [&same](bool equal) noexcept {
        same = equal;
      }
    );
    return Napi::Boolean::New(env, same);
  }

  /** filesEqual(pathA, pathB) → Promise<boolean> */
  static Napi::Value bindFilesEqual(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!files_equal_args_ok_(info)) {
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
