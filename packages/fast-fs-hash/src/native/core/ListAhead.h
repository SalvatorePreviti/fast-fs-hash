#ifndef _FAST_FS_HASH_LIST_AHEAD_H
#define _FAST_FS_HASH_LIST_AHEAD_H

#include "../includes.h"
#include "AddonTask.h"
#include "FshSemaphore.h"
#include "NonCopyable.h"
#include "ThreadPool.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <vector>

namespace fast_fs_hash {

  /** What a folder's listing made ahead of a walk derives from: who lists it, and when it is read. */
  struct ListAheadSlot {
    static constexpr uint8_t OFFERED = 0;
    static constexpr uint8_t CLAIMED = 1;
    static constexpr uint8_t LISTED = 2;

    std::atomic<uint8_t> state{OFFERED};
  };

  /**
   * The next folders a walk will read, listed ahead of it by pool threads in the order it reads them: each once
   * (`Listing::list`), by whoever claims it first, the walk when it reaches one no helper has. Every judgment stays the
   * walk's. Freed by the last of the walk and its queued helpers, so an ending walk waits on none not started.
   */
  template <typename Listing>
  class ListAhead : NonCopyable {
   public:
    // A large work tree's walk on 16 cores at load 5, against one thread: 2 helpers 1.8x faster, 3 2.5x, 4 2.1x.
    static constexpr int MAX_HELPERS = 3;
    static constexpr int TAKE_SPINS = 256;  // a listing in progress mostly ends within these: no sleep and wake
    // The folders offered at once, so at most these listings are held ahead of the walk: there 8 lists as fast as
    // 16 to 64.
    static constexpr size_t WINDOW = 8;

    static ListAhead * create(ThreadPool & pool) {
      const int hardware = static_cast<int>(ThreadPool::hardware_concurrency()) - 1;
      return new ListAhead(pool, hardware < MAX_HELPERS ? hardware : MAX_HELPERS);
    }

    /** A free slot, its storage a past listing's: filled with the folder to list, then offered. */
    Listing & slot() {
      if (this->free_.empty()) {
        return this->slots_.emplace_back();
      }
      Listing & listing = *this->free_.back();
      this->free_.pop_back();
      return listing;
    }

    /** `listing` (a filled slot) offered to the helpers; it is read through take(). */
    void offer(Listing & listing) {
      listing.state.store(ListAheadSlot::OFFERED, std::memory_order_release);  // publishes the folder to a claim
      const std::scoped_lock lock(this->mu_);
      this->offered_.push_back(&listing);
    }

    /** Start helpers for the folders offered beyond the one the walk lists next. */
    void kick() {
      if (this->pool_.is_shutdown()) [[unlikely]] {
        return;
      }
      AddonTask * started[MAX_HELPERS];
      int count = 0;
      {
        const std::scoped_lock lock(this->mu_);
        const size_t ahead = this->offered_.size() - this->head_;
        for (int i = 0; i < this->helpers_ && static_cast<size_t>(this->running_) + 1 < ahead; ++i) {
          Helper & helper = this->tasks_[i];
          if (!helper.busy) {
            helper.busy = true;
            ++this->running_;
            started[count++] = &helper;
          }
        }
      }
      if (count > 0) {
        this->refs_.fetch_add(count, std::memory_order_relaxed);
        this->pool_.enqueue_beside(started, count);
      }
    }

    /** `listing` listed, by the walk now unless a helper claimed it, then once that helper is done. */
    void take(Listing & listing) {
      uint8_t state = ListAheadSlot::OFFERED;
      if (listing.state.compare_exchange_strong(state, ListAheadSlot::CLAIMED, std::memory_order_acquire)) [[likely]] {
        listing.list();
        return;
      }
      for (int spin = 0; spin < TAKE_SPINS; ++spin) {
        if (listing.state.load(std::memory_order_acquire) == ListAheadSlot::LISTED) {
          return;
        }
        cpu_pause();
      }
      // Paired with the helper's store of LISTED then load of waitingFor_: one of the two sees the other's store.
      this->waitingFor_.store(&listing, std::memory_order_seq_cst);
      while (listing.state.load(std::memory_order_seq_cst) != ListAheadSlot::LISTED) {
        this->listed_.wait_for_ms(1000);
      }
      this->waitingFor_.store(nullptr, std::memory_order_relaxed);
    }

    /** `listing` read: its storage is reused for a later folder. */
    void done(Listing & listing) { this->free_.push_back(&listing); }

    /** The walk's deleter: close(). */
    struct Close {
      void operator()(ListAhead * ahead) const noexcept { ahead->close(); }
    };

    /** The walk ends: helpers stop at their next claim. */
    void close() noexcept {
      {
        const std::scoped_lock lock(this->mu_);
        this->closed_ = true;
      }
      this->unref_();
    }

   private:
    struct Helper : AddonTask {
      ListAhead * ahead = nullptr;
      bool busy = false;  // queued or running, under mu_
      void run() noexcept override {
        ThreadPool::long_task();
        this->ahead->help_(*this);
      }
    };

    ListAhead(ThreadPool & pool, int helpers) : pool_(pool), helpers_(helpers) {
      for (Helper & helper : this->tasks_) {
        helper.ahead = this;
      }
    }

    void help_(Helper & self) noexcept {
      for (;;) {
        Listing * listing = nullptr;
        {
          const std::scoped_lock lock(this->mu_);
          if (!this->closed_) [[likely]] {
            while (this->head_ < this->offered_.size()) {
              Listing * next = this->offered_[this->head_++];
              if (next->state.load(std::memory_order_relaxed) == ListAheadSlot::OFFERED) {
                listing = next;
                break;
              }
            }
            if (this->head_ == this->offered_.size()) {
              this->offered_.clear();
              this->head_ = 0;
            }
          }
          if (listing == nullptr) {
            self.busy = false;  // `self` may be queued again from here on: touched no more
            --this->running_;
          }
        }
        if (listing == nullptr) {
          this->unref_();
          return;
        }
        uint8_t state = ListAheadSlot::OFFERED;
        if (!listing->state.compare_exchange_strong(state, ListAheadSlot::CLAIMED, std::memory_order_acquire)) {
          continue;  // the walk took it first
        }
        listing->list();
        listing->state.store(ListAheadSlot::LISTED, std::memory_order_seq_cst);
        if (this->waitingFor_.load(std::memory_order_seq_cst) == listing) {
          this->listed_.post();
        }
      }
    }

    void unref_() noexcept {
      if (this->refs_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        delete this;
      }
    }

    ThreadPool & pool_;
    const int helpers_;
    std::deque<Listing> slots_;  // the walk's: stable addresses
    std::vector<Listing *> free_;  // the walk's: slots read, to reuse
    std::mutex mu_;
    std::vector<Listing *> offered_;  // under mu_, from head_ not yet looked at by a helper
    size_t head_ = 0;
    int running_ = 0;
    bool closed_ = false;
    Helper tasks_[MAX_HELPERS];
    std::atomic<int> refs_{1};
    std::atomic<Listing *> waitingFor_{nullptr};
    Semaphore listed_;
  };

}  // namespace fast_fs_hash

#endif
