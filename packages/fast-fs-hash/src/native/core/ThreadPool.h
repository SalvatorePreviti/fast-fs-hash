#ifndef _FAST_FS_HASH_THREAD_POOL_H
#define _FAST_FS_HASH_THREAD_POOL_H

#include "core/ForkJob.h"  // IWYU pragma: export
#include "core/FshSemaphore.h"

#ifdef _WIN32
#  include <process.h>
#else
#  include <pthread.h>
#endif

#include <algorithm>
#include <mutex>

namespace fast_fs_hash {

  /**
   * Per-addon-instance thread pool.
   *
   * Threads spawn on demand and self-terminate after IDLE_TIMEOUT_MS of inactivity.
   * shutdown() sets the flag, wakes all, joins all — draining remaining tasks first.
   * trim() wakes idle threads so they can check and exit if no work is pending.
   *
   * Tasks run in the order they are submitted, but walks over walk_limit_ wait and the tasks after them pass: walks
   * and the other tasks have an intrusive FIFO list each, guarded by one TTAS spinlock held for a few operations.
   *
   * Wakeup signaling uses an idle_count_ to avoid wasted semaphore posts:
   * only threads that are actually blocked in wait_for_ms() are woken.
   *
   * Short tasks share one thread; one that will keep its thread says so (long_task), and the pool has a thread
   * more than those, up to the cap; a lock wait goes past the cap.
   */
  class ThreadPool : NonCopyable {
   public:
    static constexpr int MAX_WORKERS = 32;
    // A shorter list ends before a thread started beside it helps: bursts of 9 files took 4 times the CPU, no faster.
    static constexpr size_t LONG_LIST_FILES = 256;
    static constexpr size_t THREAD_STACK_SIZE = 256 * 1024;
    static constexpr int DEFAULT_IDLE_TIMEOUT_MS = 15000;

    /** Thread idle timeout in ms. Read once from FAST_FS_HASH_POOL_IDLE_TIMEOUT_MS env var. */
    static int idle_timeout_ms() noexcept {
      static const int timeoutMs = [] {
        const char * env = std::getenv("FAST_FS_HASH_POOL_IDLE_TIMEOUT_MS");
        if (env && env[0] != '\0') {
          const long val = std::strtol(env, nullptr, 10);
          if (val > 0 && val <= 3600000) {
            return static_cast<int>(val);
          }
        }
        return DEFAULT_IDLE_TIMEOUT_MS;
      }();
      return timeoutMs;
    }

    using Task = AddonTask;

    ThreadPool() = default;
    ~ThreadPool() { this->shutdown(); }

    /** Return the number of online CPUs (cached, called once). */
    static FSH_FORCE_INLINE unsigned hardware_concurrency() noexcept {
      static const unsigned hardware = [] {
#ifdef _WIN32
        SYSTEM_INFO si;
        GetSystemInfo(&si);
        return static_cast<unsigned>(si.dwNumberOfProcessors);
#else
        const long n = sysconf(_SC_NPROCESSORS_ONLN);
        return n > 0 ? static_cast<unsigned>(n) : 1U;
#endif
      }();
      return hardware;
    }

    /**
     * Compute the number of threads to use for a parallel job.
     *
     * @param concurrency  Requested thread count (0 = use hardware_concurrency).
     * @param work_count   Total work items.
     * @param max_threads  Upper bound on threads.
     * @param min_per_thread  Minimum work items per thread to avoid over-splitting.
     * @return Clamped thread count in [1, MAX_WORKERS].
     */
    static int compute_threads(int concurrency, size_t work_count, int max_threads, size_t min_per_thread) noexcept {
      int hardware = static_cast<int>(hardware_concurrency());
      if (hardware < 2) [[unlikely]] {
        hardware = 2;
      }
      int threads = concurrency > 0 ? concurrency : hardware;
      threads = std::min(threads, max_threads);
      if (threads > MAX_WORKERS) [[unlikely]] {
        threads = MAX_WORKERS;
      }
      const int by_work = static_cast<int>((work_count + min_per_thread - 1) / min_per_thread);
      threads = std::min(threads, by_work);
      if (threads < 1) [[unlikely]] {
        threads = 1;
      }
      return threads;
    }

