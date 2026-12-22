/**
 * GitWorkTree: what is kept of one work tree (its git directory and top, real paths): the index and the records of its
 * folders' ignore files, shared by every GitRepository and watcher on the tree, in every thread of the process.
 */

#ifndef _FAST_FS_HASH_GIT_WORK_TREE_H
#define _FAST_FS_HASH_GIT_WORK_TREE_H

#include "core/NonCopyable.h"
#include "git/GitIgnoreRules.h"
#include "git/git-index-core.h"
#include "git/git-shared-registry.h"

#include <atomic>
#include <memory>
#include <string>
#include <utility>

namespace fast_fs_hash {

  /** The index and folder records of one work tree; held while a repository's settings, a call or a watcher hold it,
   *  then freed with its entry in the registry (of()). */
  class GitWorkTree : NonCopyable {
   public:
    // About the heap bytes it keeps (the index parse's, the records'), which each JS environment holding it reports
    // once
    const std::shared_ptr<std::atomic<int64_t>> held = std::make_shared<std::atomic<int64_t>>(0);

    /** The work tree of the git directory `realGitDir` (realOf) and `top`, by its real path: the one kept while
     * anything holds it, else a new one. */
    static std::shared_ptr<GitWorkTree> of(const std::string & realGitDir, const std::string & top) {
      static auto * const registry = new GitSharedRegistry<GitWorkTree, std::pair<std::string, std::string>>();
      std::string realTop = realOf(top);
      return registry->of({realGitDir, realTop}, [&] {
        return new GitWorkTree(std::move(realTop));
      });
    }

    /** `folder`'s real path, as given where nothing is there. */
    static std::string realOf(const std::string & folder) {
      std::string real = git_real_folder_(folder);
      return real.empty() ? folder : real;
    }

    /** The top's real path. */
    const std::string & top() const noexcept { return this->folders_.top; }

    /** Its folder records, holding it. */
    std::shared_ptr<GitSharedFolders> folders(const std::shared_ptr<GitWorkTree> & self) {
      return {self, &this->folders_};
    }

    /** The index at `path`, as a reader of the tree names it (GitKeptIndex). */
    std::shared_ptr<const GitIndexFile> index(const std::string & path) { return this->index_.get(path, this->held); }

    /** Forgets what it keeps, for every repository on the tree. */
    void clear() {
      this->index_.clear();
      this->folders_.clear();
    }

   private:
    explicit GitWorkTree(std::string top) : folders_(std::move(top), this->held) {}

    GitKeptIndex index_;
    GitSharedFolders folders_;
  };

}  // namespace fast_fs_hash

#endif
