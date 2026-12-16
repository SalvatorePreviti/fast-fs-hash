#ifndef _FAST_FS_HASH_CLONE_TREE_WORKER_H
#define _FAST_FS_HASH_CLONE_TREE_WORKER_H

#include "core/includes.h"
#include "core/AddonWorker.h"
#include "tree/clone-tree-core.h"

namespace fast_fs_hash {

  /** The failure as the error node's fs throws: code, errno, syscall, path, dest. */
  inline Napi::Error clone_tree_error(Napi::Env env, const CloneTreeOptions & options, const CloneTreeResult & result) {
    const std::string code = uv_err_name(result.error);
    const Napi::Error error = Napi::Error::New(
      env, code + ": " + uv_strerror(result.error) + ", cloneTree '" + result.path + "' -> '" + options.to + "'"
    );
    Napi::Object obj = error.Value();
    obj.Set("errno", Napi::Number::New(env, result.error));
    obj.Set("code", Napi::String::New(env, code));
    obj.Set("syscall", Napi::String::New(env, "cloneTree"));
    obj.Set("path", Napi::String::New(env, result.path));
    obj.Set("dest", Napi::String::New(env, options.to));
    return error;
  }

  inline Napi::Object clone_tree_result_object(Napi::Env env, const CloneTreeResult & result) {
    const Napi::Array skipped = Napi::Array::New(env, result.skipped.size());
    for (size_t i = 0; i < result.skipped.size(); ++i) {
      skipped.Set(static_cast<uint32_t>(i), Napi::String::New(env, result.skipped[i]));
    }
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("skipped", skipped);
    return obj;
  }

  class CloneTreeWorker final : public AddonWorker {
   public:
    CloneTreeWorker(Napi::Env env, Napi::Promise::Deferred deferred, CloneTreeOptions options) :
      AddonWorker(env, deferred, /* pWalk */ true), options_(std::move(options)) {}

   protected:
    void Execute() override {
      clone_tree_run(this->options_, this->addon->pool, this->result_);
      this->signal();
    }

    void OnOK() override {
      const Napi::Env jsEnv(this->env);
      if (this->result_.error != 0) {
        this->deferred.Reject(clone_tree_error(jsEnv, this->options_, this->result_).Value());
        return;
      }
      this->deferred.Resolve(clone_tree_result_object(jsEnv, this->result_));
    }

   private:
    CloneTreeOptions options_;
    CloneTreeResult result_;
  };

}  // namespace fast_fs_hash

#endif
