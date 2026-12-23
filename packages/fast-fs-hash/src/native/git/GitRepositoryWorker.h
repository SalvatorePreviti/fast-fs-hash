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
#include "git/git-shared-told.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <utility>

namespace fast_fs_hash {

  /** Tells JS of the change in what the shared states `repository` reads keep. */
  inline void git_report_held_(Napi::Env env, GitRepository & repository) {
    git_report_shared_(env, repository.toldShared, repository.sharedHeld(), 0);
  }

  /** A JS object's or a call's reference to a repository; null once let go (gitRepositoryDispose). */
  using GitRepositoryHandle = std::shared_ptr<GitRepository>;

  /** Lets `held` go, on the JS thread, which alone copies and drops a repository's references (a worker's on the pool
   *  only use it): JS is told of what it keeps, all given back where this was the last, once what it alone held of the
   *  shared states (records a clear() unpublished) is freed with it. */
  inline void git_release_(Napi::Env env, GitRepositoryHandle & held) {
    if (held == nullptr) {
      return;
    }
    if (held.use_count() > 1) {
      git_report_held_(env, *held);
      held.reset();
      return;
    }
    GitSharedHeld told = std::exchange(held->toldShared, GitSharedHeld{});
    held.reset();
    git_report_shared_(env, told, GitSharedHeld{}, 0);
  }

  /** A JS handle holding its own reference to `repository`, let go by gitRepositoryDispose or its finalizer. */
  inline Napi::Value git_handle_of_(Napi::Env env, GitRepositoryHandle repository) {
    return Napi::External<GitRepositoryHandle>::New(
      env, new GitRepositoryHandle(std::move(repository)), [](Napi::Env env, GitRepositoryHandle * owned) {
        git_release_(env, *owned);
        delete owned;
      }
    );
  }

  /** Whether a call of `Call` that ran without the environment of a filter's program answers, in its place, a handle
   *  of its repository to ask again on once JS gave it (gitRepositoryPrograms). */
  template <typename Call>
  inline constexpr bool git_retries_ = requires { Call::RETRIES; };

  /** The GitRepositoryDamagedError of `damage`: (path, as the folders the call asked spell it, object or null). A
   *  plain Error before the class is given. */
  inline Napi::Value git_damage_error_(Napi::Env env, GitDamage & damage) {
    const std::string path = damage.askedPath();
    const AddonData * const addon = AddonData::get(env);
    napi_value made = nullptr;
    if (addon != nullptr && addon->gitDamagedError != nullptr) {
      napi_value type = nullptr;
      napi_get_reference_value(env, addon->gitDamagedError, &type);
      const napi_value args[] = {
        Napi::String::New(env, path),
        damage.object().empty() ? env.Null() : Napi::String::New(env, damage.object()),
      };
      if (type != nullptr && napi_new_instance(env, type, 2, args, &made) == napi_ok) {
        return {env, made};
      }
      if (env.IsExceptionPending()) {
        return env.GetAndClearPendingException().Value();
      }
    }
    return Napi::Error::New(env, "git repository damaged: " + path).Value();
  }

  /** `answer` for JS; where it is null and the caller asks why, a symbol of the reason in its place. */
  inline Napi::Value git_told_(Napi::Env env, Napi::Value answer, const GitDamage & damage) {
    if (!damage.tells || !answer.IsNull()) [[likely]] {
      return answer;
    }
    return Napi::Symbol::New(env, damage.why().empty() ? "unknown" : damage.why());
  }

  /** `Call`: `run(repository, pool)` on the thread, then `result(env)` for JS; `Call::walks(call)`: it may wait for
   *  the disk long. */
  template <typename Call>
  class GitRepositoryWorker final : public AddonWorker {
   public:
    GitRepositoryWorker(
      Napi::Env env, Napi::Promise::Deferred deferred, std::shared_ptr<GitRepository> repository, Call call
    ) :
      AddonWorker(env, deferred, Call::walks(call)),
      repository_(std::move(repository)),
      call_(std::move(call)),
      damage_(this->repository_->tells) {}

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
      Napi::Value answer;
      if (this->damage_.found()) [[unlikely]] {
        answer = git_damage_error_(env, this->damage_);
      } else if (git_retries_<Call> && this->damage_.lacked()) {
        answer = git_handle_of_(env, this->repository_);
      } else {
        answer = git_told_(env, this->call_.result(env), this->damage_);
      }
      git_release_(env, this->repository_);
      if (this->damage_.found()) [[unlikely]] {
        this->deferred.Reject(answer);
      } else {
        this->deferred.Resolve(answer);
      }
    }

   private:
    GitRepositoryHandle repository_;  // the call's own reference, let go at OnOK: never on the pool
    Call call_;
    GitDamage damage_;
  };

}  // namespace fast_fs_hash

#endif
