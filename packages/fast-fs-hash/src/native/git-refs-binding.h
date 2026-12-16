/**
 * git-refs-binding.h — gitRefs, gitRefList and gitWorktrees with their Sync variants, each taking (root, GIT_DIR,
 * GIT_COMMON_DIR, GIT_CEILING_DIRECTORIES, GIT_DISCOVERY_ACROSS_FILESYSTEM, …), `root` absolute and `/`-separated, a
 * variable not set undefined; each gives the text its core's run function makes, or null.
 */

#ifndef _FAST_FS_HASH_GIT_REFS_BINDING_H
#define _FAST_FS_HASH_GIT_REFS_BINDING_H

#include "git-status-binding.h"
#include "git-worktrees-core.h"
#include "workers/GitRefsWorker.h"

#ifdef _WIN32
#  include <algorithm>
#endif

namespace fast_fs_hash {

  static constexpr size_t GIT_REFS_ENV_END = 5;  // the arguments after these are each function's own

  static GitRepositoryEnv git_repository_env_(const Napi::CallbackInfo & info) {
    const auto path = [&info](size_t index) -> std::optional<std::string> {
      if (!info[index].IsString()) {
        return std::nullopt;
      }
      std::string value = info[index].As<Napi::String>().Utf8Value();
#ifdef _WIN32
      std::ranges::replace(value, '\\', '/');
#endif
      return value;
    };
    GitRepositoryEnv env{.gitDir = path(1), .commonDir = path(2), .ceilings = path(3)};
    env.acrossFilesystem = git_config_bool_(path(4).value_or(std::string()), false);
    return env;
  }

  /** (…, names[]): a line per name. */
  static GitRefsRun git_refs_call_(const Napi::CallbackInfo & info, std::string root, GitRepositoryEnv env) {
    return [root = std::move(root), env = std::move(env), names = git_status_paths_(info[GIT_REFS_ENV_END])] {
      return git_refs_run(root, env, names);
    };
  }

  /** (…, prefix): a line per ref. */
  static GitRefsRun git_ref_list_call_(const Napi::CallbackInfo & info, std::string root, GitRepositoryEnv env) {
    return [root = std::move(root), env = std::move(env), prefix = info[GIT_REFS_ENV_END].ToString().Utf8Value()] {
      return git_ref_list_run(root, env, prefix);
    };
  }

  /** (…, env, envDecides): five fields per work tree. */
  static GitRefsRun git_worktrees_call_(const Napi::CallbackInfo & info, std::string root, GitRepositoryEnv env) {
    return [root = std::move(root),
            env = std::move(env),
            gitEnv = git_status_env_(info[GIT_REFS_ENV_END]),
            envDecides = info[GIT_REFS_ENV_END + 1].ToBoolean().Value()] {
      return git_worktrees_run(root, env, gitEnv, envDecides);
    };
  }

  using GitRefsCall = GitRefsRun (*)(const Napi::CallbackInfo &, std::string, GitRepositoryEnv);

  template <GitRefsCall call>
  static Napi::Value bindGitRefsSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsString()) {
      Napi::TypeError::New(env, "root must be a string").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return git_refs_to_js(env, call(info, info[0].As<Napi::String>().Utf8Value(), git_repository_env_(info))());
  }

  template <GitRefsCall call>
  static Napi::Value bindGitRefs(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (!info[0].IsString()) {
      deferred.Reject(Napi::TypeError::New(env, "root must be a string").Value());
      return deferred.Promise();
    }
    auto * worker =
      new GitRefsWorker(env, deferred, call(info, info[0].As<Napi::String>().Utf8Value(), git_repository_env_(info)));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
