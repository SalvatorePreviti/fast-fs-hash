/**
 * ChildProcess.h — a program run with this process's hands on its stdin and its stdout, its stderr being this one's.
 * Not on Windows.
 */

#ifndef _FAST_FS_HASH_CHILD_PROCESS_H
#define _FAST_FS_HASH_CHILD_PROCESS_H

#ifndef _WIN32

#  include "core/NonCopyable.h"
#  include "core/ThreadPool.h"

#  include <algorithm>
#  include <cerrno>
#  include <csignal>
#  include <cstddef>
#  include <ctime>
#  include <fcntl.h>
#  include <memory>
#  include <new>
#  include <optional>
#  include <poll.h>
#  include <spawn.h>
#  include <string>
#  include <string_view>
#  include <sys/types.h>
#  include <sys/wait.h>
#  include <unistd.h>
#  include <utility>
#  include <vector>

#  ifdef __GLIBC__
// Since glibc 2.29, one more than the oldest Node runs on: null there
extern "C" int posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *, const char *) __attribute__((weak));
#  endif

namespace fast_fs_hash {

  /** For one thread. Destroyed, it has ended: both pipes closed, waited for as long as it takes. */
  class ChildProcess : NonCopyable {
   public:
    /** How an exchange ended. */
    enum class Ended : uint8_t {
      DONE,
      CLOSED,  // the program closed an end it was still needed at
      FAILED,  // here, or the pool shuts down: the program is told to end
    };

    ~ChildProcess() { this->wait(); }

    /** Starts the program `file` (absolute) as `args`, its own name first, in `folder`, with the environment `env`
     *  (each `NAME=value`): 0, or the error. It gets its three descriptors, elsewhere than on macOS also any this
     *  process holds without FD_CLOEXEC, and each signal as a program started by a shell does. By posix_spawn, as a
     * fork of a process of many threads may lock up before its exec. */
    int start(
      const std::string & file,
      const std::vector<std::string> & args,
      const std::vector<std::string> & env,
      const std::string & folder
    ) {
      // Before the pipes, which may take fd 2 if this process closed it
      int stderrCopy = stderrCopy_();
      int in[2];
      int out[2];
      if (!pipe_(in)) {
        const int error = errno;
        close_(stderrCopy);
        return error;
      }
      if (!pipe_(out)) {
        const int error = errno;
        ::close(in[0]);
        ::close(in[1]);
        close_(stderrCopy);
        return error;
      }
      this->in_ = in[1];
      this->out_ = out[0];
      ::fcntl(in[1], F_SETFL, O_NONBLOCK);
      ::fcntl(out[0], F_SETFL, O_NONBLOCK);
#  ifdef __APPLE__
      ::fcntl(in[1], F_SETNOSIGPIPE, 1);
#  endif
      const int error = spawn_(file, args, env, folder, in[0], out[1], stderrCopy, this->pid_);
      ::close(in[0]);
      ::close(out[1]);
      close_(stderrCopy);
      if (error != 0) {
        this->pid_ = -1;
        this->wait();
      }
      return error;
    }

    /** Gives the program what `next()` returns until that is empty, and `take(bytes)` what it prints until that is
     *  false: both at once, as it may print before it has read all, and neither pipe holds more than 64 KiB. With
     *  `last`, its stdin ends after, and it may stop reading early, its output then ending it. */
    template <typename Next, typename Take>
    Ended exchange(const Next & next, const Take & take, bool last) {
      const PipeSignal held;
      if (!this->buffer_) {
        this->buffer_.reset(new (std::nothrow) char[BUFFER]);
        if (!this->buffer_) {
          return Ended::FAILED;
        }
      }
      const ThreadPool * const pool = ThreadPool::current();
      std::string_view left = next();
      bool reads = take(std::string_view());  // it may hold what it was given more of than it wanted
      for (;;) {
        if (left.empty() && last) {
          close_(this->in_);
        }
        if (left.empty() && !reads) {
          return Ended::DONE;
        }
        struct pollfd ends[2] = {
          {.fd = reads ? this->out_ : -1, .events = POLLIN, .revents = 0},
          {.fd = left.empty() ? -1 : this->in_, .events = POLLOUT, .revents = 0},
        };
        const int ready = ::poll(ends, 2, pool == nullptr ? -1 : SHUTDOWN_LOOK_MS);
        if ((pool != nullptr && pool->is_shutdown()) || (ready < 0 && errno != EINTR)) [[unlikely]] {
          this->kill(SIGKILL);
          return Ended::FAILED;
        }
        if (ready <= 0) {
          continue;
        }
        if (ends[0].revents != 0) {
          const ssize_t got = ::read(this->out_, this->buffer_.get(), BUFFER);
          if (got > 0) {
            reads = take(std::string_view(this->buffer_.get(), static_cast<size_t>(got)));
          } else if (got == 0) {
            if (!last) {
              return Ended::CLOSED;
            }
            reads = false;
          } else if (errno != EAGAIN && errno != EINTR) {
            return Ended::FAILED;
          }
        }
        if (ends[1].revents != 0) {
          const ssize_t put = ::write(this->in_, left.data(), left.size());
          if (put >= 0) {
            left.remove_prefix(static_cast<size_t>(put));
            left = left.empty() ? next() : left;
          } else if (errno != EAGAIN && errno != EINTR) {
            if (errno != EPIPE) {
              return Ended::FAILED;
            }
            if (!last) {
              return Ended::CLOSED;
            }
            left = {};
          }
        }
      }
    }

