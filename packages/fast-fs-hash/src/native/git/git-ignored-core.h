/**
 * git-ignored-core.h — whether git's ignore rules leave out each path asked, as git check-ignore answers for one that
 * is not tracked, without a git process.
 */

#ifndef _FAST_FS_HASH_GIT_IGNORED_CORE_H
#define _FAST_FS_HASH_GIT_IGNORED_CORE_H

#include "core/NonCopyable.h"
#include "core/glob.h"
#include "git/GitIgnoreCache.h"
#include "git/GitRepository.h"
#include "git/git-files.h"
#include "git/git-status-core.h"
#include "git/git-untracked-core.h"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  // A path's answer.
  inline constexpr uint8_t GIT_IGNORED_NO = 0;
  inline constexpr uint8_t GIT_IGNORED_YES = 1;
  inline constexpr uint8_t GIT_IGNORED_UNKNOWN = 2;

  /** One call's queries: each rule file and each folder is read once, as a path first needs it. */
  class GitIgnoredPaths : NonCopyable {
   public:
    /** `settings`: every entry's. */
    GitIgnoredPaths(const GitRepository & repository, const GitSettings & settings) :
      settings_(settings), cache_(repository.env), composer_(settings.config.precomposeUnicode) {
      this->told_ = git_rules_config_(settings.entries.list, repository.env.home) == GitRulesConfig::TAKEN &&
        this->cache_.takeTop(settings.place->spelled, settings.place->commonDir, settings.config);
    }

    /** `path` (absolute, `/`-separated) by the rules of the innermost repository holding it. */
    uint8_t of(std::string path) {
      const std::string & top = this->settings_.place->spelled;
      if (!this->told_ || (path != top && !this->settings_.holds(path))) {
        return GIT_IGNORED_UNKNOWN;
      }
      if (path == top) {
        return GIT_IGNORED_NO;
      }
      const size_t base = this->base_(path.substr(0, path.rfind('/')));
      if (base == 0) {
        return GIT_IGNORED_UNKNOWN;
      }
      const bool isDir = git_entry_kind_(path) == GitEntryKind::FOLDER;
      std::string name = path.substr(top.size());
      if (!this->composer_.compose(name)) {
        return GIT_IGNORED_UNKNOWN;
      }
      path.replace(top.size(), std::string::npos, name);
      const auto from = static_cast<uint32_t>(base + 1);
      return this->cache_.prunedBelow(this->none_, path.c_str(), path.size(), base, &from, 1, isDir, this->frames_)
        ? GIT_IGNORED_YES
        : GIT_IGNORED_NO;
    }

   private:
    /** The length of the top whose rules judge the entries of `folder` (the work tree's or below it); 0 below a file, a
     *  symlink or a .git that is no repository's: git takes nothing there as the work tree's. */
    size_t base_(const std::string & folder) {
      const size_t top = this->settings_.place->spelled.size();
      if (folder.size() <= top) {
        return top;
      }
      if (const auto known = this->bases_.find(folder); known != this->bases_.end()) {
        return known->second;
      }
      size_t base = this->base_(folder.substr(0, folder.rfind('/')));
      const GitEntryKind kind = base == 0 ? GitEntryKind::GONE : git_entry_kind_(folder);
      const bool entered = kind == GitEntryKind::FOLDER || kind == GitEntryKind::JUNCTION;
      if (!entered && kind != GitEntryKind::GONE) {
        base = 0;
      } else if (entered && git_exists_(folder + "/.git")) {
        GitReads reads;
        std::string gitDir;
        std::string commonDir;
        git_top_dirs_(folder, reads, gitDir, commonDir);
        base = git_is_directory_(gitDir, commonDir, reads) ? folder.size() : 0;
      }
      this->bases_.emplace(folder, base);
      return base;
    }

    const GitSettings & settings_;
    GitIgnoreCache cache_;
    GitNameComposer composer_;
    IgnoreSet none_;  // no rules but git's
    std::vector<GitFrame> frames_;
    std::unordered_map<std::string, size_t> bases_;
    bool told_;
  };

  /** GitIgnoredPaths::of each of `paths` into `out`, in order. */
  inline void git_ignored_run(GitRepository & repository, std::vector<std::string> paths, std::vector<uint8_t> & out) {
    out.assign(paths.size(), GIT_IGNORED_UNKNOWN);
    if (paths.empty()) {
      return;
    }
    const std::shared_ptr<const GitSettings> settings = repository.openWhole(GitConfigFiles::ALL);
    if (settings == nullptr || !settings->hasTree()) {
      return;
    }
    GitIgnoredPaths ignored(repository, *settings);
    for (size_t i = 0; i < paths.size(); ++i) {
      out[i] = ignored.of(std::move(paths[i]));
    }
  }

}  // namespace fast_fs_hash

#endif
