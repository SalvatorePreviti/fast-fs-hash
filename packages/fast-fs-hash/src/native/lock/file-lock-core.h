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
#  include <limits.h>
#  include <pthread.h>
#  include <signal.h>
#  include <stdlib.h>
#  include <sys/stat.h>
#  ifdef __APPLE__
#    include <sys/event.h>
#    include <sys/param.h>
#    include <time.h>
#  endif
#endif

namespace fast_fs_hash {

  /** One wait for a lock, in the queue of its key. */
  class FileLockWaiter : NonCopyable {
   public:
    AddonData * const owner;
    const uint32_t path;
    const uint64_t id;  // one in the process
    const bool shared;
    const int64_t mark;  // the slot that tells every process of this wait; under 0: it is not told

    FileLockWaiter(AddonData * pOwner, uint32_t pPath, uint64_t pId, bool pShared, int64_t pMark) noexcept :
      owner(pOwner), path(pPath), id(pId), shared(pShared), mark(pMark) {}
    virtual ~FileLockWaiter() = default;

    /** Ends the wait with what FileLocks::take answers. Out of its queue by then, and maybe gone after this call. */
    virtual void settle(int64_t result) = 0;

    /** Whether it blocks its thread, which frees no lock meanwhile. */
    virtual bool blocks() const noexcept { return false; }
  };

  /** A wait whose promise resolves on its own thread. Never queued on the pool. */
  class FileLockPromise final : public AddonWorker, public FileLockWaiter {
   public:
    FileLockPromise(
      Napi::Env pEnv, Napi::Promise::Deferred pDeferred, uint32_t pPath, uint64_t pId, bool pShared, int64_t pMark
    ) noexcept :
      AddonWorker(pEnv, pDeferred), FileLockWaiter(AddonData::get(pEnv), pPath, pId, pShared, pMark) {}

    void settle(int64_t result) override {
      this->result_ = result;
      this->signal();
    }

   protected:
    void Execute() override {}
    void OnOK() override {
      this->deferred.Resolve(Napi::Number::New(Napi::Env(this->env), static_cast<double>(this->result_)));
    }

   private:
    int64_t result_ = 0;
  };

  /** A wait that blocks its thread, on the table's mutex; on the stack of that thread. */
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

