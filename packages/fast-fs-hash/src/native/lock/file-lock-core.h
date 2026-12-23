/**
 * file-lock-core.h — locks named by a key, each a byte range of one kept file, freed by the kernel when their holder
 * dies.
 *
 * One table per process, shared by its worker threads: it queues this process's own callers, and only the first of a
 * key asks the kernel. Nothing here runs on the thread pool.
 */

#ifndef _FAST_FS_HASH_FILE_LOCK_CORE_H
#define _FAST_FS_HASH_FILE_LOCK_CORE_H

#include "core/AddonWorker.h"
#include "core/includes.h"

#include <uv.h>

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#ifdef F_OFD_SETLK  // fcntl.h's, through includes.h
#  include <dlfcn.h>
#  include <pthread.h>
#  include <signal.h>
#  ifdef __APPLE__
#    include <sys/event.h>
#    include <time.h>
#  endif
#endif

namespace fast_fs_hash {

  /** One wait for a lock, in the queue of its key. */
  class FileLockWaiter : NonCopyable {
   public:
    AddonData * const owner;
    const bool shared;

    FileLockWaiter(AddonData * pOwner, bool pShared) noexcept : owner(pOwner), shared(pShared) {}
    virtual ~FileLockWaiter() = default;

    /** Ends the wait with what FileLocks::take answers. Out of its queue by then, and maybe gone after this call. */
    virtual void settle(int64_t result) = 0;
    /** Whether it is the wait `id` of its thread. */
    virtual bool is(double) const noexcept { return false; }
  };

  /** A wait whose promise resolves on its own thread. Never queued on the pool. */
  class FileLockPromise final : public AddonWorker, public FileLockWaiter {
   public:
    FileLockPromise(Napi::Env pEnv, Napi::Promise::Deferred pDeferred, double id, bool pShared) noexcept :
      AddonWorker(pEnv, pDeferred), FileLockWaiter(AddonData::get(pEnv), pShared), id_(id) {}

    void settle(int64_t result) override {
      this->result_ = result;
      this->signal();
    }

    bool is(double id) const noexcept override { return this->id_ == id; }

   protected:
    void Execute() override {}
    void OnOK() override {
      this->deferred.Resolve(Napi::Number::New(Napi::Env(this->env), static_cast<double>(this->result_)));
    }

   private:
    const double id_;
    int64_t result_ = 0;
  };

  /** A wait that blocks its thread, on the table's mutex. */
  class FileLockBlock final : public FileLockWaiter {
   public:
    std::condition_variable ended;
    int64_t result = 0;
    bool settled = false;

    using FileLockWaiter::FileLockWaiter;

    void settle(int64_t pResult) override {
      this->result = pResult;
      this->settled = true;
      this->ended.notify_one();
    }
  };

  class FileLocks : NonCopyable {
   public:
    static constexpr int64_t PENDING = INT64_MIN;
    struct File;

    /** The number of the lock file at `path` (absolute, UTF-8): nothing is opened before its first take. */
    static uint32_t file(std::string && path) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      const auto [it, added] = self.byPath_.try_emplace(std::move(path), static_cast<uint32_t>(self.files_.size()));
      if (added) {
        self.files_.push_back(new File(it->first));  // kept for ever, as its descriptor is
      }
      return it->second;
    }

    /** The place of `key` in its file. A part of the format: every version must agree on it. */
    static uint64_t slot(napi_env env, napi_value key) {
      return fast_hash_string(env, key, 0).low64 & ((uint64_t{1} << SLOT_BITS) - 1);
    }