    /**
     * Fork count threads via a caller-owned ForkJob.
     * Pushes count tasks, ensures threads exist, then wakes them.
     * If count <= 0, calls forkDone() immediately (no threads spawned).
     */
    template <typename T>
    void submit(T & job, int count) noexcept {
      if (count <= 0) [[unlikely]] {
        job.forkDone();
        return;
      }

      job.remaining.store(count, std::memory_order_relaxed);
      job.nextSlot.store(count, std::memory_order_relaxed);

      // Push all tasks first, then ensure threads + wake.
      // Order matters: tasks must be visible before ensure_threads_ checks,
      // so thread_self_exit_ sees them via pop_task_().
      for (int i = 0; i < count; ++i) {
        job.tasks[i].job = &job;
        this->push_task_(&job.tasks[i]);
      }
      this->ensure_threads_(count);
      this->notify_n_(count);
    }

    /**
     * Add more threads to a running ForkJob. Thread-safe — callable from pool threads.
     * MUST be called from within forkWork() (i.e. by a thread that is part of
     * the job's remaining count) to guarantee the job stays alive.
     *
     * @return Count actually added (limited by MaxTasks and hardware_concurrency).
     */
    template <typename T>
    int expand(T & job, int additional) noexcept {
      if (additional <= 0) {
        return 0;
      }
      constexpr int kMaxSlots = T::MAX_TASKS;
      const int hwMax = max_threads_();
      const int maxSlots = hwMax < kMaxSlots ? hwMax : kMaxSlots;

      int added = 0;
      for (int i = 0; i < additional; ++i) {
        const int slot = job.nextSlot.fetch_add(1, std::memory_order_relaxed);
        if (slot >= maxSlots) {
          job.nextSlot.store(maxSlots, std::memory_order_relaxed);
          break;
        }
        job.tasks[slot].job = &job;
        // Increment remaining BEFORE pushing the task. Use release so that
        // the new task's fetch_sub(acq_rel) in ForkTask::run() sees this.
        job.remaining.fetch_add(1, std::memory_order_release);
        this->push_task_(&job.tasks[slot]);
        ++added;
      }

      if (added > 0) {
        this->ensure_threads_(job.nextSlot.load(std::memory_order_relaxed));
        this->notify_n_(added);
      }
      return added;
    }

    /** Enqueue a single task on a pool thread. */
    void enqueue(Task & task) noexcept {
      const bool walk = task.walk;  // once pushed, the task may run and free itself
      this->push_task_(&task);
      this->ensure_threads_(1, walk);
      if (walk) {
        this->notify_walks_(1);
      } else {
        this->notify_one_();
      }
    }

    /** Enqueue `count` helpers of a walk, each to run on a thread of its own beside the caller's, up to the pool's cap.
     *  They are walks themselves: before the walks that wait, a burst of small ones would take more CPU, no faster. */
    void enqueue_beside(Task * const * tasks, int count) noexcept {
      for (int i = 0; i < count; ++i) {
        tasks[i]->walk = true;
        this->push_task_(tasks[i]);
      }
      this->ensure_threads_(count, true);
      this->notify_walks_(count);
    }

    /** Wake idle threads so they can self-terminate if no work is pending. */
    void trim() noexcept {
      if (this->state_.load(std::memory_order_relaxed) == STATE_SHUTDOWN) {
        return;
      }
      this->trim_gen_.fetch_add(1, std::memory_order_release);
      const int idle = this->idle_count_.load(std::memory_order_relaxed);
      for (int i = 0; i < idle; ++i) {
        this->wake_.post();
      }
    }

    /**
     * Shut down the pool: set the shutdown flag, wake all threads, join all.
     * Safe to call multiple times (second call is a no-op).
     * Any tasks still in the queue are drained by worker threads before they exit.
     */
    void shutdown() noexcept {
      uint32_t expected = STATE_RUNNING;
      if (!this->state_.compare_exchange_strong(expected, STATE_SHUTDOWN, std::memory_order_acq_rel)) {
        return;
      }

      int count;
#ifdef _WIN32
      HANDLE handles[MAX_WORKERS];
#else
      pthread_t threads[MAX_WORKERS];
#endif
      {
        const std::scoped_lock lock(this->mu_);
        count = this->thread_count_.load(std::memory_order_relaxed);
        for (int i = 0; i < count; ++i) {
          this->wake_.post();
#ifdef _WIN32
          handles[i] = this->handles_[i];
#else
          threads[i] = this->threads_[i];
#endif
        }
        this->thread_count_.store(0, std::memory_order_relaxed);
      }

      for (int i = 0; i < count; ++i) {
#ifdef _WIN32
        WaitForSingleObject(handles[i], INFINITE);
        CloseHandle(handles[i]);
#else
        pthread_join(threads[i], nullptr);
#endif
      }
    }