    bool blocks() const noexcept override { return true; }
  };

  class FileLocks : NonCopyable {
   public:
    struct File;

    /** The number of `path` (absolute, UTF-8) in the calls below: nothing is opened before its first take. */
    static uint32_t path(std::string && path) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      const auto [it, added] = self.byPath_.try_emplace(std::move(path), static_cast<uint32_t>(self.paths_.size()));
      if (added) {
        self.paths_.push_back(new Path(it->first));  // kept for ever, as its file is
      }
      return it->second;
    }

    /** An id for a wait to come. */
    static uint64_t waitId() {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      return ++self.lastWait_;
    }

    /** The place of `key` in its file. A part of the format: every version must agree on it. */
    static uint64_t slot(napi_env env, napi_value key) {
      return fast_hash_string(env, key, 0).low64 & ((uint64_t{1} << SLOT_BITS) - 1);
    }

    /** Takes the lock if it is free: its token (over 0), 0 when another has it, else a libuv error (under 0). */
    static int64_t take(uint32_t path, uint64_t slot, bool shared, AddonData * env) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      const Path & p = *self.paths_[path];
      for (int tries = 0; tries < MAX_TRIES; ++tries) {
        if (p.file == nullptr || tries != 0) [[unlikely]] {
          const int error = self.open_(path);
          if (error != 0) {
            return error;
          }
        }
        File & f = *p.file;
        const auto it = f.entries.find(slot);
        const bool joins = it != f.entries.end();
        int error = 0;
        if (joins) {
          const Entry & e = it->second;
          if (e.holders == 0 || !e.shared || !shared || !e.queue.empty()) {
            return 0;
          }
        } else {
          error = try_(f, slot, shared);
          if (error < 0) [[unlikely]] {
            return error;
          }
        }
        if (self.named_(path, f)) [[likely]] {
          return error == BUSY ? 0 : self.hold_(f, slot, joins ? it->second : f.entries[slot], shared, env);
        }
        if (!joins && error == 0) {
          unlock_(f, slot);
        }
      }
      return UV_ENOENT;
    }

    /** Settles `waiter` as take answers, once the lock is its own or cannot be had. On the waiter's own thread, after
     *  a take by its path that answered 0. */
    static void wait(uint64_t slot, FileLockWaiter * waiter) {
      waiter->owner->ref_pending();
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      File & f = *self.paths_[waiter->path]->file;
      self.enqueue_(f, slot, waiter);
      self.pump_(f, slot);
    }

    /** Settles the wait `id` with 0, unless it is settled already. */
    static void cancel(uint64_t slot, uint64_t id) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      FileLockWaiter * waiter = self.unqueue_(slot, id);
      if (waiter != nullptr) {
        waiter->settle(0);
      }
    }

    /** As wait, blocking the thread of `env` `ms` at most (under 0: no limit); -EDEADLK at once for a lock it has
     * itself, which nobody could free. `goesOn`, asked each BLOCK_SLICE without the mutex: false when JavaScript was
     * cut (a worker ended, a vm's timeout), and then nothing is waited for nor held. */
    template <typename GoesOn>
    static int64_t block(
      uint32_t path, uint64_t slot, bool shared, AddonData * env, double ms, int64_t mark, GoesOn && goesOn
    ) {
      using Clock = std::chrono::steady_clock;
      auto & self = instance_();
      std::unique_lock guard(self.mutex_);
      File & f = *self.paths_[path]->file;
      FileLockBlock wait(env, path, ++self.lastWait_, shared, mark);
      self.enqueue_(f, slot, &wait);
      self.pump_(f, slot);
      const auto end = Clock::now() + std::chrono::microseconds(static_cast<int64_t>(ms * 1000));
      for (;;) {
        const auto slice = Clock::now() + BLOCK_SLICE;
        const bool last = ms >= 0 && end <= slice;
        wait.ended.wait_until(guard, last ? end : slice, [&wait] {
          return wait.settled;
        });
        guard.unlock();
        const bool cut = !goesOn();
        guard.lock();
        if (!wait.settled && (last || cut)) {
          self.unqueue_(slot, wait.id);
          return 0;
        }
        if (wait.settled) {
          if (cut && wait.result > 0) {
            self.release_(static_cast<uint64_t>(wait.result));
          }
          return wait.result;
        }
      }
    }

    /** Frees the hold `token` names; nothing when it is freed already. */
    static void release(uint64_t token) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      self.release_(token);
    }

    /** The process that has the lock: 0 when none has it or the system cannot tell; its negative when the thread of
     *  `env` has it. `anew`: of the file the path names now, opened where it is not yet, never made. */
    static int64_t holder(uint32_t path, uint64_t slot, const AddonData * env, bool anew) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      const Path & p = *self.paths_[path];
      if (anew && (p.file == nullptr || !self.named_(path, *p.file))) {
        self.open_(path, false);  // where it cannot be, one open before is still asked
      }
      if (p.file == nullptr) {
        return 0;
      }
      const File & f = *p.file;
      if (f.told != 0 && static_cast<int64_t>(slot) == f.mark) {
        return uv_os_getpid();  // the kernel tells nobody of a range its own file has
      }
      const auto it = f.entries.find(slot);
      if (it == f.entries.end() || it->second.holders == 0) {
        return holder_(f, slot);
      }
      return self.isOwn_(f, slot, env) ? -uv_os_getpid() : uv_os_getpid();
    }

    /** Ends what `env` waits for and holds. On its thread, as it ends and before its results are freed; it blocks for
     *  none by then. */
    static void dropEnv(const AddonData * env) {
      auto & self = instance_();
      const std::scoped_lock guard(self.mutex_);
      std::vector<std::pair<File *, uint64_t>> touched;
      for (File * f : self.files_) {
        for (auto & [slot, e] : f->entries) {
          const size_t before = e.queue.size();
          for (size_t at = 0; at < e.queue.size();) {
            if (e.queue[at]->owner == env) {
              delete leave_(*f, e, at);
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
    static constexpr int MAX_TRIES = 3;  // where a path never names the file just opened by it
    static constexpr uint32_t MAX_TURNS = 64;
    static constexpr unsigned STAND_BACK_US = 100;
    static constexpr std::chrono::milliseconds BLOCK_SLICE{50};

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
    /** A lock file, one for all the paths of one real path: a thread knows a lock of its own by each of them. By
     * another hard link, or macOS's /System/Volumes/Data, it is another here, and the kernel alone keeps the two apart.
     */
    struct File : NonCopyable {
      int fd = -1;
      uint64_t device = 0;  // with inode, the file `fd` is: no other gets the two while it is open
      uint64_t inode = 0;
#ifdef __APPLE__
      struct timespec walked{};  // its ctime when its path was last seen to name it, its only one; 0: ask the path
#endif
      size_t holds = 0;
      size_t asks = 0;
      size_t told = 0;  // waits queued here that are told: `mark`, a slot, is held shared while there is one
      int64_t mark = -1;  // no hold: it guards nothing, so it keeps no waiter in this file
      bool watched = false;
      std::unordered_map<uint64_t, Entry> entries;
    };

   private:
    /** A path as a caller gave it. */
    struct Path : NonCopyable {
      const std::string path;
      File * file = nullptr;  // what it named when last opened: named_ tells whether it still does

      explicit Path(const std::string & pPath) : path(pPath) {}
    };

    struct Hold {
      File * file;
      uint64_t slot;
      const AddonData * env;
    };

    std::mutex mutex_;
    std::unordered_map<std::string, uint32_t> byPath_;
    std::vector<Path *> paths_;
    std::unordered_map<std::string, File *> byRealPath_;
    std::vector<File *> files_;  // those of byRealPath_, none ever freed
    std::unordered_map<uint64_t, Hold> holds_;
    uint64_t lastToken_ = 0;
    uint64_t lastWait_ = 0;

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

    int64_t hold_(File & f, uint64_t slot, Entry & e, bool shared, const AddonData * env) {
      e.shared = shared;
      ++e.holders;
      ++f.holds;
      this->holds_.emplace(++this->lastToken_, Hold{.file = &f, .slot = slot, .env = env});
      return static_cast<int64_t>(this->lastToken_);
    }

    /** Gives the lock to the first waiter, the range being this process's. */
    void grant_(File & f, uint64_t slot, Entry & e) {
      FileLockWaiter * front = leave_(f, e);
      front->settle(this->hold_(f, slot, e, front->shared, front->owner));
    }

    /** Takes a waiter out of its queue, as every way out of it does: the file's mark goes with the last told one. */
    static FileLockWaiter * leave_(File & f, Entry & e, size_t at = 0) {
      FileLockWaiter * waiter = e.queue[at];
      e.queue.erase(e.queue.begin() + static_cast<std::ptrdiff_t>(at));
      if (waiter->mark >= 0 && --f.told == 0) {
        unlock_(f, static_cast<uint64_t>(f.mark));
      }
      return waiter;
    }

    /** Queues `waiter` in `f`, where it begins or moves to. One that blocks its thread goes before that thread's own
     *  promises, which would never free the lock meanwhile, and is settled with -EDEADLK, no code of libuv's, where the
     *  thread has it already. */
    void enqueue_(File & f, uint64_t slot, FileLockWaiter * waiter) {
      if (!waiter->blocks()) {
        f.entries[slot].queue.push_back(waiter);
      } else if (this->isOwn_(f, slot, waiter->owner)) {
        waiter->settle(-EDEADLK);
        return;
      } else {
        auto & queue = f.entries[slot].queue;
        const auto own = std::find_if(queue.begin(), queue.end(), [waiter](const auto * w) {
          return w->owner == waiter->owner;
        });
        queue.insert(own, waiter);
      }
      if (waiter->mark >= 0 && f.told++ == 0) {
        f.mark = waiter->mark;
        mark_(f);
      }
    }

    /** Tells that this process waits. Where it cannot, the wait goes on untold. */
    static void mark_(const File & f) noexcept { static_cast<void>(try_(f, static_cast<uint64_t>(f.mark), true)); }

    /** Takes the wait `id` out of its queue: null when it is settled. Its file may have changed since it began. */
    FileLockWaiter * unqueue_(uint64_t slot, uint64_t id) {
      for (File * f : this->files_) {
        const auto it = f->entries.find(slot);
        if (it == f->entries.end()) {
          continue;
        }
        auto & queue = it->second.queue;
        const auto at = std::find_if(queue.begin(), queue.end(), [id](const auto * w) {
          return w->id == id;
        });
        if (at != queue.end()) {
          FileLockWaiter * waiter = leave_(*f, it->second, static_cast<size_t>(at - queue.begin()));
          this->pump_(*f, slot);
          return waiter;
        }
      }
      return nullptr;
    }

    /** Brings a key to rest after any change: its first waiters granted, or the kernel asked for the first, or, with
     *  nobody left, its entry gone. */
    void pump_(File & f, uint64_t slot) {
      std::vector<FileLockWaiter *> moved;
      this->pumpIn_(f, slot, moved);
      for (FileLockWaiter * waiter : moved) {
        File & to = *this->paths_[waiter->path]->file;
        this->enqueue_(to, slot, waiter);
        this->pump_(to, slot);
      }
    }

    /** pump_, but for the waiters whose path leads to another file by now: `moved` gets them. */
    void pumpIn_(File & f, uint64_t slot, std::vector<FileLockWaiter *> & moved) {
      const auto it = f.entries.find(slot);
      if (it == f.entries.end()) {
        return;
      }
      Entry & e = it->second;
      const FileLockWaiter * tried = nullptr;
      int tries = 0;  // of `tried`
      while (!e.queue.empty()) {
        FileLockWaiter * front = e.queue.front();
        if (this->paths_[front->path]->file != &f) [[unlikely]] {
          moved.push_back(leave_(f, e));
          continue;
        }
        if (e.holders != 0) {
          if (!e.shared || !front->shared || !this->named_(front->path, f)) {
            return;  // the last release goes on
          }
          this->grant_(f, slot, e);
          continue;
        }
        if (e.ask != nullptr) {
          if (askShared_(e) == front->shared) {
            return;
          }
          this->cancelAsk_(f, slot, e);
        }
        int error = this->watch_(f);  // before the look: a release after it is heard
        if (error == 0) [[likely]] {
          error = try_(f, slot, front->shared);
        }
        if (error >= 0 && !this->named_(front->path, f)) [[unlikely]] {
          if (error == 0) {
            unlock_(f, slot);
          }
          tries = std::exchange(tried, front) == front ? tries + 1 : 1;
          error = tries < MAX_TRIES ? this->open_(front->path) : UV_ENOENT;
          if (error == 0) {
            continue;  // in this file opened anew, or in another
          }
        }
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
        leave_(f, e)->settle(error);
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
      if (
        waited && !e.shared && !e.queue.front()->shared && e.turns < MAX_TURNS && this->named_(e.queue.front()->path, f)
      ) {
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

    /** The kernel's answer to an ask that blocks: `error` 0 with the range taken. Its Ask is the caller's to free. */
    void answered_(File & f, uint64_t slot, int error) {
      Entry & e = f.entries.find(slot)->second;  // there while asked for
      e.ask = nullptr;
      --f.asks;
      if (error != 0) [[unlikely]] {
        leave_(f, e)->settle(error);
      } else if (this->named_(e.queue.front()->path, f)) [[likely]] {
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

    /** Finds the file `path` names now, made with its folders when there is none and it `makes`: 0 or a libuv error. A
     *  file this process has locks in, or asks for some, is not left for the one that took its place: ENOENT. */
    int open_(uint32_t path, bool makes = true) {
      Path & p = *this->paths_[path];
      const auto open = [&p, makes] {
        int fd;
        do {
          fd = ::open(p.path.c_str(), O_RDWR | (makes ? O_CREAT : 0) | O_CLOEXEC, 0666);
        } while (fd < 0 && errno == EINTR);
        return fd;
      };
      int fd = open();
      if (fd < 0 && errno == ENOENT && makes && FfshFile::make_dirs(p.path.substr(0, p.path.rfind('/')).c_str(), 0700))
        [[unlikely]] {
        fd = open();
      }
      if (fd < 0) {
        return uv_translate_sys_error(errno);
      }
      struct stat info;
      char real[PATH_MAX];  // in its true case, each hard link by its own name
      if (::fstat(fd, &info) != 0 || ::realpath(p.path.c_str(), real) == nullptr) [[unlikely]] {
        const int error = uv_translate_sys_error(errno);
        ::close(fd);
        return error;
      }
      File *& f = this->byRealPath_[real];
      if (f == nullptr) {
        f = new File();
        this->files_.push_back(f);
      }
      if (f->fd >= 0 && isFile_(*f, info)) {
        ::close(fd);
      } else if (f->holds != 0 || f->asks != 0) {
        ::close(fd);
        return UV_ENOENT;
      } else {
        if (f->fd >= 0) {
          ::close(f->fd);
        }
        f->fd = fd;
        f->device = static_cast<uint64_t>(info.st_dev);
        f->inode = static_cast<uint64_t>(info.st_ino);
        f->watched = false;
#  ifdef __APPLE__
        f->walked = {};
#  endif
        if (f->told != 0) {
          mark_(*f);  // the waiter that asked for it goes on in the new file
        }
      }
      p.file = f;
      return 0;
    }

    static bool isFile_(const File & f, const struct stat & info) noexcept {
      return static_cast<uint64_t>(info.st_ino) == f.inode && static_cast<uint64_t>(info.st_dev) == f.device;
    }

    /** Whether `path` names `f` still, not deleted, moved or replaced. Asked with the range taken, before each grant:
     *  a lock in a file nobody else opens excludes nobody. */
    bool named_(uint32_t path, File & f) const noexcept {
      const Path & p = *this->paths_[path];
      if (p.file != &f) [[unlikely]] {
        return false;
      }
      struct stat info;
#  ifdef __APPLE__
      // Cheaper than a walk of the path. The kernel may go on telling a name the file lost to another one, but losing
      // or getting a name moves its ctime: trusted only while that is as when the path was last walked
      struct stat own;
      char now[MAXPATHLEN];
      const bool one = ::fstat(f.fd, &own) == 0 && own.st_nlink == 1;
      if (
        one && own.st_ctimespec.tv_sec == f.walked.tv_sec && own.st_ctimespec.tv_nsec == f.walked.tv_nsec &&
        ::fcntl(f.fd, F_GETPATH, now) == 0 && p.path == now
      ) [[likely]] {
        return true;
      }
      const bool named = ::stat(p.path.c_str(), &info) == 0 && isFile_(f, info);
      f.walked = one && named ? own.st_ctimespec : timespec{};
      return named;
#  else
      return ::stat(p.path.c_str(), &info) == 0 && isFile_(f, info);
#  endif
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
      const bool told = ::fcntl(f.fd, F_OFD_GETLK, &range) == 0 && range.l_type != F_UNLCK;
      return told && range.l_start == start && range.l_len > 1 ? range.l_len - 1 : 0;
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
      EV_SET(&change, f.fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_FUNLOCK | NOTE_DELETE | NOTE_RENAME, 0, nullptr);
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
      for (size_t i = 0; i < this->files_.size(); ++i) {  // a path that leads elsewhere by now adds one
        this->lookAgainIn_(*this->files_[i], all);
      }
      this->looking_ = false;
      return std::any_of(this->files_.begin(), this->files_.end(), [](const File * f) {
        return f->asks != 0;
      });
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

    static int open_(uint32_t, bool = true) noexcept { return UV_ENOTSUP; }  // so nothing below is reached
    static bool named_(uint32_t, const File &) noexcept { return true; }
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