    /** Takes the lock if it is free: its token (over 0), 0 when another has it, else a libuv error (under 0). */
    static int64_t take(uint32_t file, uint64_t slot, bool shared, AddonData * env) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      File & f = *self.files_[file];
      const auto it = f.entries.find(slot);
      if (it != f.entries.end()) {
        Entry & e = it->second;
        if (e.holders == 0 || !e.shared || !shared || !e.queue.empty()) {
          return 0;
        }
        return named_(f) ? self.hold_(f, slot, e, env) : UV_ENOENT;
      }
      const int error = self.acquire_(f, slot, shared);
      if (error != 0) {
        return error == BUSY ? 0 : error;
      }
      Entry & e = f.entries[slot];
      e.shared = shared;
      return self.hold_(f, slot, e, env);
    }

    /** Settles `waiter` as take answers, once the lock is its own or cannot be had. On the waiter's own thread. */
    static void wait(uint32_t file, uint64_t slot, FileLockWaiter * waiter) {
      waiter->owner->ref_pending();
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      File & f = *self.files_[file];
      f.entries[slot].queue.push_back(waiter);
      self.pump_(f, slot);
    }

    /** Settles the wait `id` of `env` with 0, unless it is settled already. */
    static void cancel(uint32_t file, uint64_t slot, const AddonData * env, double id) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      File & f = *self.files_[file];
      const auto it = f.entries.find(slot);
      if (it == f.entries.end()) {
        return;
      }
      auto & queue = it->second.queue;
      for (auto at = queue.begin(); at != queue.end(); ++at) {
        FileLockWaiter * waiter = *at;
        if (waiter->owner == env && waiter->is(id)) {
          queue.erase(at);
          waiter->settle(0);
          self.pump_(f, slot);
          return;
        }
      }
    }

    /** Blocks the thread of `env` for the lock, `ms` at most: as take, or PENDING while the wait goes on, which a next
     *  call resumes and `last` ends. A lock the thread has itself answers 0 at once: nobody could free it meanwhile. */
    static int64_t block(uint32_t file, uint64_t slot, bool shared, AddonData * env, double ms, bool last) {
      auto & self = instance_();
      std::unique_lock guard(self.mutex_);
      File & f = *self.files_[file];
      const auto it = self.blocks_.find(env);
      FileLockBlock * wait = it != self.blocks_.end() ? it->second : nullptr;
      if (wait == nullptr) {
        if (self.isOwn_(f, slot, env)) {
          return 0;
        }
        wait = new FileLockBlock(env, shared);
        self.blocks_.emplace(env, wait);
        // Before the thread's own promises: one granted while it blocks would never be freed
        auto & queue = f.entries[slot].queue;
        const auto own = std::find_if(queue.begin(), queue.end(), [env](const auto * w) {
          return w->owner == env;
        });
        queue.insert(own, wait);
        self.pump_(f, slot);
      }
      wait->ended.wait_for(guard, std::chrono::duration<double, std::milli>(ms), [wait] {
        return wait->settled;
      });
      if (!wait->settled) {
        if (!last) {
          return PENDING;
        }
        auto & queue = f.entries.find(slot)->second.queue;
        queue.erase(std::find(queue.begin(), queue.end(), wait));
        self.pump_(f, slot);
      }
      const int64_t result = wait->result;
      self.blocks_.erase(env);
      delete wait;
      return result;
    }

    /** Frees the hold `token` names; nothing when it is freed already. */
    static void release(uint64_t token) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      self.release_(token);
    }

    /** The process that has the lock, for a message only: 0 when none has it or the system cannot tell; its negative
     *  when the thread of `env` has it. */
    static int64_t holder(uint32_t file, uint64_t slot, const AddonData * env) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      const File & f = *self.files_[file];
      const auto it = f.entries.find(slot);
      if (it == f.entries.end() || it->second.holders == 0) {
        return holder_(f, slot);
      }
      return self.isOwn_(f, slot, env) ? -uv_os_getpid() : uv_os_getpid();
    }

    /** Ends what `env` waits for and holds. On its thread, as it ends and before its results are freed. */
    static void dropEnv(const AddonData * env) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      const auto blocked = self.blocks_.find(env);
      if (blocked != self.blocks_.end()) {
        if (blocked->second->settled) {
          delete blocked->second;  // else its queue has it
        }
        self.blocks_.erase(blocked);
      }
      std::vector<std::pair<File *, uint64_t>> touched;
      for (File * f : self.files_) {
        for (auto & [slot, e] : f->entries) {
          const size_t before = e.queue.size();
          for (auto at = e.queue.begin(); at != e.queue.end();) {
            if ((*at)->owner == env) {
              delete *at;
              at = e.queue.erase(at);
            } else {
              ++at;
            }
          }
          if (e.queue.size() != before) {
            touched.emplace_back(f, slot);
          }
        }
      }
      std::vector<uint64_t> tokens;
      for (const auto & [token, hold] : self.holds_) {
        if (hold.env == env) {
          tokens.push_back(token);
        }
      }
      for (const uint64_t token : tokens) {
        self.release_(token);
      }
      for (const auto & [f, slot] : touched) {
        self.pump_(*f, slot);
      }
    }

   private:
    static constexpr int SLOT_BITS = 41;
    static constexpr int SLOT_SHIFT = 22;  // Linux's largest pid is under 2^22, so 1 + pid bytes stay in their slot
    static constexpr int BUSY = 1;  // beside libuv's errors, all under 0
    static constexpr uint32_t MAX_TURNS = 64;
    static constexpr unsigned STAND_BACK_US = 100;

    /** The one question to the kernel pending for a key, for its first waiter: where it blocks, no other call touches
     *  that range meanwhile, as a late answer would change a range taken since on the same descriptor. */
    struct Ask;

    /** A key held or waited for, by this process. While `ask` is set nobody here holds it and the queue is not empty.
     */
    struct Entry {
      uint32_t holders = 0;
      bool shared = false;  // the kernel's range, while held
      uint32_t turns = 0;  // hand-overs in a row the kernel was not told of
      std::deque<FileLockWaiter *> queue;
      Ask * ask = nullptr;
    };

   public:
    struct File : NonCopyable {
      const std::string path;
      int fd = -1;
      size_t holds = 0;
      size_t asks = 0;
      bool watched = false;
      std::unordered_map<uint64_t, Entry> entries;

      explicit File(const std::string & pPath) : path(pPath) {}
    };

   private:
    struct Hold {
      File * file;
      uint64_t slot;
      const AddonData * env;
    };

    std::mutex mutex_;
    std::unordered_map<std::string, uint32_t> byPath_;
    std::vector<File *> files_;
    std::unordered_map<uint64_t, Hold> holds_;
    std::unordered_map<const AddonData *, FileLockBlock *> blocks_;  // a thread blocks for one lock at a time
    uint64_t lastToken_ = 0;

    /** Leaked, and its code kept mapped: its threads outlive the worker that loaded the addon. */
    static FileLocks & instance_() {
      static FileLocks * const self = make_();
      return *self;
    }

    static FileLocks * make_() {
#ifdef F_OFD_SETLK
      Dl_info info;
      if (dladdr(reinterpret_cast<const void *>(&FileLocks::make_), &info) != 0) [[likely]] {
        dlopen(info.dli_fname, RTLD_NOW | RTLD_NOLOAD | RTLD_NODELETE);
      }
#endif
      return new FileLocks();
    }

    bool isOwn_(const File & f, uint64_t slot, const AddonData * env) const {
      return std::any_of(this->holds_.begin(), this->holds_.end(), [&](const auto & held) {
        return held.second.slot == slot && held.second.env == env && held.second.file == &f;
      });
    }

    int64_t hold_(File & f, uint64_t slot, Entry & e, const AddonData * env) {
      ++e.holders;
      ++f.holds;
      this->holds_.emplace(++this->lastToken_, Hold{.file = &f, .slot = slot, .env = env});
      return static_cast<int64_t>(this->lastToken_);
    }

    /** Gives the lock to the first waiter, the range being this process's. */
    void grant_(File & f, uint64_t slot, Entry & e) {
      FileLockWaiter * front = e.queue.front();
      e.queue.pop_front();
      e.shared = front->shared;
      front->settle(this->hold_(f, slot, e, front->owner));
    }

    /** Brings a key to rest after any change: its first waiters granted, or the kernel asked for the first, or, with
     *  nobody left, its entry gone. */
    void pump_(File & f, uint64_t slot) {
      const auto it = f.entries.find(slot);
      if (it == f.entries.end()) {
        return;
      }
      Entry & e = it->second;
      while (!e.queue.empty()) {
        const bool shared = e.queue.front()->shared;
        if (e.holders != 0) {
          if (!e.shared || !shared || !named_(f)) {
            return;  // the last release goes on
          }
          this->grant_(f, slot, e);
          continue;
        }
        if (e.ask != nullptr) {
          if (askShared_(e) == shared) {
            return;
          }
          this->cancelAsk_(f, slot, e);
        }
        int error = this->acquire_(f, slot, shared, true);
        if (error == 0) {
          this->grant_(f, slot, e);
          continue;
        }
        if (error == BUSY) {
          error = this->ask_(f, slot, e, false);
          if (error == 0) {
            return;
          }
        }
        FileLockWaiter * front = e.queue.front();
        e.queue.pop_front();
        front->settle(error);
      }
      if (e.holders == 0) {
        this->cancelAsk_(f, slot, e);
        f.entries.erase(it);
      }
    }

    void release_(uint64_t token) {
      const auto held = this->holds_.find(token);
      if (held == this->holds_.end()) {
        return;
      }
      File & f = *held->second.file;
      const uint64_t slot = held->second.slot;
      this->holds_.erase(held);
      const auto it = f.entries.find(slot);
      Entry & e = it->second;
      --f.holds;
      if (--e.holders != 0) {
        return;
      }
      const bool waited = !e.queue.empty();
      if (waited && !e.shared && !e.queue.front()->shared && e.turns < MAX_TURNS && named_(f)) {
        ++e.turns;
        this->grant_(f, slot, e);
        return;
      }
      unlock_(f, slot);
      e.turns = 0;
      if (!waited) {
        f.entries.erase(it);
      } else if (this->ask_(f, slot, e, true) != 0) {
        this->pump_(f, slot);  // which tells the waiters why, when it cannot ask either
      }
    }

    /** One look: 0 with the range taken, BUSY, or a libuv error. A file deleted since it was opened is opened anew, or
     *  is ENOENT while this process has locks in the old one. `waits`: a wait follows when it is busy. */
    int acquire_(File & f, uint64_t slot, bool shared, bool waits = false) {
      for (int tries = 0;; ++tries) {
        if (f.fd < 0) [[unlikely]] {
          const int error = open_(f);
          if (error != 0) {
            return error;
          }
        }
        if (waits) {
          const int error = this->watch_(f);  // before the look: a release after it is heard
          if (error != 0) [[unlikely]] {
            return error;
          }
        }
        const int error = try_(f, slot, shared);
        if (error < 0 || named_(f)) [[likely]] {
          return error;
        }
        if (error == 0) {
          unlock_(f, slot);
        }
        if (f.holds != 0 || f.asks != 0 || tries == 2) {
          return UV_ENOENT;
        }
        close_(f);
      }
    }

    /** The kernel's answer to an ask that blocks: `error` 0 with the range taken. Its Ask is the caller's to free. */
    void answered_(File & f, uint64_t slot, int error) {
      Entry & e = f.entries.find(slot)->second;  // there while asked for
      e.ask = nullptr;
      --f.asks;
      if (error != 0) [[unlikely]] {
        FileLockWaiter * front = e.queue.front();
        e.queue.pop_front();
        front->settle(error);
      } else if (named_(f)) [[likely]] {
        this->grant_(f, slot, e);
      } else {
        unlock_(f, slot);
      }
      this->pump_(f, slot);
    }