    /** The pool running the calling thread's task, null on a thread no pool owns. */
    static FSH_FORCE_INLINE ThreadPool * current() noexcept {
      const Worker * worker = current_();
      return worker == nullptr ? nullptr : worker->pool;
    }

    /** Called by a running task once it knows it will keep its thread (a large file). Does nothing on a thread no pool
     *  owns. Of these calls in one task, the last decides what it counts as. */
    static void long_task() noexcept { keep_thread_(&ThreadPool::long_count_); }

    /** long_task() for a task about to wait for a lock: it needs no CPU, so the pool may have a thread past its cap
     *  for it, up to MAX_WORKERS. The call that frees the lock may be one of those queued. */
    static void long_wait() noexcept { keep_thread_(&ThreadPool::wait_count_); }

    /** long_task() for a buffer or file of `bytes`, when they fill a read buffer: a burst of such is then faster on
     *  several threads. */
    static FSH_FORCE_INLINE void long_bytes(uint64_t bytes) noexcept {
      if (bytes >= READ_BUFFER_SIZE) {
        long_task();
      }
    }

    /** long_task() for one thread of a job on `files` files, enough of which keep it. */
    static FSH_FORCE_INLINE void long_list(size_t files) noexcept {
      if (files >= LONG_LIST_FILES) {
        long_task();
      }
    }

    /** Called by a task before it tells its result: the call made on hearing it starts no thread beside this one. */
    static FSH_FORCE_INLINE void end_long_task() noexcept {
      Worker * worker = current_();
      if (worker != nullptr) [[likely]] {
        worker->uncount();
      }
    }

    /** Returns true if the pool has been shut down. Lock-free relaxed read. */
    FSH_FORCE_INLINE bool is_shutdown() const noexcept {
      return this->state_.load(std::memory_order_relaxed) == STATE_SHUTDOWN;
    }

   private:
    /** One pool thread. */
    struct Worker {
      ThreadPool * pool;
      std::atomic<int> * counted = nullptr;  // the pool's count its task is in: long, walk or wait

      FSH_FORCE_INLINE void uncount() noexcept {
        if (this->counted != nullptr) [[unlikely]] {
          this->counted->fetch_sub(1, std::memory_order_relaxed);
          this->counted = nullptr;
        }
      }

      /** Runs `task`, which may free itself. */
      FSH_FORCE_INLINE void run(Task * task) noexcept {
        if (task->walk) {
          this->counted = &this->pool->walk_count_;  // pop_task_ counted it
          this->pool->spare_thread_();
        }
        task->run();
        this->uncount();
      }
    };

    // Folders are read one at a time in the macOS kernel: on an M4 Max a burst of countFiles takes 0.4 to 0.7 of one
    // thread's time on three, and twice that time on sixteen at 20 times the CPU. Walks use the threads a parallel job
    // left, but start none beside more than this many.
    static constexpr int MAX_LONG_WALKS = 2;

    static constexpr int SPIN_BEFORE_WAIT = 32;

    static constexpr uint32_t STATE_RUNNING = 0;
    static constexpr uint32_t STATE_SHUTDOWN = 1;

    alignas(64) std::atomic<bool> q_lock_{false};
    /** May-have-work hint. Producers set true under the spinlock before
     *  releasing it; the q_lock_ release publishes both updates. Workers
     *  may read it relaxed to short-circuit the spinlock acquire when the
     *  queue is empty (false-positives are harmless; false-negatives are
     *  prevented by the producer's release-store on q_lock_). Spinlock
     *  contention on the spin-before-sleep path dominated the parallel
     *  stat hot path; this hint sidesteps it entirely on empty checks. */
    std::atomic<bool> q_has_work_{false};
    Task * q_head_[2]{};  // of the walks at 1, of the other tasks at 0
    Task * q_tail_[2]{};  // meaningless when its head is null
    uint64_t q_order_ = 0;
    // Counted tasks from which on a walk waits: raised as threads start for walks or jobs, not for the calls that pass
    // walks, else each such call would let one more walk run. Written under q_lock_.
    std::atomic<int> walk_limit_{1};

