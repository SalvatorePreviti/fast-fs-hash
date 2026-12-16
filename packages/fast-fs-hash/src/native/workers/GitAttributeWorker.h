/**
 * GitAttributeWorker: gitAttribute on a pool thread. The inputs are copied to owned members on the JS thread before
 * queueing; Execute() runs git_attribute_run and resolves with the states.
 */

#ifndef _FAST_FS_HASH_GIT_ATTRIBUTE_WORKER_H
#define _FAST_FS_HASH_GIT_ATTRIBUTE_WORKER_H

#include "../core/AddonWorker.h"
#include "../git-attribute-core.h"

namespace fast_fs_hash {

  /** Each state as a JS string, null for none. */
  inline Napi::Array git_attribute_states_to_js(Napi::Env env, const std::vector<std::optional<std::string>> & states) {
    auto out = Napi::Array::New(env, states.size());
    Napi::Value last = env.Null();
    for (size_t i = 0; i < states.size(); ++i) {
      if (i == 0 || states[i] != states[i - 1]) {  // neighbours mostly agree: one JS string for them all
        last = states[i] ? Napi::String::New(env, *states[i]) : env.Null();
      }
      out.Set(static_cast<uint32_t>(i), last);
    }
    return out;
  }

  class GitAttributeWorker final : public AddonWorker {
   public:
    GitAttributeWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::string root,
      std::vector<std::string> paths,
      std::string name,
      GitEnv gitEnv
    ) :
      AddonWorker(env, deferred),
      root_(std::move(root)),
      paths_(std::move(paths)),
      name_(std::move(name)),
      gitEnv_(std::move(gitEnv)) {}

   protected:
    void Execute() override {
      ThreadPool::long_walk();
      git_attribute_run(this->root_, this->paths_, this->name_, this->gitEnv_, this->states_);
      this->signal();
    }

    void OnOK() override { this->deferred.Resolve(git_attribute_states_to_js(Napi::Env(this->env), this->states_)); }

   private:
    std::string root_;
    std::vector<std::string> paths_;
    std::string name_;
    GitEnv gitEnv_;
    std::vector<std::optional<std::string>> states_;
  };

}  // namespace fast_fs_hash

#endif
