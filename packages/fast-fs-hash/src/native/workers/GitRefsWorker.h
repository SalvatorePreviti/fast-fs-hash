/**
 * GitRefsWorker: gitRefs, gitRefList and gitWorktrees on a pool thread. What it runs owns its inputs, copied on the JS
 * thread before queueing; it resolves with the text the JS side splits, or null.
 */

#ifndef _FAST_FS_HASH_GIT_REFS_WORKER_H
#define _FAST_FS_HASH_GIT_REFS_WORKER_H

#include "../core/AddonWorker.h"

#include <functional>
#include <optional>
#include <string>
#include <utility>

namespace fast_fs_hash {

  using GitRefsRun = std::function<std::optional<std::string>()>;

  inline Napi::Value git_refs_to_js(Napi::Env env, const std::optional<std::string> & text) {
    return text ? Napi::String::New(env, *text) : env.Null();
  }

  class GitRefsWorker final : public AddonWorker {
   public:
    GitRefsWorker(Napi::Env env, Napi::Promise::Deferred deferred, GitRefsRun run) :
      AddonWorker(env, deferred), run_(std::move(run)) {}

   protected:
    void Execute() override {
      this->text_ = this->run_();
      this->signal();
    }

    void OnOK() override { this->deferred.Resolve(git_refs_to_js(Napi::Env(this->env), this->text_)); }

   private:
    GitRefsRun run_;
    std::optional<std::string> text_;
  };

}  // namespace fast_fs_hash

#endif