    alignas(64) Semaphore wake_;

    alignas(64) std::mutex mu_;
    // Own cache line: on Linux sizeof(std::mutex) is 40B, so these dispatch-hot
    // atomics (state_ read every idle-loop turn, thread_count_ acquire-read on
    // every submit) would otherwise share mu_'s line and get invalidated by
    // every lock/unlock futex write.
    alignas(64) std::atomic<uint32_t> state_{STATE_RUNNING};
    std::atomic<uint32_t> trim_gen_{0};
    std::atomic<int> thread_count_{0};
    std::atomic<int> long_count_{0};  // running tasks that called long_task()
    std::atomic<int> walk_count_{0};  // running walks
    std::atomic<int> wait_count_{0};  // running tasks that called long_wait()

    alignas(64) std::atomic<int> idle_count_{0};

#ifdef _WIN32
    HANDLE handles_[MAX_WORKERS]{};
    DWORD thread_ids_[MAX_WORKERS]{};
#else
    pthread_t threads_[MAX_WORKERS]{};
#endif

    /** Max threads this pool will ever spawn (min(hw_concurrency, MAX_WORKERS), cached). */
    static FSH_FORCE_INLINE int max_threads_() noexcept {
      static const int cached = [] {
        int hardware = static_cast<int>(hardware_concurrency());
        if (hardware < 2) [[unlikely]] {
          hardware = 2;
        }
        return hardware < MAX_WORKERS ? hardware : MAX_WORKERS;
      }();
      return cached;
    }

    /** Acquire the TTAS spinlock guarding the task queue. */
    FSH_FORCE_INLINE void q_acquire_() noexcept {
      for (;;) {
        if (!this->q_lock_.exchange(true, std::memory_order_acquire)) [[likely]] {
          return;
        }
        // TTAS: spin on a relaxed load (no exclusive bus transactions) until the lock looks free, pausing before
        // each re-check, the first included: the exchange just failed.
        // NOLINTNEXTLINE(cppcoreguidelines-avoid-do-while)
        do {
          cpu_pause();
        } while (this->q_lock_.load(std::memory_order_relaxed));
      }
    }

    /** Release the TTAS spinlock guarding the task queue. */
    FSH_FORCE_INLINE void q_release_() noexcept { this->q_lock_.store(false, std::memory_order_release); }

    /** Push a task to the tail of its FIFO list. */
    void push_task_(Task * task) noexcept {
      task->next_ = nullptr;
      this->q_acquire_();
      task->order_ = this->q_order_++;
      Task *& head = this->q_head_[task->walk];
      Task *& tail = this->q_tail_[task->walk];
      (head != nullptr ? tail->next_ : head) = task;
      tail = task;
      // Publish the hint under the spinlock; q_release_'s release-store
      // makes both updates visible to anyone who synchronizes-with us.
      this->q_has_work_.store(true, std::memory_order_relaxed);
      this->q_release_();
    }

    /** True if one more walk may run beside the tasks that keep their threads. Under q_lock_: a task moves between the
     *  counts under it, so it is never seen in two. */
    FSH_FORCE_INLINE bool walk_may_run_() const noexcept {
      return this->walk_count_.load(std::memory_order_relaxed) + this->long_count_.load(std::memory_order_relaxed) +
        this->wait_count_.load(std::memory_order_relaxed) <
        this->walk_limit_.load(std::memory_order_relaxed);
    }

    /** Pop the task that came first, skipping walks while none may run. Returns nullptr if there is none.
     *  Always acquires the spinlock — use this on the critical re-check path
     *  after fetch_add(idle_count_) where the lost-wakeup protocol requires
     *  full sequencing with the producer. */
    Task * pop_task_() noexcept {
      this->q_acquire_();
      Task * task = this->q_head_[0];
      Task * const walk = this->q_head_[1];
      if (walk != nullptr && (task == nullptr || walk->order_ < task->order_) && this->walk_may_run_()) {
        task = walk;
        this->walk_count_.fetch_add(1, std::memory_order_relaxed);
      }
      if (task != nullptr) {
        this->q_head_[task->walk] = task->next_;
        if (this->q_head_[0] == nullptr && this->q_head_[1] == nullptr) {
          this->q_has_work_.store(false, std::memory_order_relaxed);
        }
      }
      this->q_release_();
      return task;
    }

