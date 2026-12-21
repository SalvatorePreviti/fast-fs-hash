/**
 * git-shared-told.h: what each JS environment tells V8 of the git state its repositories and watchers share.
 */

#ifndef _FAST_FS_HASH_GIT_SHARED_TOLD_H
#define _FAST_FS_HASH_GIT_SHARED_TOLD_H

#include "core/includes.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <utility>

namespace fast_fs_hash {

  /** What an environment told V8 of a state several of its repositories and watchers read (GitKeptObjects::held,
   *  GitWorkTree::held). */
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

  /** Tells JS, with `change`, of the change in what the shared states `told` (a holder's, null for none) keep, then has
   *  it hold those of `now`, as many, in their place: each told once for every holder of the environment. */
  template <typename Held>
  void git_report_shared_(Napi::Env env, Held & told, const Held & now, int64_t change) {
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

}  // namespace fast_fs_hash

#endif
