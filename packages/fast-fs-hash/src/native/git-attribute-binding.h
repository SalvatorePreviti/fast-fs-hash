/**
 * git-attribute-binding.h — gitAttribute(root, paths[], name, env) → Promise<(string | null)[]> and
 * gitAttributeSync(…) → (string | null)[]: absolute `/`-separated paths in, one attribute state per path out.
 */

#ifndef _FAST_FS_HASH_GIT_ATTRIBUTE_BINDING_H
#define _FAST_FS_HASH_GIT_ATTRIBUTE_BINDING_H

#include "git-status-binding.h"
#include "workers/GitAttributeWorker.h"

namespace fast_fs_hash {

  /** The TypeError message for arguments git_attribute_run cannot take; null for good ones. */
  static const char * git_attribute_refusal_(const Napi::CallbackInfo & info) {
    if (info.Length() < 3 || !info[0].IsString() || !info[1].IsArray()) {
      return "gitAttribute: root must be a string and paths an array";
    }
    if (!info[2].IsString() || !git_attribute_name_valid(info[2].As<Napi::String>().Utf8Value())) {
      return "gitAttribute: name must be an attribute name: letters, digits, '-', '.' and '_', not starting with '-'";
    }
    return nullptr;
  }

  /** gitAttributeSync(root, paths[], name, env) → (string | null)[] */
  static Napi::Value bindGitAttributeSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (const char * refusal = git_attribute_refusal_(info); refusal != nullptr) {
      Napi::TypeError::New(env, refusal).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    std::vector<std::optional<std::string>> states;
    git_attribute_run(
      info[0].As<Napi::String>().Utf8Value(),
      git_status_paths_(info[1]),
      info[2].As<Napi::String>().Utf8Value(),
      git_status_env_(info[3]),
      states
    );
    return git_attribute_states_to_js(env, states);
  }

  /** gitAttribute(root, paths[], name, env) → Promise<(string | null)[]> */
  static Napi::Value bindGitAttribute(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (const char * refusal = git_attribute_refusal_(info); refusal != nullptr) {
      deferred.Reject(Napi::TypeError::New(env, refusal).Value());
      return deferred.Promise();
    }
    auto * worker = new GitAttributeWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      git_status_paths_(info[1]),
      info[2].As<Napi::String>().Utf8Value(),
      git_status_env_(info[3])
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