    /** Hint-checked pop — skips the spinlock acquire when the queue is
     *  known-empty. Safe for non-critical paths (main worker loop top, spin
     *  loop, drain). Do NOT use on the lost-wakeup re-check path. */
    FSH_FORCE_INLINE Task * try_pop_task_() noexcept {
      if (!this->q_has_work_.load(std::memory_order_relaxed)) [[likely]] {
        return nullptr;
      }
      return this->pop_task_();
    }

    /** Drain and execute all remaining tasks in the queue. */
    void drain_tasks_(Worker & worker) noexcept {
      Task * task;
      while ((task = this->pop_task_()) != nullptr) {
        worker.run(task);
      }
    }

    /** Post one semaphore wake if any thread is idle.
     *
     *  The load uses seq_cst so the worker's matching seq_cst fetch_add on
     *  idle_count_ (after pop returned null, before wait) is globally
     *  ordered against this load. Together they exclude the lost-wakeup
     *  race: a producer that observes idle_count_==0 here is guaranteed
     *  that its earlier push_task is already visible to a worker that's
     *  about to re-check the queue post-increment. */
    void notify_one_() noexcept {
      if (this->idle_count_.load(std::memory_order_seq_cst) > 0) {
        this->wake_.post();
      }
    }

    /** Wake up to `n` threads for walks just queued, when one may run: else a walk that ends takes the next. */
    void notify_walks_(int n) noexcept {
      this->q_acquire_();
      const bool run = this->walk_may_run_();
      this->q_release_();
      if (run) {
        this->notify_n_(n);
      }
    }

    /** Post up to n semaphore wakes, capped by the current idle count.
     *  Same lost-wakeup guarantee as notify_one_. */
    void notify_n_(int n) noexcept {
      const int idle = this->idle_count_.load(std::memory_order_seq_cst);
      const int to_wake = n < idle ? n : idle;
      for (int i = 0; i < to_wake; ++i) {
        this->wake_.post();
      }
    }

    static void keep_thread_(std::atomic<int> ThreadPool::* count) noexcept {
      Worker * worker = current_();
      if (worker == nullptr || worker->counted == &(worker->pool->*count)) {
        return;
      }
      worker->pool->q_acquire_();
      worker->uncount();
      worker->counted = &(worker->pool->*count);
      worker->counted->fetch_add(1, std::memory_order_relaxed);
      worker->pool->q_release_();
      worker->pool->spare_thread_();
    }

    /** Called by a task just counted: has a thread for those that wait. */
    void spare_thread_() noexcept {
      // Under the queue's lock: a task pushed before this is seen here, one pushed after sees the count.
      this->q_acquire_();
      const bool waiting = this->q_has_work_.load(std::memory_order_relaxed);
      const bool walks = this->q_head_[0] == nullptr;
      this->q_release_();
      if (waiting) {
        this->ensure_threads_(1, walks);
      }
    }

    /** Only raises it, as the counts `limit` comes from may be old by now; a thread that exits lowers it. */
    FSH_NO_INLINE void raise_walk_limit_(int limit) noexcept {
      this->q_acquire_();
      this->walk_limit_.store(
        std::max(limit, this->walk_limit_.load(std::memory_order_relaxed)), std::memory_order_relaxed
      );
      this->q_release_();
      this->notify_one_();  // a thread may be idle with a walk waiting
    }

    /** Ensure at least `needed` threads exist beside those long tasks keep, up to the cap, spawning if necessary.
     *  `walks`: only walks wait, for which no thread starts beside more than MAX_LONG_WALKS others. */
    FSH_FORCE_INLINE void ensure_threads_(int needed, bool walks = false) noexcept {
      const int waits = this->wait_count_.load(std::memory_order_relaxed);
      const int running = this->walk_count_.load(std::memory_order_relaxed);
      const int cap = std::min(max_threads_() + waits, MAX_WORKERS);
      const int threads = this->thread_count_.load(std::memory_order_acquire);
      needed += waits + this->long_count_.load(std::memory_order_relaxed);
      const int forWalks = std::min(needed + std::min(running, MAX_LONG_WALKS), cap);
      if (forWalks > this->walk_limit_.load(std::memory_order_relaxed)) [[unlikely]] {
        this->raise_walk_limit_(forWalks);
      }
      needed = walks ? forWalks : std::min(needed + running, cap);
      if (threads >= needed) [[likely]] {
        return;
      }
      this->grow_(needed);
    }