#ifdef F_OFD_SETLK

    // - Ranges of the open file (OFD locks), which other threads exclude and no stray close frees.

    static_assert(sizeof(off_t) == 8);

    static struct flock range_(uint64_t slot, short type) noexcept {
      struct flock range{};
      range.l_type = type;
      range.l_whence = SEEK_SET;
      range.l_start = static_cast<off_t>(slot << SLOT_SHIFT);
      range.l_len = 1 + static_cast<off_t>(getpid());  // read back by holder_: the kernel tells no pid of these locks
      return range;
    }

    static int open_(File & f) noexcept {
      do {
        f.fd = ::open(f.path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0666);
      } while (f.fd < 0 && errno == EINTR);
      return f.fd < 0 ? uv_translate_sys_error(errno) : 0;
    }

    static int try_(const File & f, uint64_t slot, bool shared) noexcept {
      struct flock range = range_(slot, shared ? F_RDLCK : F_WRLCK);
      while (::fcntl(f.fd, F_OFD_SETLK, &range) != 0) {
        if (errno != EINTR) {
          return errno == EAGAIN || errno == EACCES ? BUSY : uv_translate_sys_error(errno);
        }
      }
      return 0;
    }

    static void unlock_(const File & f, uint64_t slot) noexcept {
      struct flock range = range_(slot, F_UNLCK);
      while (::fcntl(f.fd, F_OFD_SETLK, &range) != 0 && errno == EINTR) {
      }
    }

    static int64_t holder_(const File & f, uint64_t slot) noexcept {
      struct flock range = range_(slot, F_WRLCK);
      const off_t start = range.l_start;
      const bool told = f.fd >= 0 && ::fcntl(f.fd, F_OFD_GETLK, &range) == 0 && range.l_type != F_UNLCK;
      return told && range.l_start == start && range.l_len > 1 ? range.l_len - 1 : 0;
    }

    static bool named_(const File & f) noexcept {
      struct stat info;
      return ::fstat(f.fd, &info) != 0 || info.st_nlink != 0;
    }

    static void close_(File & f) noexcept {
      ::close(f.fd);
      f.fd = -1;
      f.watched = false;
    }

    /** A thread of ours, never joined: every signal is blocked in it but `wake` (0: none). False when none can start.
     */
    static bool startThread_(pthread_t & thread, void * (*body)(void *), void * context, int wake) noexcept {
      sigset_t blocked;
      sigset_t before;
      sigfillset(&blocked);
      if (wake != 0) {
        sigdelset(&blocked, wake);
      }
      pthread_attr_t attr;
      pthread_attr_init(&attr);
      pthread_attr_setstacksize(&attr, 256 * 1024);
      pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
      pthread_sigmask(SIG_SETMASK, &blocked, &before);  // a thread starts with its maker's
      const int error = pthread_create(&thread, &attr, body, context);
      pthread_sigmask(SIG_SETMASK, &before, nullptr);
      pthread_attr_destroy(&attr);
      return error == 0;
    }