    void kill(int signal) const noexcept {
      if (this->pid_ > 0) {
        ::kill(this->pid_, signal);
      }
    }

    /** Closes both pipes and waits for its end: whether it ended by itself with exit code 0; none where another part of
     *  this process took the answer. Only it is waited for, and libuv waits only for those it started. */
    std::optional<bool> wait() noexcept {
      close_(this->in_);
      close_(this->out_);
      const pid_t pid = std::exchange(this->pid_, -1);
      if (pid <= 0) {
        return std::nullopt;
      }
      const ThreadPool * const pool = ThreadPool::current();
      int status = 0;
      // On a pool's thread by looking, each sleep as long as all before it, to see the pool shut down
      for (int64_t nanos = 20'000;; nanos = std::min<int64_t>(nanos * 2, 10'000'000)) {
        const pid_t ended = ::waitpid(pid, &status, pool == nullptr ? 0 : WNOHANG);
        if (ended == pid) {
          return WIFEXITED(status) && WEXITSTATUS(status) == 0;
        }
        if (ended < 0 && errno != EINTR) {
          return std::nullopt;
        }
        if (pool != nullptr) {
          if (pool->is_shutdown()) [[unlikely]] {
            ::kill(pid, SIGKILL);
          }
          const struct timespec delay{.tv_sec = 0, .tv_nsec = static_cast<long>(nanos)};
          ::nanosleep(&delay, nullptr);
        }
      }
    }

   private:
    static constexpr size_t BUFFER = 65536;
    static constexpr int SHUTDOWN_LOOK_MS = 100;

    /** Has no SIGPIPE end this process: Node ignores it, until a listener of it is taken off again. */
    class PipeSignal : NonCopyable {
#  ifdef __APPLE__
     public:
      PipeSignal() noexcept {}  // F_SETNOSIGPIPE
#  else
     public:
      PipeSignal() noexcept {
        sigset_t pending;
        ::sigpending(&pending);
        this->pending_ = sigismember(&pending, SIGPIPE) == 1;
        sigemptyset(&this->pipe_);
        sigaddset(&this->pipe_, SIGPIPE);
        ::pthread_sigmask(SIG_BLOCK, &this->pipe_, &this->before_);
      }
      ~PipeSignal() {
        sigset_t pending;
        ::sigpending(&pending);
        if (!this->pending_ && sigismember(&pending, SIGPIPE) == 1) {
          const struct timespec none{};
          ::sigtimedwait(&this->pipe_, nullptr, &none);
        }
        ::pthread_sigmask(SIG_SETMASK, &this->before_, nullptr);
      }

     private:
      sigset_t pipe_;
      sigset_t before_;
      bool pending_;
#  endif
    };

    static bool pipe_(int (&ends)[2]) noexcept {
#  ifdef __APPLE__
      if (::pipe(ends) != 0) {
        return false;
      }
      ::fcntl(ends[0], F_SETFD, FD_CLOEXEC);
      ::fcntl(ends[1], F_SETFD, FD_CLOEXEC);
      return true;
#  else
      return ::pipe2(ends, O_CLOEXEC) == 0;
#  endif
    }

