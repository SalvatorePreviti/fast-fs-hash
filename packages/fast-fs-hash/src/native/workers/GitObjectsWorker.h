/**
 * GitObjectsWorker: a query of git's objects on a pool thread, its options copied before it is queued. Resolves with
 * the bytes it wrote, or null where only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_OBJECTS_WORKER_H
#define _FAST_FS_HASH_GIT_OBJECTS_WORKER_H

#include "../core/AddonWorker.h"

#include <string>
#include <utility>

namespace fast_fs_hash {

  /** `Run`: `bool (const Options &, std::string & out)`, false where only git can tell. */
  template <typename Options, auto Run>
  class GitObjectsWorker final : public AddonWorker {
   public:
    GitObjectsWorker(Napi::Env env, Napi::Promise::Deferred deferred, Options options) :
      AddonWorker(env, deferred), options_(std::move(options)) {}

   protected:
    void Execute() override {
      this->told_ = Run(this->options_, this->out_);
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      this->deferred.Resolve(
        this->told_ ? Napi::Buffer<char>::Copy(env, this->out_.data(), this->out_.size()) : env.Null()
      );
    }

   private:
    Options options_;
    std::string out_;
    bool told_ = false;
  };

}  // namespace fast_fs_hash

#endif
