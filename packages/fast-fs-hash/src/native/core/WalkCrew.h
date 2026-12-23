#ifndef _FAST_FS_HASH_WALK_CREW_H
#define _FAST_FS_HASH_WALK_CREW_H

#include <algorithm>
#include <condition_variable>
#include <iterator>
#include <mutex>
#include <span>
#include <utility>
#include <vector>

#include "core/AddonTask.h"
#include "core/NonCopyable.h"
#include "core/ThreadPool.h"

namespace fast_fs_hash {

  /**
   * The caller of a walk and at most `HELPERS` pool threads, on one queue: `walk.visit(item, thread)` (0: the caller's)
   * does the newest item and pushes those it finds. A helper has its pool thread only while items wait; the caller
   * alone waits, for those at work and not for a helper still to start, which touches nothing of a walk that is over.
   */
  template <typename Walk, typename Item, int HELPERS>
  class WalkCrew : NonCopyable {
   public:
    static constexpr int THREADS = HELPERS + 1;

    /** With `most` of 0 the caller does it all, in the queue's order. */
    WalkCrew(ThreadPool & pool, Walk & walk, int most = HELPERS) noexcept : pool_(pool), walk_(walk) {
      most = std::min({most, HELPERS, static_cast<int>(ThreadPool::hardware_concurrency()) - 1});
      for (int i = 0; i < most; ++i) {
        this->helpers_[i].crew = this;
        this->helpers_[i].thread = i + 1;
        this->free_[this->freeCount_++] = &this->helpers_[i];
      }
    }

    /** Visits `items` and all that is pushed meanwhile, then leaves: the crew is not to be used after. What push()
     * queued before is dropped: work found first is pushed from a visit. */
    void run(std::vector<Item> items) noexcept {
      this->queue_ = std::move(items);
      this->work_(0);
    }

    /** Queues `items`, moved from. Once `startAt` have waited, a helper is given to the pool for each that waits but
     *  the one this thread takes next: a visit that found none pushes none, for those that waited before it. */
    void push(std::span<Item> items, size_t startAt = 2) noexcept {
      AddonTask * joining[HELPERS];
      int count = 0;
      {
        const std::scoped_lock lock(this->mu_);
        std::ranges::move(items, std::back_inserter(this->queue_));
        const size_t waiting = this->queue_.size();
        if (waiting != 0) {
          this->wake_caller_();
        }
        this->started_ |= waiting >= startAt;
        if (this->started_ && !this->pool_.is_shutdown()) {
          while (this->freeCount_ != 0 && static_cast<size_t>(this->coming_) + 1 < waiting) {
            joining[count++] = this->free_[--this->freeCount_];
            ++this->coming_;
          }
          this->present_ += count;
        }
      }
      if (count != 0) [[unlikely]] {
        this->pool_.enqueue_beside(joining, count);
      }
    }

   private:
    struct Helper : AddonTask {
      WalkCrew * crew = nullptr;
      int thread = 0;
      void run() noexcept override {
        ThreadPool::long_task();
        this->crew->work_(this->thread);
      }
    };

    /** Wakes the caller, if it waits, to take an item or to leave. */
    void wake_caller_() noexcept {
      if (this->callerWaits_) {
        this->callerWaits_ = false;
        ++this->coming_;
        this->changed_.notify_one();
      }
    }

    void work_(int thread) noexcept {
      std::unique_lock lock(this->mu_);
      this->coming_ -= thread == 0 ? 0 : 1;
      for (;;) {
        if (!this->queue_.empty()) [[likely]] {
          Item item = std::move(this->queue_.back());
          this->queue_.pop_back();
          ++this->active_;
          lock.unlock();
          this->walk_.visit(item, thread);
          lock.lock();
          --this->active_;
        } else if (thread == 0 && this->active_ != 0) {
          this->callerWaits_ = true;
          this->changed_.wait(lock, [this] {
            return !this->callerWaits_;
          });
          --this->coming_;
        } else {
          break;
        }
      }
      if (thread != 0) {
        this->free_[this->freeCount_++] = &this->helpers_[thread - 1];
        if (this->active_ == 0) {
          this->wake_caller_();
        }
      }
      const bool last = --this->present_ == 0;
      lock.unlock();
      if (last) {
        delete this;
      }
    }

    ThreadPool & pool_;
    Walk & walk_;
    Helper helpers_[HELPERS];

    std::mutex mu_;
    std::condition_variable changed_;  // the caller's: items queued, or the walk's end
    // Under mu_.
    std::vector<Item> queue_;
    Helper * free_[HELPERS];
    int freeCount_ = 0;  // helpers the pool does not have
    int coming_ = 0;  // threads woken or given to the pool for an item, not yet there
    int active_ = 0;  // items in hand
    int present_ = 1;  // the caller, and the helpers the pool has
    bool started_ = false;  // enough has waited once for helpers to be worth it
    bool callerWaits_ = false;
  };

}  // namespace fast_fs_hash

#endif