#  ifdef __APPLE__

    // - macOS: the kernel tells of every unlock in a file, the end of its holder included: one thread hears them all.

    struct Ask {
      bool shared;
      bool standBack;  // another process, or another path to the file, goes first
    };

    int queue_ = -1;  // the kqueue, made at the first wait
    bool listening_ = false;
    bool stoodBack_ = false;  // the thread's own: its last look left out a key that stands back
    bool looking_ = false;  // the thread is at it, and goes on to wait by itself

    /** Hears the unlocks of the file from now on. */
    int watch_(File & f) noexcept {
      if (f.watched) {
        return 0;
      }
      struct kevent change;
      if (this->queue_ < 0) {
        const int queue = ::kqueue();
        if (queue < 0) [[unlikely]] {
          return uv_translate_sys_error(errno);
        }
        ::fcntl(queue, F_SETFD, FD_CLOEXEC);
        EV_SET(&change, 0, EVFILT_USER, EV_ADD | EV_CLEAR, 0, 0, nullptr);
        ::kevent(queue, &change, 1, nullptr, 0, nullptr);
        this->queue_ = queue;
      }
      EV_SET(&change, f.fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_FUNLOCK | NOTE_DELETE, 0, nullptr);
      if (::kevent(this->queue_, &change, 1, nullptr, 0, nullptr) != 0) [[unlikely]] {
        return uv_translate_sys_error(errno);
      }
      f.watched = true;
      return 0;
    }

    static bool askShared_(const Entry & e) noexcept { return e.ask->shared; }

    int ask_(File & f, uint64_t, Entry & e, bool standBack) {
      if (this->queue_ < 0) {
        const int error = this->watch_(f);
        if (error != 0) [[unlikely]] {
          return error;
        }
      }
      if (!this->listening_) {
        pthread_t thread;
        if (!startThread_(thread, listen_, this, 0)) [[unlikely]] {
          return UV_EAGAIN;
        }
        this->listening_ = true;
      }
      e.ask = new Ask{.shared = e.queue.front()->shared, .standBack = standBack};
      ++f.asks;
      if (!this->looking_) {  // a poke of its own would have it look for ever
        struct kevent poke;
        EV_SET(&poke, 0, EVFILT_USER, 0, NOTE_TRIGGER, 0, nullptr);
        ::kevent(this->queue_, &poke, 1, nullptr, 0, nullptr);
      }
      return 0;
    }

    void cancelAsk_(File & f, uint64_t, Entry & e) noexcept {
      if (e.ask != nullptr) {
        delete e.ask;
        e.ask = nullptr;
        --f.asks;
      }
    }

    static void * listen_(void * context) {
      auto & self = *static_cast<FileLocks *>(context);
      for (;;) {
        bool waiting = self.lookAgain_(false);
        if (self.stoodBack_) {
          ::usleep(STAND_BACK_US);  // the other processes' turn
          waiting = self.lookAgain_(true);
        }
        // A look a second where a system tells of no unlock: macOS before 13, by its source
        const timespec second{.tv_sec = 1, .tv_nsec = 0};
        struct kevent events[8];
        ::kevent(self.queue_, nullptr, 0, events, 8, waiting ? &second : nullptr);
      }
    }

    /** Looks again for every key asked for, those that stand back only when `all`; whether any still is asked for. */
    bool lookAgain_(bool all) {
      const std::scoped_lock guard(this->mutex_);
      this->looking_ = true;
      this->stoodBack_ = false;
      bool waiting = false;
      for (File * f : this->files_) {
        this->lookAgainIn_(*f, all);
        waiting = waiting || f->asks != 0;
      }
      this->looking_ = false;
      return waiting;
    }

    void lookAgainIn_(File & f, bool all) {
      if (f.asks != 0) {
        std::vector<uint64_t> asked;
        for (auto & [slot, e] : f.entries) {
          if (e.ask == nullptr) {
            continue;
          }
          if (e.ask->standBack && !all) {
            this->stoodBack_ = true;
            continue;
          }
          this->cancelAsk_(f, slot, e);
          asked.push_back(slot);
        }
        for (const uint64_t slot : asked) {
          this->pump_(f, slot);
        }
      }
      if (f.asks == 0 && f.watched) {
        struct kevent change;
        EV_SET(&change, f.fd, EVFILT_VNODE, EV_DELETE, 0, 0, nullptr);
        ::kevent(this->queue_, &change, 1, nullptr, 0, nullptr);
        f.watched = false;  // this process's own unlocks wake nobody while it waits for nothing
      }
    }

