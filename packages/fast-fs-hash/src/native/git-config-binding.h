/**
 * git-config-binding.h — gitConfigEntries(root, local, env) → Promise<[key, value | null][] | null> and
 * gitConfigEntriesSync(…): `root` absolute, `/`-separated.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_BINDING_H
#define _FAST_FS_HASH_GIT_CONFIG_BINDING_H

#include "git-status-binding.h"
#include "workers/GitConfigWorker.h"

namespace fast_fs_hash {

  static constexpr const char * GIT_CONFIG_REFUSAL = "gitConfigEntries: root must be a string and local a boolean";

  /** gitConfigEntriesSync(root, local, env) → [key, value | null][] | null */
  static Napi::Value bindGitConfigEntriesSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsBoolean()) {
      Napi::TypeError::New(env, GIT_CONFIG_REFUSAL).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return git_config_entries_to_js(
      env,
      git_config_run(
        info[0].As<Napi::String>().Utf8Value(), info[1].As<Napi::Boolean>().Value(), git_status_env_(info[2])
      )
    );
  }

  /** gitConfigEntries(root, local, env) → Promise<[key, value | null][] | null> */
  static Napi::Value bindGitConfigEntries(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsBoolean()) {
      deferred.Reject(Napi::TypeError::New(env, GIT_CONFIG_REFUSAL).Value());
      return deferred.Promise();
    }
    auto * worker = new GitConfigWorker(
      env,
      deferred,
      info[0].As<Napi::String>().Utf8Value(),
      info[1].As<Napi::Boolean>().Value(),
      git_status_env_(info[2])
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
