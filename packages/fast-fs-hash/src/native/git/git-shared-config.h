/**
 * GitSharedConfig: the one read of a repository's whole config that its readers share, in every thread of the process:
 * a GitRepository asks it for git's verdict, a watcher for the values.
 */

#ifndef _FAST_FS_HASH_GIT_SHARED_CONFIG_H
#define _FAST_FS_HASH_GIT_SHARED_CONFIG_H

#include "core/NonCopyable.h"
#include "git/git-config-files.h"
#include "git/git-shared-registry.h"
#include "git/git-work-tree.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>

namespace fast_fs_hash {

  /** Of `env`, what a read of the config rests on, the rest as unset. */
  inline GitEnv git_config_env_(const GitEnv & env) {
    GitEnv kept;
    kept.home = env.home;
    kept.xdgConfigHome = env.xdgConfigHome;
    kept.configGlobal = env.configGlobal;
    kept.hasConfigGlobal = env.hasConfigGlobal;
    kept.path = env.path;
    kept.developerDir = env.developerDir;
    kept.configSystemFile = env.configSystemFile;
    kept.hasConfigSystemFile = env.hasConfigSystemFile;
    kept.noSystem = env.noSystem;
    kept.attrNoSystem = env.attrNoSystem;
    kept.config = env.config;
    return kept;
  }

  /** The last whole config read of one repository with one environment; held by its readers, then freed with its entry
   *  in the registry (of()). */
  class GitSharedConfig : NonCopyable {
   public:
    const GitConfigDirs dirs;
    // About the heap bytes of every record read here and still held, which each JS environment holding it reports once
    const std::shared_ptr<std::atomic<int64_t>> held = std::make_shared<std::atomic<int64_t>>(0);

    static std::shared_ptr<GitSharedConfig> of(GitConfigDirs dirs, const GitEnv & env) {
      static auto * const registry = new GitSharedRegistry<GitSharedConfig, std::pair<GitConfigDirs, GitEnv>>();
      const std::pair<GitConfigDirs, GitEnv> key{std::move(dirs), git_config_env_(env)};
      return registry->of(key, [&key] {
        return new GitSharedConfig(key);
      });
    }

    /** The real paths of `gitDir` (`real`, unless empty) and `commonDir` (as given where nothing is there). */
    static GitConfigDirs dirsOf(
      const std::string & gitDir, const std::string & commonDir, bool linked, const std::string & real = {}
    ) {
      GitConfigDirs dirs{
        .gitDir = real.empty() ? GitWorkTree::realOf(gitDir) : real, .linked = linked || commonDir != gitDir
      };
      dirs.commonDir = commonDir == gitDir ? dirs.gitDir : above_(commonDir, gitDir, dirs.gitDir);
      if (dirs.commonDir.empty()) {
        dirs.commonDir = GitWorkTree::realOf(commonDir);
      }
      return dirs;
    }

    /** The config as `start` reads it now: the record kept, where this reader would have read the same and it was
     * looked at since `since` or holds, else a new one, kept in its place. `moved`: one known to hold no more; `apart`:
     *  `start` brings what is this reader's alone. */
    std::shared_ptr<const GitConfigRecord> current(
      GitConfigStart start,
      const std::shared_ptr<const GitSystemFiles> & system,
      const std::string & gitDir,
      const std::string & commonDir,
      uint64_t since = GitReadOrder::NONE,
      const GitConfigRecord * moved = nullptr,
      bool apart = false
    ) {
      std::shared_ptr<const GitConfigRecord> kept;
      uint64_t ticket = 0;
      uint64_t look = 0;
      {
        const std::scoped_lock lock(this->mutex_);
        kept = this->kept_;
        ticket = this->ticket_;
        look = GitReadOrder::look();
      }
      if (
        !apart && kept != nullptr && kept.get() != moved && *kept->system == *system &&
        this->fits_(*kept, start, gitDir) && (ticket >= since || (!kept->entries.failed && kept->reads.hold()))
      ) {
        if (ticket < since) {
          const std::scoped_lock lock(this->mutex_);
          if (this->kept_ == kept) {
            GitReadOrder::publishes(this->ticket_, look);
          }
        }
        return kept;
      }
      auto read = std::make_unique<GitConfigRecord>();
      read->system = system;
      start.dirs = &this->dirs;
      git_read_configs_(
        this->env_, *system, this->xdgGit_, read->values, read->reads, gitDir, commonDir, &read->entries, &start
      );
      const int64_t bytes = read->bytes();
      this->held->fetch_add(bytes, std::memory_order_relaxed);
      const bool own = apart || read->entries.own;
      std::shared_ptr<const GitConfigRecord> made(read.release(), [bytes, told = this->held](GitConfigRecord * gone) {
        told->fetch_sub(bytes, std::memory_order_relaxed);
        delete gone;
      });
      if (!own) {
        std::shared_ptr<const GitConfigRecord> dropped;  // released past the lock
        const std::scoped_lock lock(this->mutex_);
        if (GitReadOrder::publishes(this->ticket_, look)) {
          dropped = std::exchange(this->kept_, made);
        }
      }
      return made;
    }

    /** Forgets the record: the next reader reads anew. */
    void clear() {
      std::shared_ptr<const GitConfigRecord> dropped;  // released past the lock
      const std::scoped_lock lock(this->mutex_);
      dropped = std::exchange(this->kept_, nullptr);
      this->ticket_ = GitReadOrder::look();
    }

   private:
    explicit GitSharedConfig(const std::pair<GitConfigDirs, GitEnv> & key) :
      dirs(key.first), env_(key.second), xdgGit_(git_xdg_dir_(key.second)) {}

    /** The real path of `commonDir` where it is `gitDir` and `..` alone, as git worktree writes it: no link is on the
     *  way up from `real`, gitDir's. Else empty. */
    static std::string above_(const std::string & commonDir, const std::string & gitDir, std::string real) {
      if (!commonDir.starts_with(gitDir + "/")) {
        return {};
      }
      for (std::string_view up = std::string_view(commonDir).substr(gitDir.size() + 1); !up.empty();) {
        const size_t slash = real.rfind('/');
        if ((up != ".." && !up.starts_with("../")) || slash == std::string::npos) {
          return {};
        }
        real.resize(slash);
        up.remove_prefix(std::min<size_t>(up.size(), 3));
      }
      return real.find('/') == std::string::npos ? std::string() : real;  // a root is spelled with its `/`
    }

    /** Whether no `gitdir:` condition `record`'s reader found unmet may hold by a spelling of this one's. */
    bool fits_(const GitConfigRecord & record, const GitConfigStart & start, const std::string & gitDir) const {
      return record.entries.missed.empty() ||
        !GitConfigStart::spells(&start, gitDir, this->dirs.gitDir, [&record](const std::string & text) {
               return std::ranges::any_of(record.entries.missed, [&text](const GitIncludePattern & pattern) {
                 return pattern.matches(text);
               });
             });
    }

    const GitEnv env_;
    const std::string xdgGit_;
    std::mutex mutex_;  // the two below; never held over a read of the disk
    std::shared_ptr<const GitConfigRecord> kept_;
    uint64_t ticket_ = 0;  // of the last look at it, or of the clear() that emptied it: GitReadOrder
  };

}  // namespace fast_fs_hash

#endif