    /** Spawn threads up to `target`. Holds mu_. */
    FSH_COLD void grow_(int target) noexcept {
      if (this->state_.load(std::memory_order_acquire) == STATE_SHUTDOWN) {
        return;
      }

      const std::scoped_lock lock(this->mu_);
      // Re-check UNDER the lock: shutdown() sets STATE_SHUTDOWN before taking mu_
      // and zeroes thread_count_, so a lock-free check above can race and spawn
      // threads that shutdown's join loop already passed — leaked/unjoined
      // threads that outlive the pool (use-after-free on teardown). The mutex
      // makes shutdown's state store visible here, closing the window.
      if (this->state_.load(std::memory_order_relaxed) == STATE_SHUTDOWN) {
        return;
      }
      const int current = this->thread_count_.load(std::memory_order_relaxed);
      if (current >= target) {
        return;
      }

#ifndef _WIN32
      pthread_attr_t attr;
      pthread_attr_init(&attr);
      pthread_attr_setstacksize(&attr, THREAD_STACK_SIZE);
#endif

      int count = current;
      while (count < target) {
#ifdef _WIN32
        unsigned tid = 0;
        uintptr_t h = _beginthreadex(nullptr, static_cast<unsigned>(THREAD_STACK_SIZE), thread_entry_, this, 0, &tid);
        if (!h) [[unlikely]] {
          break;
        }
        this->handles_[count] = reinterpret_cast<HANDLE>(h);
        this->thread_ids_[count] = static_cast<DWORD>(tid);
#else
        if (pthread_create(&this->threads_[count], &attr, thread_entry_, this) != 0) [[unlikely]] {
          break;
        }
#endif
        count++;
      }
      this->thread_count_.store(count, std::memory_order_release);

#ifndef _WIN32
      pthread_attr_destroy(&attr);
#endif
    }

    /** True if no task waits, so a thread may exit and leave `threads`: no more walks than those run at once then. */
    bool leave_queue_(int threads) noexcept {
      this->q_acquire_();
      const bool idle = !this->q_has_work_.load(std::memory_order_relaxed);
      if (idle) {
        const int limit = this->walk_limit_.load(std::memory_order_relaxed);
        this->walk_limit_.store(std::max(1, std::min(limit, threads)), std::memory_order_relaxed);
      }
      this->q_release_();
      return idle;
    }

    /**
     * Try to unregister and detach this thread from the pool.
     * Returns true if the thread was detached and MUST exit immediately.
     * Returns false if work is pending or shutdown — caller should loop back.
     *
     * Race to close: a concurrent enqueue() can push a task after our first
     * queue check but before this thread fully unregisters. To prevent stranding
     * that work, we temporarily remove this thread from the pool metadata,
     * re-check the queue under mu_, and restore the current thread if new work
     * arrived. That keeps the current worker alive instead of relying on a
     * replacement thread to spawn successfully under resource pressure.
     */
    bool thread_self_exit_() noexcept {
      const std::scoped_lock lock(this->mu_);
      if (this->state_.load(std::memory_order_relaxed) == STATE_SHUTDOWN) {
        return false;
      }

      // Check for stranded tasks before unregistering. Must be done inside mu_ —
      // after detaching, this thread must not touch pool state (shutdown could
      // destroy the pool once thread_count_ reaches 0).
      this->q_acquire_();
      const bool has_work = this->q_has_work_.load(std::memory_order_relaxed);
      this->q_release_();
      if (has_work) {
        return false;
      }

      const int count = this->thread_count_.load(std::memory_order_relaxed);
#ifdef _WIN32
      const DWORD my_id = GetCurrentThreadId();
      for (int i = 0; i < count; ++i) {
        if (this->thread_ids_[i] == my_id) {
          HANDLE h = this->handles_[i];
          const int last = count - 1;
          if (i != last) {
            this->handles_[i] = this->handles_[last];
            this->thread_ids_[i] = this->thread_ids_[last];
          }
          this->thread_count_.store(last, std::memory_order_release);

          if (!this->leave_queue_(last)) {
            this->handles_[last] = h;
            this->thread_ids_[last] = my_id;
            this->thread_count_.store(count, std::memory_order_release);
            return false;
          }

          CloseHandle(h);
          return true;
        }
      }
#else
      const pthread_t my_tid = pthread_self();
      for (int i = 0; i < count; ++i) {
        if (pthread_equal(this->threads_[i], my_tid) != 0) {
          const int last = count - 1;
          if (i != last) {
            this->threads_[i] = this->threads_[last];
          }
          this->thread_count_.store(last, std::memory_order_release);

          if (!this->leave_queue_(last)) {
            this->threads_[last] = my_tid;
            this->thread_count_.store(count, std::memory_order_release);
            return false;
          }

          pthread_detach(my_tid);
          return true;
        }
      }
#endif
      return false;
    }

