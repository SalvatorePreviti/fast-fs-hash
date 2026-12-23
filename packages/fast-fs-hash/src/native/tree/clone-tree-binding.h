/** napi bindings: cloneTree{,Sync}(from, to, excludeGlobs[], copyOnWrite, live), both paths absolute. */

#ifndef _FAST_FS_HASH_CLONE_TREE_BINDING_H
#define _FAST_FS_HASH_CLONE_TREE_BINDING_H

#include "core/napi-args.h"
#include "tree/CloneTreeWorker.h"

namespace fast_fs_hash {

  /** The arguments into `options`; false with an exception pending: a TypeError, or what a getter threw. */
  static bool clone_read_options_(const Napi::CallbackInfo & info, CloneTreeOptions & options) {
    const auto env = info.Env();
    if (
      !fsh_require_string(env, info[0], "cloneTree: from must be a string") ||
      !fsh_require_string(env, info[1], "cloneTree: to must be a string")
    ) {
      return false;
    }
    if (!info[3].IsUndefined() && !info[3].IsBoolean()) {
      napi_throw_type_error(env, nullptr, "cloneTree: copyOnWrite must be a boolean");
      return false;
    }
    if (!info[4].IsUndefined() && !info[4].IsBoolean()) {
      napi_throw_type_error(env, nullptr, "cloneTree: live must be a boolean");
      return false;
    }
    options.from = info[0].As<Napi::String>().Utf8Value();
    options.to = info[1].As<Napi::String>().Utf8Value();
    if (options.from.find('\0') != std::string::npos || options.to.find('\0') != std::string::npos) [[unlikely]] {
      napi_throw_type_error(env, nullptr, "cloneTree: a path must not hold a NUL");
      return false;
    }
    options.exclude = count_globs_(arg_string_array_(info[2]));
    options.sharing = info[3].IsUndefined() ? CloneSharing::WHERE_POSSIBLE
      : arg_true_(info[3])                  ? CloneSharing::REQUIRED
                                            : CloneSharing::NEVER;
    options.live = arg_true_(info[4]);
    return !env.IsExceptionPending();  // a getter of exclude threw
  }

  /** cloneTreeSync(from, to, excludeGlobs[], copyOnWrite, live) → { skipped } */
  static Napi::Value bindCloneTreeSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    CloneTreeOptions options;
    if (!clone_read_options_(info, options)) {
      return env.Undefined();
    }
    CloneTreeResult result;
    clone_tree_run(options, AddonData::get(env)->pool, result);
    if (result.error != 0) {
      clone_tree_error(env, options, result).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return clone_tree_result_object(env, result);
  }

  /** cloneTree(from, to, excludeGlobs[], copyOnWrite, live) → Promise of cloneTreeSync's object */
  static Napi::Value bindCloneTree(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    CloneTreeOptions options;
    if (!clone_read_options_(info, options)) {
      return env.Undefined();
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new CloneTreeWorker(env, deferred, std::move(options));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
