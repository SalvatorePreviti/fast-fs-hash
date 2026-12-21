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

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <utility>

namespace fast_fs_hash {

  /** What an environment told V8 of an objects store several of its repositories read (GitKeptObjects::held). */
  struct GitSharedTold {
    std::shared_ptr<std::atomic<int64_t>> held;  // kept alive while told, so its address names it alone
    size_t holders = 0;
    int64_t told = 0;
  };

  /** By environment and store: each environment's own on its JS thread, past the end of its AddonData, as the last
   *  finalizers of its repositories run at its teardown. */
  inline std::map<std::pair<napi_env, const std::atomic<int64_t> *>, GitSharedTold> & git_shared_told_() {
    thread_local std::map<std::pair<napi_env, const std::atomic<int64_t> *>, GitSharedTold> told;
    return told;
  }

  /** Tells JS of the change in what `repository` keeps beside its calls (GitRepository::heldChange) and in what its
   *  objects store keeps, told once for every repository of the environment reading it; `last`: as its last
   *  reference goes. */
  inline void git_report_held_(Napi::Env env, GitRepository & repository, bool last = false) {
    int64_t change = repository.heldChange(last);
    std::shared_ptr<std::atomic<int64_t>> now = last ? nullptr : repository.objectsHeld();
    std::shared_ptr<std::atomic<int64_t>> & told = repository.toldObjects;
    auto & table = git_shared_told_();
    if (told != now) {
      if (told != nullptr) {
        const auto it = table.find({env, told.get()});
        if (--it->second.holders == 0) {
          change -= it->second.told;
          table.erase(it);
        }
      }
      told = std::move(now);
      if (told != nullptr) {
        ++table.try_emplace({env, told.get()}, GitSharedTold{.held = told}).first->second.holders;
      }
    }
    if (told != nullptr) {
      GitSharedTold & entry = table.find({env, told.get()})->second;
      const int64_t held = entry.held->load(std::memory_order_relaxed);
      change += held - std::exchange(entry.told, held);
    }
    if (change != 0) {
      int64_t total = 0;
      napi_adjust_external_memory(env, change, &total);
    }
  }

  /** A JS object's or a call's reference to a repository; null once let go (gitRepositoryDispose). */
  using GitRepositoryHandle = std::shared_ptr<GitRepository>;

  /** Lets `held` go, on the JS thread, which alone copies and drops a repository's references (a worker's on the pool
   *  only use it): JS is told of what it keeps, all given back where this was the last. */
  inline void git_release_(Napi::Env env, GitRepositoryHandle & held) {
    if (held != nullptr) {
      git_report_held_(env, *held, held.use_count() == 1);
      held.reset();
    }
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

  /** How many times calls on `repository` met a filter's program with no environment given (GitProgramEnv::misses):
   *  read on the JS thread before a call and at its end, a call that saw it move asks again. */
  inline uint64_t git_program_misses_(const GitRepository & repository) {
    return repository.env.programs != nullptr ? repository.env.programs->misses() : 0;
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
      AddonWorker(env, deferred, Call::walks(call)),
      repository_(std::move(repository)),
      misses_(git_program_misses_(*this->repository_)),
      call_(std::move(call)) {}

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
      } else if (git_retries_<Call> && git_program_misses_(*this->repository_) != this->misses_) {
        answer = git_handle_of_(env, this->repository_);
      } else {
        answer = this->call_.result(env);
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
    uint64_t misses_;  // git_program_misses_ as the call began
    Call call_;
    GitDamage damage_;
  };

}  // namespace fast_fs_hash

#endif
