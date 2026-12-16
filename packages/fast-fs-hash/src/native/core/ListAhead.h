#ifndef _FAST_FS_HASH_LIST_AHEAD_H
#define _FAST_FS_HASH_LIST_AHEAD_H

#include "../includes.h"
#include "AddonTask.h"
#include "FshSemaphore.h"
#include "NonCopyable.h"
#include "ThreadPool.h"

#include <atomic>
#include <chrono>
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
   * The next folders a walk will read, listed ahead of it (`Listing::list`) by pool threads in the order it reads them,
   * the last offered first when `DEPTH_FIRST`, each once, by the walk when it reaches one no helper has. An ending walk
   * waits only for the listings being made: list() may read what the walk owns.
   */
  template <typename Listing, bool DEPTH_FIRST = false>
  class ListAhead : NonCopyable {
   public:
    // A large work tree's walk on 16 cores at load 5, against one thread: 2 helpers 1.8x faster, 3 2.5x, 4 2.1x.
    static constexpr int MAX_HELPERS = 3;
    // How long a thread stays awake for the other side, a sleep and its wake costing more than listing a folder: on
    // Linux a warm walk of 20,000 entries is 1.2x slower than on one thread with none, 2x faster with this.
    static constexpr std::chrono::microseconds AWAKE{50};
    // The folders offered at once, so at most these listings are held ahead of the walk, depth first per folder on its
    // path: there 8 lists as fast as 16 to 64.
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

    /** `listing` (a filled slot) offered to the helpers at the next kick(); it is read through take(). */
    void offer(Listing & listing) {
      listing.state.store(ListAheadSlot::OFFERED, std::memory_order_release);  // publishes the folder to a claim
      this->pending_.push_back(&listing);
    }

    /** Hand the helpers what was offered, and start more for the folders beyond the one the walk lists next. */
    void kick() {
      if (this->pool_.is_shutdown()) [[unlikely]] {
        return;
      }
      AddonTask * started[MAX_HELPERS];
      int count = 0;
      {
        const std::scoped_lock lock(this->mu_);
        this->offered_.insert(this->offered_.end(), this->pending_.begin(), this->pending_.end());
        this->kicks_.fetch_add(1, std::memory_order_release);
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
      this->pending_.clear();
      if (count > 0) {
        this->refs_.fetch_add(count, std::memory_order_relaxed);
        this->pool_.enqueue_beside(started, count);
      }
    }

    /** `listing` listed, by the walk now unless a helper claimed it, then once that helper is done. */
    void take(Listing & listing) {
      if (claim_(listing)) [[likely]] {
        listing.list();
        listing.state.store(ListAheadSlot::LISTED, std::memory_order_relaxed);  // the walk's alone: close() passes it
        return;
      }
      this->wait_(listing);
    }

    /** `listing` read: its storage is reused for a later folder. */
    void done(Listing & listing) { this->free_.push_back(&listing); }

    /** The walk's deleter: close(). */
    struct Close {
      void operator()(ListAhead * ahead) const noexcept { ahead->close(); }
    };

    /** The walk ends: helpers stop at their next claim, each listing one is at done, as it may read what the walk
     *  owns. */
    void close() noexcept {
      {
        const std::scoped_lock lock(this->mu_);
        this->closed_ = true;
        this->kicks_.fetch_add(1, std::memory_order_release);
      }
      for (Listing & listing : this->slots_) {
        if (!claim_(listing)) {
          this->wait_(listing);
        }
      }
      this->unref_();
    }

   private:
    struct Helper : AddonTask {
      ListAhead * ahead = nullptr;
      bool busy = false;  // queued or running, under mu_
      void run() noexcept override { this->ahead->help_(*this); }
    };

    ListAhead(ThreadPool & pool, int helpers) : pool_(pool), helpers_(helpers) {
      for (Helper & helper : this->tasks_) {
        helper.ahead = this;
      }
    }

    /** Whether `listing` is now the caller's to list: no other thread was first. */
    static FSH_FORCE_INLINE bool claim_(Listing & listing) noexcept {
      uint8_t state = ListAheadSlot::OFFERED;
      return listing.state.compare_exchange_strong(state, ListAheadSlot::CLAIMED, std::memory_order_acquire);
    }

    /** Until a listing a helper claimed is listed. */
    void wait_(Listing & listing) noexcept {
      if (awake_([&] {
            return listing.state.load(std::memory_order_acquire) == ListAheadSlot::LISTED;
          })) [[likely]] {
        return;
      }
      // Paired with the helper's store of LISTED then load of waitingFor_: one of the two sees the other's store.
      this->waitingFor_.store(&listing, std::memory_order_seq_cst);
      while (listing.state.load(std::memory_order_seq_cst) != ListAheadSlot::LISTED) {
        this->listed_.wait_for_ms(1000);
      }
      this->waitingFor_.store(nullptr, std::memory_order_relaxed);
    }

    /** Whether `ready` came true within AWAKE. */
    template <typename Ready>
    static bool awake_(const Ready & ready) noexcept {
      if (ready()) {
        return true;
      }
      const auto end = std::chrono::steady_clock::now() + AWAKE;
      while (std::chrono::steady_clock::now() < end) {
        for (int i = 0; i < 16; ++i) {
          cpu_pause();
        }
        if (ready()) {
          return true;
        }
      }
      return false;
    }

    /** The next folder offered that nobody claimed, null when none is left. Under mu_. */
    Listing * next_() noexcept {
      Listing * next = nullptr;
      while (next == nullptr && this->head_ < this->offered_.size()) {
        if constexpr (DEPTH_FIRST) {
          next = this->offered_.back();
          this->offered_.pop_back();
        } else {
          next = this->offered_[this->head_++];
        }
        if (next->state.load(std::memory_order_relaxed) != ListAheadSlot::OFFERED) {
          next = nullptr;
        }
      }
      if (this->head_ == this->offered_.size()) {
        this->offered_.clear();
        this->head_ = 0;
      }
      return next;
    }

    void help_(Helper & self) noexcept {
      bool idle = false;  // nothing came in all of AWAKE
      for (;;) {
        Listing * listing = nullptr;
        bool leave = false;
        uint32_t kicks = 0;
        {
          const std::scoped_lock lock(this->mu_);
          listing = this->closed_ ? nullptr : this->next_();
          leave = listing == nullptr && (idle || this->closed_);
          kicks = this->kicks_.load(std::memory_order_relaxed);
          if (leave) {
            self.busy = false;  // `self` may be queued again from here on: touched no more
            --this->running_;
          }
        }
        if (leave) {
          this->unref_();
          return;
        }
        if (listing == nullptr) {
          idle = !awake_([&] {
            return this->kicks_.load(std::memory_order_acquire) != kicks;
          });
          continue;
        }
        idle = false;
        if (!claim_(*listing)) {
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
    std::vector<Listing *> pending_;  // the walk's: offered since the last kick()
    std::mutex mu_;
    std::vector<Listing *> offered_;  // under mu_, from head_ not yet looked at by a helper
    size_t head_ = 0;
    int running_ = 0;
    bool closed_ = false;
    std::atomic<uint32_t> kicks_{0};  // written under mu_: moved by each kick() and by close()
    Helper tasks_[MAX_HELPERS];
    std::atomic<int> refs_{1};
    std::atomic<Listing *> waitingFor_{nullptr};
    Semaphore listed_;
  };

}  // namespace fast_fs_hash

#endif
