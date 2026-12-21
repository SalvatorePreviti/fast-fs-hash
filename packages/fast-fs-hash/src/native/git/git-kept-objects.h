/**
 * GitKeptObjects: what is kept of one objects store (its folders, alternates included, and its id size), shared by
 * every GitRepository reading it, in every thread of the process.
 */

#ifndef _FAST_FS_HASH_GIT_KEPT_OBJECTS_H
#define _FAST_FS_HASH_GIT_KEPT_OBJECTS_H

#include "core/NonCopyable.h"
#include "git/git-commit-graph-core.h"
#include "git/git-files.h"
#include "git/git-objects-core.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** The packs and the commit-graph of one objects store, kept by the rules each part's comment gives; held while a
   *  repository or a call holds it, then freed with its entry in the registry (of()). */
  class GitKeptObjects : NonCopyable {
   public:
    const std::vector<std::string> folders;  // real paths, in git's order
    const size_t oidSize;
    // About the heap bytes it keeps (GitPackSet::keep's), which each JS environment holding it reports once
    const std::shared_ptr<std::atomic<int64_t>> held = std::make_shared<std::atomic<int64_t>>(0);

    /** The store of `folders`, real paths, and `oidSize`: the one kept while anything holds it, else a new one. */
    static std::shared_ptr<GitKeptObjects> of(std::vector<std::string> folders, size_t oidSize) {
      Registry & registry = registry_();
      const std::scoped_lock lock(registry.mutex);
      const auto it = registry.entries.try_emplace(Key(std::move(folders), oidSize)).first;
      Entry & entry = it->second;
      if (std::shared_ptr<GitKeptObjects> kept = entry.held.lock()) {
        return kept;
      }
      std::shared_ptr<GitKeptObjects> made(new GitKeptObjects(it->first.first, oidSize), [](GitKeptObjects * gone) {
        {
          Registry & registry = registry_();
          const std::scoped_lock lock(registry.mutex);
          if (
            const auto it = registry.entries.find(Key(gone->folders, gone->oidSize));
            it != registry.entries.end() && it->second.raw == gone
          ) {
            registry.entries.erase(it);
          }
        }
        delete gone;  // past the lock: its packs unmap
      });
      entry.held = made;
      entry.raw = made.get();
      return made;
    }

    /** The commit-graph of the store, taken again while each file it looked at is as it was; kept once its files are
     *  seen unchanged from one call to the next, so files git keeps replacing hold no map whose release a call pays.
     *  Windows maps one per call: git cannot replace a file mapped there. */
    std::shared_ptr<const GitCommitGraph> commitGraph() {
#ifndef _WIN32
      std::shared_ptr<const GitCommitGraph> kept;
      {
        const std::scoped_lock lock(this->commitGraphMutex_);
        kept = this->commitGraph_;
      }
      if (kept != nullptr && kept->same(this->folders, this->oidSize)) {
        return kept;
      }
#endif
      auto graph = std::make_shared<GitCommitGraph>();
      graph->open(this->folders, this->oidSize);
#ifndef _WIN32
      std::shared_ptr<const GitCommitGraph> dropped;  // released past the lock
      const std::scoped_lock lock(this->commitGraphMutex_);
      const uint64_t seen = std::exchange(this->commitGraphSeen_, graph->filesKey());
      dropped = std::exchange(this->commitGraph_, seen == this->commitGraphSeen_ ? graph : nullptr);
#endif
      return graph;
    }

    /** The packs of the store: the kept ones while same() says so, else listed anew. Kept once a call lists them as the
     *  call before did and they are keepable(); a listing at a miss (`relist`) only replaces a set already kept, so a
     *  call alone keeps nothing. Windows lists per call: git cannot replace or delete a file mapped there. */
    std::shared_ptr<const GitPackSet> packs(bool relist) {
#ifdef _WIN32
      static_cast<void>(relist);
#else
      if (!relist) {
        std::shared_ptr<const GitPackSet> kept;
        {
          const std::scoped_lock lock(this->packsMutex_);
          kept = this->packs_;
        }
        if (kept != nullptr && kept->same(this->folders, this->oidSize)) {
          return kept;
        }
      }
#endif
      auto packs = std::make_shared<const GitPackSet>(this->folders, this->oidSize);
#ifndef _WIN32
      std::shared_ptr<const GitPackSet> dropped;  // released past the lock
      const std::scoped_lock lock(this->packsMutex_);
      if (relist) {
        if (this->packs_ != nullptr) {
          dropped = std::exchange(this->packs_, packs->keepable() ? packs : nullptr);
        }
      } else {
        const uint64_t seen = std::exchange(this->packsSeen_, packs->key());
        dropped = std::exchange(this->packs_, seen == this->packsSeen_ && packs->keepable() ? packs : nullptr);
      }
      if (this->packs_ == packs) {
        packs->keep(this->held);
      }
#endif
      return packs;
    }

    /** Forgets what it keeps, for every holder: their next calls read anew. */
    void clear() {
      std::shared_ptr<const GitCommitGraph> graph;  // both released past the locks
      std::shared_ptr<const GitPackSet> packs;
      {
        const std::scoped_lock lock(this->commitGraphMutex_);
        graph = std::exchange(this->commitGraph_, nullptr);
        this->commitGraphSeen_ = 0;
      }
      const std::scoped_lock lock(this->packsMutex_);
      packs = std::exchange(this->packs_, nullptr);
      this->packsSeen_ = 0;
    }

   private:
    using Key = std::pair<std::vector<std::string>, size_t>;

    struct Entry {
      std::weak_ptr<GitKeptObjects> held;
      const GitKeptObjects * raw = nullptr;  // which one `held` was: a gone one erases only its own entry
    };

    struct Registry {
      std::mutex mutex;  // taken to find or make a store, and as one goes
      std::map<Key, Entry> entries;
    };

    /** One for the process, its worker threads included; never freed, as a store may go after the last thread's
     *  teardown. */
    static Registry & registry_() {
      static Registry * const registry = new Registry();
      return *registry;
    }

    GitKeptObjects(std::vector<std::string> real, size_t size) : folders(std::move(real)), oidSize(size) {}

    std::mutex commitGraphMutex_;  // the two below
    std::shared_ptr<const GitCommitGraph> commitGraph_;
    uint64_t commitGraphSeen_ = 0;  // filesKey() of the last one opened: kept where the next is read as it was
    std::mutex packsMutex_;  // the two below
    std::shared_ptr<const GitPackSet> packs_;
    uint64_t packsSeen_ = 0;  // key() of the last set listed
  };

}  // namespace fast_fs_hash

#endif
