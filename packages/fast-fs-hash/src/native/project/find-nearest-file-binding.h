/**
 * find-nearest-file-binding.h — napi bindings for findNearestFile{,Sync}.
 *
 *   findNearestFile(startPath, names[], homePath?, stopPath?, read?)
 *     → Promise<{ path: string | null, content: Buffer | null }>
 *   findNearestFileSync(...same args...) → same object
 *
 * The generic "walk up until you find one of these names" primitive; unlike
 * findNearestProjectFiles it probes only the names the caller asked for, and can
 * return the file's bytes from the same walk.
 */

#ifndef _FAST_FS_HASH_FIND_NEAREST_FILE_BINDING_H
#define _FAST_FS_HASH_FIND_NEAREST_FILE_BINDING_H

#include "core/napi-args.h"
#include "project/find-project-root-binding.h"  // extractStringArg
#include "project/FindNearestFileWorker.h"

namespace fast_fs_hash {

  /** findNearestFileSync(startPath, names[], homePath?, stopPath?, read?) */
  static Napi::Value bindFindNearestFileSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
      Napi::TypeError::New(env, "findNearestFileSync: startPath must be a string").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::string startPath = info[0].As<Napi::String>().Utf8Value();
    const std::vector<std::string> names = arg_string_array_(info[1]);
    const std::string homePath = extractStringArg(info, 2);
    const std::string stopPath = extractStringArg(info, 3);
    const bool wantRead = arg_bool_(info, 4);
    if (env.IsExceptionPending()) [[unlikely]] {
      return env.Undefined();  // reading an argument threw
    }

    NearestFileResult result;
    walkNearestFile(startPath.c_str(), names, homePath.c_str(), stopPath.c_str(), wantRead, result);
    if (result.error != nullptr) {
      Napi::Error::New(env, result.error).ThrowAsJavaScriptException();
      return env.Undefined();
    }

    napi_value obj = buildNearestFileObject(env, result, wantRead);
    if (obj == nullptr) {
      Napi::Error::New(env, "findNearestFile: failed to build result object").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return {env, obj};
  }

  /** findNearestFile(startPath, names[], homePath?, stopPath?, read?) → Promise */
  static Napi::Value bindFindNearestFile(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 1 || !info[0].IsString()) {
      deferred.Reject(Napi::TypeError::New(env, "findNearestFile: startPath must be a string").Value());
      return deferred.Promise();
    }
    auto * worker = new FindNearestFileWorker(
      env,
      deferred,
      absoluteStringArg(info, 0),
      arg_string_array_(info[1]),
      extractStringArg(info, 2),
      absoluteStringArg(info, 3),
      arg_bool_(info, 4)
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
