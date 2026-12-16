/**
 * GitListWorker: gitTracked or gitUntracked, as Options' git_list_run tells, on a pool thread; other pool threads list
 * ahead of gitUntracked's walk. Resolves with the list, or null where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_LIST_WORKER_H
#define _FAST_FS_HASH_GIT_LIST_WORKER_H

#include "../core/AddonWorker.h"
#include "../core/ThreadPool.h"
#include "../git-tracked-core.h"
#include "../git-untracked-core.h"

#include <string>
#include <utility>

namespace fast_fs_hash {

  template <typename Options>
  class GitListWorker final : public AddonWorker {
   public:
    GitListWorker(Napi::Env env, Napi::Promise::Deferred deferred, Options options) :
      AddonWorker(env, deferred, /* pWalk */ true), options_(std::move(options)) {}

   protected:
    void Execute() override {
      this->told_ = git_list_run(this->options_, ThreadPool::current(), this->list_);
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      this->deferred.Resolve(
        this->told_ ? Napi::Buffer<char>::Copy(env, this->list_.data(), this->list_.size()) : env.Null()
      );
    }

   private:
    Options options_;
    std::string list_;
    bool told_ = false;
  };

}  // namespace fast_fs_hash

#endif
