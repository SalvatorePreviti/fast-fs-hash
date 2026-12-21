/**
 * GitRepositoryWorker: a call on a GitRepository, run on a pool thread. It shares the repository: one the JS side drops
 * or clears meanwhile lives until the call ends.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_WORKER_H
#define _FAST_FS_HASH_GIT_REPOSITORY_WORKER_H

#include "core/AddonWorker.h"
#include "core/ThreadPool.h"
#include "git/GitRepository.h"
#include "git/git-damage.h"

#include <memory>
#include <utility>

namespace fast_fs_hash {

  /** Tells JS of the change in what `repository` keeps beside its calls (GitRepository::heldChange); `last`: as its
   *  handle goes. */
  inline void git_report_held_(Napi::Env env, GitRepository & repository, bool last = false) {
    if (const int64_t change = repository.heldChange(last); change != 0) {
      int64_t total = 0;
      napi_adjust_external_memory(env, change, &total);
    }
  }

  /** The GitRepositoryDamagedError of `damage`: (path, object or null). A plain Error before the class is given. */
  inline Napi::Value git_damage_error_(Napi::Env env, const GitDamage & damage) {
    const AddonData * const addon = AddonData::get(env);
    napi_value made = nullptr;
    if (addon != nullptr && addon->gitDamagedError != nullptr) {
      napi_value type = nullptr;
      napi_get_reference_value(env, addon->gitDamagedError, &type);
      const napi_value args[] = {
        Napi::String::New(env, damage.path()),
        damage.object().empty() ? env.Null() : Napi::String::New(env, damage.object()),
      };
      if (type != nullptr && napi_new_instance(env, type, 2, args, &made) == napi_ok) {
        return {env, made};
      }
      if (env.IsExceptionPending()) {
        return env.GetAndClearPendingException().Value();
      }
    }
    return Napi::Error::New(env, "git repository damaged: " + damage.path()).Value();
  }

  /** `Call`: `run(repository, pool)` on the thread, then `result(env)` for JS; `Call::walks(call)`: it may wait for
   *  the disk long. */
  template <typename Call>
  class GitRepositoryWorker final : public AddonWorker {
   public:
    GitRepositoryWorker(
      Napi::Env env, Napi::Promise::Deferred deferred, std::shared_ptr<GitRepository> repository, Call call
    ) :
      AddonWorker(env, deferred, Call::walks(call)), repository_(std::move(repository)), call_(std::move(call)) {}

   protected:
    void Execute() override {
      {
        const GitDamageScope scope(&this->damage_);
        this->call_.run(*this->repository_, ThreadPool::current());
      }
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      git_report_held_(env, *this->repository_);
      if (this->damage_.found()) [[unlikely]] {
        this->deferred.Reject(git_damage_error_(env, this->damage_));
      } else {
        this->deferred.Resolve(this->call_.result(env));
      }
    }

   private:
    const std::shared_ptr<GitRepository> repository_;
    Call call_;
    GitDamage damage_;
  };

}  // namespace fast_fs_hash

#endif
