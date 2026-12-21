/**
 * GitRepositoryWorker: a call on a GitRepository, run on a pool thread. It shares the repository: one the JS side drops
 * or clears meanwhile lives until the call ends.
 */

#ifndef _FAST_FS_HASH_GIT_REPOSITORY_WORKER_H
#define _FAST_FS_HASH_GIT_REPOSITORY_WORKER_H

#include "core/AddonWorker.h"
#include "core/ThreadPool.h"
#include "git/GitRepository.h"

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
      this->call_.run(*this->repository_, ThreadPool::current());
      this->signal();
    }

    void OnOK() override {
      git_report_held_(Napi::Env(this->env), *this->repository_);
      this->deferred.Resolve(this->call_.result(Napi::Env(this->env)));
    }

   private:
    const std::shared_ptr<GitRepository> repository_;
    Call call_;
  };

}  // namespace fast_fs_hash

#endif