#  else

    // - Linux tells of no unlock: a thread blocks in the kernel for each key asked for, and a signal ends its call.

    struct Ask {
      FileLocks * self;
      File * file;
      uint64_t slot;
      bool shared;
      bool standBack;
      pthread_t thread{};
      int error = EINTR;
      std::atomic<bool> cancelled{false};
      std::atomic<bool> answered{false};
    };

    int watch_(File &) noexcept { return 0; }

    static bool askShared_(const Entry & e) noexcept { return e.ask->shared; }

    /** A signal nobody handles, given a handler that does nothing and restarts no call; 0 when there is none. */
    static int wakeSignal_() noexcept {
      static const int found = [] {
#    ifdef SIGRTMAX
        const int last = SIGRTMAX;
        const int first = SIGRTMIN;
#    else
        const int last = SIGURG;
        const int first = SIGURG;
#    endif
        for (int number = last; number >= first; --number) {
          struct sigaction action;
          if (::sigaction(number, nullptr, &action) == 0 && action.sa_handler == SIG_DFL) {
            action = {};
            action.sa_handler = [](int) {
            };
            sigemptyset(&action.sa_mask);
            if (::sigaction(number, &action, nullptr) == 0) {
              return number;
            }
          }
        }
        return 0;
      }();
      return found;
    }

    int ask_(File & f, uint64_t slot, Entry & e, bool standBack) {
      const int wake = wakeSignal_();
      if (wake == 0) [[unlikely]] {
        return UV_EAGAIN;
      }
      auto * ask = new Ask{
        .self = this,
        .file = &f,
        .slot = slot,
        .shared = e.queue.front()->shared,
        .standBack = standBack,
      };
      if (!startThread_(ask->thread, block_, ask, wake)) [[unlikely]] {
        delete ask;
        return UV_EAGAIN;
      }
      e.ask = ask;
      ++f.asks;
      return 0;
    }

    static void * block_(void * context) {
      auto * ask = static_cast<Ask *>(context);
      if (ask->standBack) {
        ::usleep(STAND_BACK_US);  // the other processes' turn
      }
      struct flock range = range_(ask->slot, ask->shared ? F_RDLCK : F_WRLCK);
      while (ask->error == EINTR && !ask->cancelled.load(std::memory_order_acquire)) {
        ask->error = ::fcntl(ask->file->fd, F_OFD_SETLKW, &range) == 0 ? 0 : errno;
      }
      ask->answered.store(true, std::memory_order_release);
      const std::scoped_lock guard(ask->self->mutex_);
      if (!ask->cancelled.load(std::memory_order_relaxed)) {
        ask->self->answered_(*ask->file, ask->slot, ask->error == 0 ? 0 : uv_translate_sys_error(ask->error));
      }
      delete ask;
      return nullptr;
    }

    /** The thread cannot end before this does, as it needs the mutex held here. */
    void cancelAsk_(File & f, uint64_t slot, Entry & e) noexcept {
      Ask * ask = e.ask;
      if (ask == nullptr) {
        return;
      }
      ask->cancelled.store(true, std::memory_order_release);
      while (!ask->answered.load(std::memory_order_acquire)) {
        ::pthread_kill(ask->thread, wakeSignal_());  // again: one sent just before the call blocks ends nothing
        ::usleep(20);
      }
      if (ask->error == 0) {
        unlock_(f, slot);
      }
      e.ask = nullptr;
      --f.asks;
    }

#  endif
#else

    // - Windows, whose own ranges no run has proven yet, and FreeBSD, which has none: every lock is unavailable.

    struct Ask {};

    static int open_(File &) noexcept { return UV_ENOTSUP; }  // so nothing below is reached
    static void close_(File &) noexcept {}
    static bool named_(const File &) noexcept { return true; }
    static int try_(const File &, uint64_t, bool) noexcept { return UV_ENOTSUP; }
    static void unlock_(const File &, uint64_t) noexcept {}
    static int64_t holder_(const File &, uint64_t) noexcept { return 0; }
    static int watch_(File &) noexcept { return UV_ENOTSUP; }
    static bool askShared_(const Entry &) noexcept { return false; }
    static int ask_(File &, uint64_t, Entry &, bool) noexcept { return UV_ENOTSUP; }
    static void cancelAsk_(File &, uint64_t, Entry &) noexcept {}

#endif
  };

}  // namespace fast_fs_hash

#endif