    static FSH_FORCE_INLINE Worker *& current_() noexcept {
      thread_local Worker * worker = nullptr;
      return worker;
    }

    /**
     * Main worker loop — each pool thread runs this until shutdown or idle-timeout.
     *
     * Flow: pop task → run → repeat. If no task, spin briefly, then block on
     * semaphore with idle timeout. On timeout, self-terminate if no work pending.
     * On shutdown, drain remaining tasks before exiting to avoid stranded promises.
     */
    static FSH_NO_INLINE void worker_loop_(ThreadPool * pool) noexcept {
      Worker worker{.pool = pool};
      current_() = &worker;
      uint32_t seen_trim_gen = pool->trim_gen_.load(std::memory_order_relaxed);

      for (;;) {
        Task * task = pool->try_pop_task_();
        if (task != nullptr) [[likely]] {
          worker.run(task);
          continue;
        }

        if (pool->state_.load(std::memory_order_acquire) == STATE_SHUTDOWN) [[unlikely]] {
          pool->drain_tasks_(worker);
          return;
        }

        for (int spin = 0; spin < SPIN_BEFORE_WAIT; ++spin) {
          cpu_pause();
          task = pool->try_pop_task_();
          if (task != nullptr) {
            break;
          }
        }
        if (task != nullptr) {
          worker.run(task);
          continue;
        }

        // Publish "I'm about to sleep" BEFORE re-checking the queue. The
        // seq_cst increment pairs with the seq_cst load in notify_one_ to
        // exclude the lost-wakeup race: if a producer pushed a task and
        // then read idle_count_==0, our fetch_add hasn't run yet — but
        // then our pop below will run AFTER the producer's push_task is
        // visible, so we pick the task up rather than sleeping on it.
        pool->idle_count_.fetch_add(1, std::memory_order_seq_cst);
        Task * lateTask = pool->pop_task_();
        if (lateTask != nullptr) [[unlikely]] {
          pool->idle_count_.fetch_sub(1, std::memory_order_relaxed);
          worker.run(lateTask);
          continue;
        }
        const bool woken = pool->wake_.wait_for_ms(idle_timeout_ms());
        pool->idle_count_.fetch_sub(1, std::memory_order_release);

        if (!woken) [[unlikely]] {
          // Timed out — try to self-terminate.
          // thread_self_exit_ returns true if detached (must exit),
          // false if work arrived or shutdown (loop back to process).
          if (pool->thread_self_exit_()) {
            return;
          }
          continue;
        }

        if (pool->state_.load(std::memory_order_acquire) == STATE_SHUTDOWN) [[unlikely]] {
          // Drain any remaining tasks before exiting — tasks may have been
          // pushed by expand() just before shutdown, and their forkDone()
          // callbacks must fire to avoid stranded promises.
          pool->drain_tasks_(worker);
          return;
        }

        const uint32_t cur_gen = pool->trim_gen_.load(std::memory_order_acquire);
        if (cur_gen != seen_trim_gen) [[unlikely]] {
          seen_trim_gen = cur_gen;
          if (pool->thread_self_exit_()) {
            return;
          }
          // Work pending — loop back to process it.
        }
      }
    }

#ifdef _WIN32
    static unsigned __stdcall thread_entry_(void * raw) {
      worker_loop_(static_cast<ThreadPool *>(raw));
      return 0;
    }
#else
    static void * thread_entry_(void * raw) {
      worker_loop_(static_cast<ThreadPool *>(raw));
      return nullptr;
    }
#endif
  };

}  // namespace fast_fs_hash

#endif
