/**
 * git-list-binding.h — gitTracked and gitUntracked, and their …Sync: paths absolute and `/`-separated, folders names
 * from the top; null or undefined for the work tree's own index, and for every folder.
 */

#ifndef _FAST_FS_HASH_GIT_LIST_BINDING_H
#define _FAST_FS_HASH_GIT_LIST_BINDING_H

#include "core/AddonData.h"
#include "git-status-binding.h"
#include "workers/GitListWorker.h"

#include <string>

namespace fast_fs_hash {

  /** gitTracked(root, env, indexFile, folders, stage, unchecked) */
  static GitTrackedOptions git_tracked_options_(const Napi::CallbackInfo & info) {
    GitTrackedOptions options;
    options.root = info[0].As<Napi::String>().Utf8Value();
    options.env = git_status_env_(info[1]);
    if (info[2].IsString()) {
      options.indexFile = info[2].As<Napi::String>().Utf8Value();
    }
    options.everything = !info[3].IsArray();
    options.folders = git_status_paths_(info[3]);
    options.stage = info[4].ToBoolean();
    options.unchecked = info[5].ToBoolean();
    return options;
  }

  /** gitUntracked(root, env, indexFile, excludeStandard, ignored, directory, folders) */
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

  /** `read`'s list, on the calling thread → Buffer | null */
  template <auto read>
  static Napi::Value bindGitListSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsString()) {
      Napi::TypeError::New(env, "root must be a string").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const auto options = read(info);
    AddonData * addon = AddonData::get(env);
    std::string list;
    if (!git_list_run(options, addon == nullptr ? nullptr : &addon->pool, list)) {
      return env.Null();
    }
    return Napi::Buffer<char>::Copy(env, list.data(), list.size());
  }

  /** `read`'s list, on the pool → Promise<Buffer | null> */
  template <auto read>
  static Napi::Value bindGitList(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (!info[0].IsString()) {
      deferred.Reject(Napi::TypeError::New(env, "root must be a string").Value());
      return deferred.Promise();
    }
    auto * worker = new GitListWorker<decltype(read(info))>(env, deferred, read(info));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
