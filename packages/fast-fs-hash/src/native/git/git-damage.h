/**
 * git-damage.h — a call's report from any of its threads: of a damaged repository, where a reader that meets bytes git
 * wrote otherwise records where, and the call fails with GitRepositoryDamagedError in place of its answer, asking to
 * repair the repository with git; and of a filter's program it met with no environment given, so it is asked again.
 */

#ifndef _FAST_FS_HASH_GIT_DAMAGE_H
#define _FAST_FS_HASH_GIT_DAMAGE_H

#include "core/NonCopyable.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  /** The first damage a call met: the file, and in it the object (hex) that does not read, empty for the whole file. */
  class GitDamage : NonCopyable {
   public:
    /** For any thread of the call. */
    void add(std::string_view path, std::string object) {
      const std::scoped_lock lock(this->mutex_);
      if (!this->found_.load(std::memory_order_relaxed)) {
        this->path_ = path;
        this->object_ = std::move(object);
        this->found_.store(true, std::memory_order_release);
      }
    }

    bool found() const noexcept { return this->found_.load(std::memory_order_acquire); }

    /** For any thread of the call: it met a filter's program with no environment given (GitProgramEnv::get). */
    void lack() noexcept { this->lacked_.store(true, std::memory_order_relaxed); }

    /** Whether the call lacked the environment of a filter's program: asked again once JS gave it. */
    bool lacked() const noexcept { return this->lacked_.load(std::memory_order_relaxed); }
    const std::string & path() const noexcept { return this->path_; }
    const std::string & object() const noexcept { return this->object_; }

   private:
    std::mutex mutex_;
    std::atomic<bool> found_{false};
    std::atomic<bool> lacked_{false};
    std::string path_;
    std::string object_;
  };

  /** The damage of the call this thread works for; null outside one (a watcher's reads), where none is reported. */
  inline thread_local GitDamage * git_damage_ = nullptr;

  /** Makes `damage` this thread's while it lives: a call on the thread that runs it, a helper thread for each task. */
  class GitDamageScope : NonCopyable {
   public:
    explicit GitDamageScope(GitDamage * damage) noexcept : outer_(std::exchange(git_damage_, damage)) {}
    ~GitDamageScope() { git_damage_ = this->outer_; }

   private:
    GitDamage * outer_;
  };

  /** Records that the call met a filter's program with no environment given. */
  inline void git_lacked_program_env_() noexcept {
    if (git_damage_ != nullptr) {
      git_damage_->lack();
    }
  }

  /** Records that `path` does not read as git wrote it, or, with `oid`, that object in it: the call fails. */
  inline void git_damaged_(std::string_view path, const uint8_t * oid = nullptr, size_t oidSize = 0) {
    if (git_damage_ == nullptr) {
      return;
    }
    static constexpr char HEX[] = "0123456789abcdef";
    std::string object;
    object.reserve(oidSize * 2);
    for (size_t i = 0; i < oidSize; ++i) {
      object += HEX[oid[i] >> 4U];
      object += HEX[oid[i] & 15U];
    }
    git_damage_->add(path, std::move(object));
  }

}  // namespace fast_fs_hash

#endif
