/**
 * git-status-binding.h — gitStatus(root, paths[], env, ignored) → Promise<Uint8Array> and gitStatusSync(…) →
 * Uint8Array: absolute `/`-separated paths in, one code per path out (an index into the JS side's GIT_STATUS_NAMES).
 */

#ifndef _FAST_FS_HASH_GIT_STATUS_BINDING_H
#define _FAST_FS_HASH_GIT_STATUS_BINDING_H

#include "git/git-env-binding.h"
#include "git/GitStatusWorker.h"

namespace fast_fs_hash {

  static std::vector<std::string> git_status_paths_(const Napi::Value & value) {
    std::vector<std::string> out;
    if (!value.IsArray()) {
      return out;
    }
    const auto arr = value.As<Napi::Array>();
    const uint32_t n = arr.Length();
    out.reserve(n);
    for (uint32_t i = 0; i < n; ++i) {
      const Napi::Value item = arr.Get(i);
      out.push_back(item.IsString() ? item.As<Napi::String>().Utf8Value() : std::string());
    }
    return out;
  }

  static GitEnv git_status_env_(const Napi::Value & value) {
    return value.IsObject() ? git_env_from_js(value.As<Napi::Object>()) : GitEnv();
  }

  /** gitStatusSync(root, paths[], env, ignored) → Uint8Array */
  static Napi::Value bindGitStatusSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsArray()) {
      Napi::TypeError::New(env, "gitStatusSync: root must be a string and paths an array").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    std::vector<uint8_t> codes;
    git_status_run(
      info[0].As<Napi::String>().Utf8Value(),
      git_status_paths_(info[1]),
      git_status_env_(info[2]),
      info[3].ToBoolean(),
      codes
    );
    auto out = Napi::Uint8Array::New(env, codes.size());
    std::copy(codes.begin(), codes.end(), out.Data());
    return out;
  }

  /** gitStatus(root, paths[], env, ignored) → Promise<Uint8Array> */
  static Napi::Value bindGitStatus(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsArray()) {
      deferred.Reject(Napi::TypeError::New(env, "gitStatus: root must be a string and paths an array").Value());
      return deferred.Promise();
    }
    auto * worker = new GitStatusWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      git_status_paths_(info[1]),
      git_status_env_(info[2]),
      info[3].ToBoolean()
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
