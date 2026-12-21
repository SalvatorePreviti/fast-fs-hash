/**
 * GitSharedRegistry: the one state per key the process shares, in every thread, while anything holds it.
 */

#ifndef _FAST_FS_HASH_GIT_SHARED_REGISTRY_H
#define _FAST_FS_HASH_GIT_SHARED_REGISTRY_H

#include "core/NonCopyable.h"

#include <atomic>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>

namespace fast_fs_hash {

  /** The order of reads made off a shared state's lock, each published in a slot: a call looks (look()) under the
   *  slot's lock and publishes only over an older read (publishes()), else may take the newer one; a read made from
   *  another part, only while that part is published (derives()). An emptied slot's ticket keeps older reads out. */
  class GitReadOrder : NonCopyable {
   public:
    GitReadOrder() = default;

    /** A new ticket, newer than every one before. */
    uint64_t look() noexcept { return this->looks_.fetch_add(1, std::memory_order_relaxed) + 1; }

    /** Whether the read of ticket `look` is newer than the slot's ticket `published`, which it becomes then. */
    static bool publishes(uint64_t & published, uint64_t look) noexcept {
      if (look <= published) {
        return false;
      }
      published = look;
      return true;
    }

    /** Whether a read made from the part `source` may publish: `source` is still `published`, the part of its slot now,
     *  under that slot's lock; else the call answers its own read, publishing and taking none. */
    static bool derives(const void * source, const void * published) noexcept { return source == published; }

   private:
    std::atomic<uint64_t> looks_{0};  // taken under the lock of the slot looked at: in its order there
  };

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
