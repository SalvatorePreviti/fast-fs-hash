/**
 * git-config-binding.h — gitConfigEntries(root, of, env) → Promise<[key, value | null][] | null> and
 * gitConfigEntriesSync(…): `root` absolute, `/`-separated, `of` a
 * GitConfigFiles.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_BINDING_H
#define _FAST_FS_HASH_GIT_CONFIG_BINDING_H

#include "git/git-status-binding.h"
#include "git/GitConfigWorker.h"

namespace fast_fs_hash {

  static constexpr const char * GIT_CONFIG_REFUSAL = "gitConfigEntries: root must be a string and of a number";

  static GitConfigFiles git_config_files_(const Napi::Value & value) {
    return static_cast<GitConfigFiles>(value.As<Napi::Number>().Uint32Value());
  }

  /** gitConfigEntriesSync(root, of, env) → [key, value | null][] | null */
  static Napi::Value bindGitConfigEntriesSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
      Napi::TypeError::New(env, GIT_CONFIG_REFUSAL).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return git_config_entries_to_js(
      env, git_config_run(info[0].As<Napi::String>().Utf8Value(), git_config_files_(info[1]), git_status_env_(info[2]))
    );
  }

  /** gitConfigEntries(root, of, env) → Promise<[key, value | null][] | null> */
  static Napi::Value bindGitConfigEntries(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
      deferred.Reject(Napi::TypeError::New(env, GIT_CONFIG_REFUSAL).Value());
      return deferred.Promise();
    }
    auto * worker = new GitConfigWorker(
      env, deferred, info[0].As<Napi::String>().Utf8Value(), git_config_files_(info[1]), git_status_env_(info[2])
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