    /** A copy of this process's stderr for the program, close-on-exec; /dev/null where fd 2 is closed or reused by a
     *  file opened to read (as git, whose sanitize_stdfds opens it for a closed one, hands its programs), as a program
     *  may stall or fold what it could not write into its output. */
    static int stderrCopy_() noexcept {
      const int flags = ::fcntl(STDERR_FILENO, F_GETFL);
      if (flags >= 0 && (flags & O_ACCMODE) != O_RDONLY) {
        return ::fcntl(STDERR_FILENO, F_DUPFD_CLOEXEC, 3);
      }
      return ::open("/dev/null", O_WRONLY | O_CLOEXEC);
    }

    static void close_(int & fd) noexcept {
      if (fd >= 0) {
        ::close(std::exchange(fd, -1));
      }
    }

    static int spawn_(
      const std::string & file,
      const std::vector<std::string> & args,
      const std::vector<std::string> & env,
      const std::string & folder,
      int in,
      int out,
      int err,
      pid_t & pid
    ) {
      const auto pointers = [](const std::vector<std::string> & texts) {
        std::vector<char *> list;
        list.reserve(texts.size() + 1);
        for (const std::string & text : texts) {
          // posix_spawn takes what it only reads as char *
          // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
          list.push_back(const_cast<char *>(text.c_str()));
        }
        list.push_back(nullptr);
        return list;
      };
      posix_spawn_file_actions_t actions;
      posix_spawnattr_t attributes;
      if (const int error = ::posix_spawn_file_actions_init(&actions); error != 0) {
        return error;
      }
      if (const int error = ::posix_spawnattr_init(&attributes); error != 0) {
        ::posix_spawn_file_actions_destroy(&actions);
        return error;
      }
      const std::string * program = &file;
#  ifdef __GLIBC__
      static const std::string shell = "/bin/sh";
      std::vector<std::string> moved;
      const bool moves = posix_spawn_file_actions_addchdir_np == nullptr;
      if (moves) {
        moved = {shell, "-c", "cd \"$0\" && exec \"$@\"", folder, file};
        moved.insert(moved.end(), args.begin() + 1, args.end());
        program = &shell;
      }
      const std::vector<char *> argv = pointers(moves ? moved : args);
      int error = moves ? 0 : posix_spawn_file_actions_addchdir_np(&actions, folder.c_str());
#  else
      const std::vector<char *> argv = pointers(args);
#    ifdef __APPLE__
#      pragma clang diagnostic push
#      pragma clang diagnostic ignored "-Wdeprecated-declarations"  // its new name came with macOS 26
#    endif
      int error = ::posix_spawn_file_actions_addchdir_np(&actions, folder.c_str());
#    ifdef __APPLE__
#      pragma clang diagnostic pop
#    endif
#  endif
      const std::vector<char *> envp = pointers(env);
      sigset_t none;
      sigset_t ignored;  // by Node
      sigemptyset(&none);
      sigemptyset(&ignored);
      sigaddset(&ignored, SIGPIPE);
      sigaddset(&ignored, SIGXFSZ);
      int flags = POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK;
      error = error != 0 ? error : ::posix_spawn_file_actions_adddup2(&actions, in, STDIN_FILENO);
      error = error != 0 ? error : ::posix_spawn_file_actions_adddup2(&actions, out, STDOUT_FILENO);
#  ifdef __APPLE__
      flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#  endif
      // Node holds its stderr close-on-exec on Linux: a dup2 from a copy of it is what clears that in the program
      if (err >= 0) {
        error = error != 0 ? error : ::posix_spawn_file_actions_adddup2(&actions, err, STDERR_FILENO);
      }
      error = error != 0 ? error : ::posix_spawnattr_setsigmask(&attributes, &none);
      error = error != 0 ? error : ::posix_spawnattr_setsigdefault(&attributes, &ignored);
      error = error != 0 ? error : ::posix_spawnattr_setflags(&attributes, static_cast<short>(flags));
      error =
        error != 0 ? error : ::posix_spawn(&pid, program->c_str(), &actions, &attributes, argv.data(), envp.data());
      ::posix_spawnattr_destroy(&attributes);
      ::posix_spawn_file_actions_destroy(&actions);
      return error;
    }

    pid_t pid_ = -1;
    int in_ = -1;
    int out_ = -1;
    std::unique_ptr<char[]> buffer_;
  };

}  // namespace fast_fs_hash

#endif

#endif
