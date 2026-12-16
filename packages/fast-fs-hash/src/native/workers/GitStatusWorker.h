/**
 * GitStatusWorker: gitStatus on a pool thread. The inputs are copied to owned members on the JS thread before
 * queueing; Execute() runs git_status_run and resolves with the status codes.
 */

#ifndef _FAST_FS_HASH_GIT_STATUS_WORKER_H
#define _FAST_FS_HASH_GIT_STATUS_WORKER_H

#include "../core/AddonWorker.h"
#include "../git-status-core.h"

namespace fast_fs_hash {

  class GitStatusWorker final : public AddonWorker {
   public:
    GitStatusWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::string root,
      std::vector<std::string> paths,
      GitEnv gitEnv,
      bool ignored
    ) :
      AddonWorker(env, deferred, /* pWalk */ true),
      root_(std::move(root)),
      paths_(std::move(paths)),
      gitEnv_(std::move(gitEnv)),
      ignored_(ignored) {}

   protected:
    void Execute() override {
      git_status_run(this->root_, this->paths_, this->gitEnv_, this->ignored_, this->codes_);
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      auto codes = Napi::Uint8Array::New(env, this->codes_.size());
      std::copy(this->codes_.begin(), this->codes_.end(), codes.Data());
      this->deferred.Resolve(codes);
    }

   private:
    std::string root_;
    std::vector<std::string> paths_;
    GitEnv gitEnv_;
    bool ignored_;
    std::vector<uint8_t> codes_;
  };

}  // namespace fast_fs_hash

#endif
