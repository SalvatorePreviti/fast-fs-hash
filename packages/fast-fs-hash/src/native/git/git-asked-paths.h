/**
 * git-asked-paths.h — where a path asked lies in the work tree, as git places one given by an absolute path.
 */

#ifndef _FAST_FS_HASH_GIT_ASKED_PATHS_H
#define _FAST_FS_HASH_GIT_ASKED_PATHS_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "git/git-files.h"

#include <algorithm>
#include <cstddef>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>

namespace fast_fs_hash {

  /** The paths of one call (absolute, `/`-separated, none at their end), composed as git does. Its top is the first
   *  folder on a path's way that leads there (abspath_part_inside_repo), in other letters under core.ignoreCase; a link
   *  whose target names the top uncomposed, or a folder below it, leads outside. */
  class GitAskedPaths : NonCopyable {
   public:
    /** `top`: the work tree's, its links followed, composed, a root without its `/`; `spelled`: as take() is to spell
     *  it. */
    GitAskedPaths(const std::string & top, const std::string & spelled, bool fold, bool precompose) :
      top_(top), spelled_(spelled), fold_(fold), composer_(precompose) {}

    /** Spells the top on `path`'s way as asked to; false where none is, and git fails. */
    bool take(std::string & path) {
      if (!below_(path, this->spelled_)) [[unlikely]] {
        const size_t len = this->topOn(path);
        if (len == 0) {
          return false;
        }
        path.replace(0, len, this->spelled_);
      }
      return this->composer_.compose(path, this->spelled_.size());
    }

    /** Composes `path`; how much of it leads to the top, the least that does, 0 for nothing. */
    size_t topOn(std::string & path) {
      if (!this->composer_.compose(path)) {
        return 0;
      }
      if (
        path.size() >= this->top_.size() && this->isTop_(std::string_view(path).substr(0, this->top_.size())) &&
        (path.size() == this->top_.size() || path[this->top_.size()] == '/')
      ) {
        return this->top_.size();
      }
      if (!this->way_.empty() && below_(path, this->way_)) {
        return this->way_.size();
      }
      const size_t slash = path.rfind('/');
      if (slash == std::string::npos) {
        return 0;
      }
      if (this->last_ == nullptr || this->last_->first.size() != slash || !path.starts_with(this->last_->first)) {
        const auto [it, added] = this->folders_.try_emplace(path.substr(0, slash));
        if (added) {
          this->walk_(it->first, it->second);
        }
        this->last_ = &*it;
      }
      const Folder & above = this->last_->second;
      size_t len = above.top;
      if (len == 0 && above.resolves) {
        std::string real = above.real;
        int links = above.links;
        len = git_follow_(real, path.substr(slash + 1), links) && this->isTop_(real) ? path.size() : 0;
      }
      if (len != 0) {
        this->way_.assign(path, 0, len);
      }
      return len;
    }

   private:
    /** A folder on the way of a path asked. */
    struct Folder {
      std::string real;  // its links followed, as far as the top
      size_t top = 0;  // topOn's
      int links = 0;  // followed so far: git bounds those of a whole path
      bool resolves = true;
    };

    static bool below_(const std::string & path, const std::string & folder) noexcept {
      return path.size() >= folder.size() && path.compare(0, folder.size(), folder) == 0 &&
        (path.size() == folder.size() || path[folder.size()] == '/');
    }

    bool isTop_(std::string_view real) const noexcept {
      return real.size() == this->top_.size() &&
        watch_equal_n(real.data(), this->top_.data(), this->top_.size(), this->fold_);
    }

    void walk_(const std::string & path, Folder & out) const {
      size_t start = 0;
#ifdef _WIN32
      // `X:`, or a share's `//server/share`, is followed with the name after it
      size_t root = path.find('/', 2);
      root = path.starts_with("//") && root != std::string::npos ? path.find('/', root + 1) : root;
      out.real.assign(path, 0, root);
      start = root == std::string::npos ? path.size() : root;
#endif
      while (start < path.size()) {
        const size_t end = std::min(path.find('/', start + 1), path.size());
        if (!git_follow_(out.real, path.substr(start + 1, end - start - 1), out.links)) {
          out.resolves = false;
          return;
        }
        if (this->isTop_(out.real)) {
          out.top = end;
          return;
        }
        start = end;
      }
    }

    const std::string & top_;
    const std::string & spelled_;
    const bool fold_;
    GitNameComposer composer_;
    std::string way_;  // the last one found to the top, but the two above
    std::unordered_map<std::string, Folder> folders_;  // by path
    const std::pair<const std::string, Folder> * last_ = nullptr;  // of folders_, the last path's: neighbours share it
  };

}  // namespace fast_fs_hash

#endif
