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
#include <array>
#include <utility>

namespace fast_fs_hash {

  /** What an environment told V8 of a state several of its repositories read (GitKeptObjects::held, GitWorkTree::held).
   */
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

  /** The shared states a repository reads (GitRepository::sharedHeld): the objects store and the work tree. */
  using GitSharedHeld = std::array<std::shared_ptr<std::atomic<int64_t>>, 2>;

  /** Tells JS, with `change`, of the change in what the shared states `told` (a repository's toldShared) keep, then
   *  has it hold those of `now` in their place: each told once for every repository of the environment reading it. */
  inline void git_report_shared_(Napi::Env env, GitSharedHeld & told, const GitSharedHeld & now, int64_t change) {
    auto & table = git_shared_told_();
    // The state's count as now, whoever leaves it: a clear() empties it for its other holders too
    const auto settle = [&](GitSharedTold & entry) {
      const int64_t held = entry.held->load(std::memory_order_relaxed);
      change += held - std::exchange(entry.told, held);
    };
    for (size_t i = 0; i < now.size(); ++i) {
      if (told[i] != nullptr) {
        settle(table.find({env, told[i].get()})->second);
      }
      if (told[i] == now[i]) {
        continue;
      }
      if (told[i] != nullptr) {
        const auto it = table.find({env, told[i].get()});
        if (--it->second.holders == 0) {
          change -= it->second.told;
          table.erase(it);
        }
      }
      told[i] = now[i];
      if (told[i] != nullptr) {
        GitSharedTold & entry = table.try_emplace({env, told[i].get()}, GitSharedTold{.held = told[i]}).first->second;
        ++entry.holders;
        settle(entry);
      }
    }
    if (change != 0) {
      int64_t total = 0;
      napi_adjust_external_memory(env, change, &total);
    }
  }

  /** Tells JS of the change in what `repository` keeps beside its calls (GitRepository::heldChange) and in what the
   *  shared states it reads keep. */
  inline void git_report_held_(Napi::Env env, GitRepository & repository) {
    git_report_shared_(env, repository.toldShared, repository.sharedHeld(), repository.heldChange());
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
    const int64_t change = held->heldChange(true);
    GitSharedHeld told = std::exchange(held->toldShared, GitSharedHeld{});
    held.reset();
    git_report_shared_(env, told, GitSharedHeld{}, change);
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
      Napi::Value answer;
      if (this->damage_.found()) [[unlikely]] {
        answer = git_damage_error_(env, this->damage_);
      } else if (git_retries_<Call> && this->damage_.lacked()) {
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
    Call call_;
    GitDamage damage_;
  };

}  // namespace fast_fs_hash

#endif
