/**
 * git-diff-binding.h — gitDiffTrees(root, env, from, to, format, filter, renames, folders, places) and
 * gitShortId(root, env, id, length, abbrev, places), each → Promise<Buffer | null>, and their …Sync forms.
 */

#ifndef _FAST_FS_HASH_GIT_DIFF_BINDING_H
#define _FAST_FS_HASH_GIT_DIFF_BINDING_H

#include "git-diff-core.h"
#include "git-short-id-core.h"
#include "git-status-binding.h"
#include "workers/GitObjectsWorker.h"

#include <string>
#include <utility>

namespace fast_fs_hash {

  static std::string git_text_(const Napi::Value & value) {
    return value.IsString() ? value.As<Napi::String>().Utf8Value() : std::string();
  }

  /** `places`: [GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_INDEX_FILE, refs/replace read,
   *  attributes told by files alone]. */
  static Napi::Array git_object_options_(
    const Napi::CallbackInfo & info, const Napi::Value & places, GitRepositoryOptions & options
  ) {
    options.root = git_text_(info[0]);
    options.env = git_status_env_(info[1]);
    const auto list = places.IsArray() ? places.As<Napi::Array>() : Napi::Array::New(info.Env());
    options.objects = git_text_(list.Get(0U));
    options.alternates = git_text_(list.Get(1U));
    options.replaced = list.Get(3U).ToBoolean();
    return list;
  }

  static void git_options_from_js_(const Napi::CallbackInfo & info, GitDiffOptions & options) {
    const Napi::Array places = git_object_options_(info, info[8], options);
    options.indexFile = git_text_(places.Get(2U));
    options.attributes = places.Get(4U).ToBoolean();
    options.from = git_text_(info[2]);
    options.to = git_text_(info[3]);
    options.toIndex = !info[3].IsString();
    options.format = static_cast<uint8_t>(info[4].ToNumber().Uint32Value());
    options.filter = git_text_(info[5]);
    options.renames = info[6].ToBoolean();
    options.everything = !info[7].IsArray();
    options.folders = git_status_paths_(info[7]);
  }

  static void git_options_from_js_(const Napi::CallbackInfo & info, GitShortIdOptions & options) {
    git_object_options_(info, info[5], options);
    options.replaced = false;  // an id is as short whatever object git reads for it
    options.id = git_text_(info[2]);
    options.length = info[3].ToNumber().Uint32Value();
    if (info[4].IsString()) {
      options.abbrev = git_text_(info[4]);
    }
  }

  template <typename Options, auto Run>
  static Napi::Value bindGitObjectsSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!info[0].IsString() || !info[2].IsString()) {
      Napi::TypeError::New(env, "git: root and the id must be strings").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    Options options;
    git_options_from_js_(info, options);
    std::string out;
    return Run(options, out) ? Napi::Buffer<char>::Copy(env, out.data(), out.size()) : env.Null();
  }

  template <typename Options, auto Run>
  static Napi::Value bindGitObjects(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (!info[0].IsString() || !info[2].IsString()) {
      deferred.Reject(Napi::TypeError::New(env, "git: root and the id must be strings").Value());
      return deferred.Promise();
    }
    Options options;
    git_options_from_js_(info, options);
    auto * worker = new GitObjectsWorker<Options, Run>(env, deferred, std::move(options));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
