/**
 * GitConfigWorker: gitConfigEntries on a pool thread. The inputs are copied to owned members on the JS thread before
 * queueing; Execute() runs git_config_run and resolves with the entries.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_WORKER_H
#define _FAST_FS_HASH_GIT_CONFIG_WORKER_H

#include "../core/AddonWorker.h"
#include "../git-config-core.h"

namespace fast_fs_hash {

  /** The entries as a JS array of `[key, value | null]`, null for none. */
  inline Napi::Value git_config_entries_to_js(
    Napi::Env env, const std::optional<std::vector<GitConfigEntry>> & entries
  ) {
    if (!entries) {
      return env.Null();
    }
    auto out = Napi::Array::New(env, entries->size());
    for (size_t i = 0; i < entries->size(); ++i) {
      const auto & [key, value] = (*entries)[i];
      auto pair = Napi::Array::New(env, 2);
      pair.Set(0U, Napi::String::New(env, key));
      pair.Set(1U, value ? Napi::String::New(env, *value) : env.Null());
      out.Set(static_cast<uint32_t>(i), pair);
    }
    return out;
  }

  class GitConfigWorker final : public AddonWorker {
   public:
    GitConfigWorker(
      Napi::Env env, Napi::Promise::Deferred deferred, std::string root, GitConfigFiles of, GitEnv gitEnv
    ) :
      AddonWorker(env, deferred), root_(std::move(root)), gitEnv_(std::move(gitEnv)), of_(of) {}

   protected:
    void Execute() override {
      this->entries_ = git_config_run(this->root_, this->of_, this->gitEnv_);
      this->signal();
    }

    void OnOK() override { this->deferred.Resolve(git_config_entries_to_js(Napi::Env(this->env), this->entries_)); }

   private:
    std::string root_;
    GitEnv gitEnv_;
    std::optional<std::vector<GitConfigEntry>> entries_;
    GitConfigFiles of_;
  };

}  // namespace fast_fs_hash

#endif
