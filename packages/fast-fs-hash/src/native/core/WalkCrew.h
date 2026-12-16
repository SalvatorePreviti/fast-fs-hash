#ifndef _FAST_FS_HASH_WALK_CREW_H
#define _FAST_FS_HASH_WALK_CREW_H

#include <algorithm>
#include <condition_variable>
#include <iterator>
#include <mutex>
#include <span>
#include <utility>
#include <vector>

#include "AddonTask.h"
#include "NonCopyable.h"
#include "ThreadPool.h"

namespace fast_fs_hash {

  /**
   * The caller of a walk and at most `HELPERS` pool threads, on one queue: `walk.visit(item, thread)` (0: the caller's)
   * does the newest item and pushes those it finds. A thread waits only for one at work, never for a helper the pool
   * has not started, which touches nothing of a walk that is over; the last to leave frees the crew.
   */
  template <typename Walk, typename Item, int HELPERS>
  class WalkCrew : NonCopyable {
   public:
    static constexpr int THREADS = HELPERS + 1;

    /** `alone`: the caller does it all, in the queue's order. */
    WalkCrew(ThreadPool & pool, Walk & walk, bool alone = false) noexcept :
      pool_(pool),
      walk_(walk),
      most_(alone ? 0 : std::min(HELPERS, static_cast<int>(ThreadPool::hardware_concurrency()) - 1)) {
      for (int i = 0; i < HELPERS; ++i) {
        this->helpers_[i].crew = this;
        this->helpers_[i].thread = i + 1;
      }
    }

    /** Visits `items` and all that is pushed meanwhile, then leaves: the crew is not to be used after. */
    void run(std::vector<Item> items) noexcept {
      this->queue_ = std::move(items);
      this->work_(0);
    }

    /** Queues `items`, moved from. From `startAt` waiting on, a helper joins for each but the one the caller takes. */
    void push(std::span<Item> items, size_t startAt = 2) noexcept {
      AddonTask * joining[HELPERS];
      int count = 0;
      {
        const std::scoped_lock lock(this->mu_);
        std::ranges::move(items, std::back_inserter(this->queue_));
        for (int wake = std::min(this->waiting_, static_cast<int>(items.size())); wake > 0; --wake) {
          this->changed_.notify_one();
        }
        if (this->joined_ < this->most_ && this->queue_.size() >= startAt && !this->pool_.is_shutdown()) [[unlikely]] {
          const int wanted = static_cast<int>(std::min<size_t>(this->most_, this->queue_.size() - 1));
          while (this->joined_ < wanted) {
            joining[count++] = &this->helpers_[this->joined_++];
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
      void run() noexcept override { this->crew->work_(this->thread); }
    };

    void work_(int thread) noexcept {
      std::unique_lock lock(this->mu_);
      for (;;) {
        if (!this->queue_.empty()) [[likely]] {
          Item item = std::move(this->queue_.back());
          this->queue_.pop_back();
          ++this->active_;
          lock.unlock();
          this->walk_.visit(item, thread);
          lock.lock();
          --this->active_;
        } else if (this->active_ != 0) {
          ++this->waiting_;
          this->changed_.wait(lock);
          --this->waiting_;
        } else {
          break;
        }
      }
      this->changed_.notify_all();
      const bool last = --this->present_ == 0;
      lock.unlock();
      if (last) {
        delete this;
      }
    }

    ThreadPool & pool_;
    Walk & walk_;
    const int most_;
    Helper helpers_[HELPERS];

    std::mutex mu_;
    std::condition_variable changed_;  // items queued, or the walk's end
    // Under mu_.
    std::vector<Item> queue_;
    int active_ = 0;  // items in hand
    int waiting_ = 0;  // threads waiting for one
    int joined_ = 0;  // helpers given to the pool
    int present_ = 1;  // the caller, and the helpers not yet gone
  };

}  // namespace fast_fs_hash

#endif
