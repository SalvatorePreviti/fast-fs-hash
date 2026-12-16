/**
 * GitUntrackedWorker: gitUntracked on a pool thread, which other pool threads list ahead of. Resolves with the list,
 * or null where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_UNTRACKED_WORKER_H
#define _FAST_FS_HASH_GIT_UNTRACKED_WORKER_H

#include "../core/AddonWorker.h"
#include "../core/ThreadPool.h"
#include "../git-untracked-core.h"

#include <string>
#include <utility>

namespace fast_fs_hash {

  class GitUntrackedWorker final : public AddonWorker {
   public:
    GitUntrackedWorker(Napi::Env env, Napi::Promise::Deferred deferred, GitUntrackedOptions options) :
      AddonWorker(env, deferred), options_(std::move(options)) {}

   protected:
    void Execute() override {
      ThreadPool::long_walk();
      this->told_ = git_untracked_run(this->options_, ThreadPool::current(), this->list_);
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      this->deferred.Resolve(
        this->told_ ? Napi::Buffer<char>::Copy(env, this->list_.data(), this->list_.size()) : env.Null()
      );
    }

   private:
    GitUntrackedOptions options_;
    std::string list_;
    bool told_ = false;
  };

}  // namespace fast_fs_hash

#endif
