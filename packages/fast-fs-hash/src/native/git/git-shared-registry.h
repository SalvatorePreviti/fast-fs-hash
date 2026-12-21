/**
 * GitSharedRegistry: the one state per key the process shares, in every thread, while anything holds it.
 */

#ifndef _FAST_FS_HASH_GIT_SHARED_REGISTRY_H
#define _FAST_FS_HASH_GIT_SHARED_REGISTRY_H

#include "core/NonCopyable.h"

#include <map>
#include <memory>
#include <mutex>

namespace fast_fs_hash {

  /** States of `T` by `Key`, each held while a repository or a call holds it, then freed with its entry: no sweep.
   *  One per process, never freed, as a state may go after the last thread's teardown. */
  template <typename T, typename Key>
  class GitSharedRegistry : NonCopyable {
   public:
    /** The state of `key` while anything holds it, else `make()`'s, a new `T *` it owns from then. */
    template <typename Make>
    std::shared_ptr<T> of(const Key & key, const Make & make) {
      const std::scoped_lock lock(this->mutex_);
      Entry & entry = this->entries_[key];
      if (std::shared_ptr<T> kept = entry.held.lock()) {
        return kept;
      }
      std::shared_ptr<T> made(make(), [this, key](T * gone) {
        {
          const std::scoped_lock lock(this->mutex_);
          if (const auto it = this->entries_.find(key); it != this->entries_.end() && it->second.raw == gone) {
            this->entries_.erase(it);
          }
        }
        delete gone;  // past the lock: what it maps unmaps
      });
      entry.held = made;
      entry.raw = made.get();
      return made;
    }

   private:
    struct Entry {
      std::weak_ptr<T> held;
      const T * raw = nullptr;  // which one `held` was: a gone one erases only its own entry
    };

    std::mutex mutex_;  // taken to find or make a state, and as one goes
    std::map<Key, Entry> entries_;
  };

}  // namespace fast_fs_hash

#endif
