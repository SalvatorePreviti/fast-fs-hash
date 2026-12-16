/**
 * git-untracked-binding.h — gitUntracked(root, env, indexFile, excludeStandard, ignored, directory, folders) →
 * Promise<Buffer | null> and gitUntrackedSync(…) → Buffer | null: the paths absolute and `/`-separated, the folders
 * names from the top; null or undefined for the work tree's own index, and for every folder.
 */

#ifndef _FAST_FS_HASH_GIT_UNTRACKED_BINDING_H
#define _FAST_FS_HASH_GIT_UNTRACKED_BINDING_H

#include "core/AddonData.h"
#include "git-status-binding.h"
#include "workers/GitUntrackedWorker.h"

#include <string>
#include <utility>

namespace fast_fs_hash {

  static GitUntrackedOptions git_untracked_options_(const Napi::CallbackInfo & info) {
    GitUntrackedOptions options;
    options.root = info[0].As<Napi::String>().Utf8Value();
    options.env = git_status_env_(info[1]);
    if (info[2].IsString()) {
      options.indexFile = info[2].As<Napi::String>().Utf8Value();
    }
    options.excludeStandard = info[3].ToBoolean();
    options.ignored = info[4].ToBoolean();
    options.directory = info[5].ToBoolean();
    options.everything = !info[6].IsArray();
    options.folders = git_status_paths_(info[6]);
    return options;
  }

  /** gitUntrackedSync(root, env, indexFile, excludeStandard, ignored, directory, folders) → Buffer | null */
  static Napi::Value bindGitUntrackedSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsString()) {
      Napi::TypeError::New(env, "gitUntrackedSync: root must be a string").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const GitUntrackedOptions options = git_untracked_options_(info);
    AddonData * addon = AddonData::get(env);
    std::string list;
    if (!git_untracked_run(options, addon == nullptr ? nullptr : &addon->pool, list)) {
      return env.Null();
    }
    return Napi::Buffer<char>::Copy(env, list.data(), list.size());
  }

  /** gitUntracked(root, env, indexFile, excludeStandard, ignored, directory, folders) → Promise<Buffer | null> */
  static Napi::Value bindGitUntracked(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (!info[0].IsString()) {
      deferred.Reject(Napi::TypeError::New(env, "gitUntracked: root must be a string").Value());
      return deferred.Promise();
    }
    auto * worker = new GitUntrackedWorker(env, deferred, git_untracked_options_(info));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
