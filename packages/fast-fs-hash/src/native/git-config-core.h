/**
 * git-config-core.h — every entry of git's config for a work tree, as `git config --list` gives them, or none where git
 * would fail or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_CORE_H
#define _FAST_FS_HASH_GIT_CONFIG_CORE_H

#include "git-attribute-core.h"
#include "watch/WatchGitIgnore.h"

#include <cstddef>
#include <optional>
#include <string>
#include <vector>

namespace fast_fs_hash {

  /** Whether git takes `gitDir` for a repository, its objects and refs under `commonDir`. */
  inline bool git_is_repository_(const std::string & gitDir, const std::string & commonDir) {
    return git_exists_(gitDir + "/HEAD") && git_exists_(commonDir + "/objects") && git_exists_(commonDir + "/refs");
  }

  /** The config entries of the innermost work tree holding `root` (absolute, `/`-separated) in the order git reads
   * them, `local`: those of the repository's own file and what it includes. None where git fails or only git can tell.
   */
  inline std::optional<std::vector<GitConfigEntry>> git_config_run(
    const std::string & root, bool local, const GitEnv & env
  ) {
    for (const std::string * path : {&env.home, &env.xdgConfigHome, &env.configGlobal, &env.configSystemFile}) {
      if (!path->empty() && !git_absolute_(*path)) {
        return std::nullopt;  // relative to the folder git runs in
      }
    }
    GitConfigEntries entries;
    GitQueryTree tree;
    if (
      !tree.read(root, env, &entries) || entries.failed || (entries.needsVersion1 && !entries.version1) ||
      (!local && tree.system.configUnknown) || !git_is_repository_(tree.gitDir, tree.commonDir)
    ) {
      return std::nullopt;
    }
    if (local) {
      // Git starts by reading them all, failing on any; then this one, a hasconfig condition asking for its own URLs.
      entries = GitConfigEntries();
      entries.local = true;
      GitConfig unused;
      GitStampedFiles files;
      git_read_configs_(env, tree.system, tree.xdgGit, unused, files, tree.gitDir, tree.commonDir, &entries);
      if (entries.failed || !files.front().second.present) {
        return std::nullopt;
      }
    }
    // A bare repository between the two, the work tree's own git directory too, is the one git reads.
    for (size_t len = root.size(); len != std::string::npos && len > tree.top.size(); len = root.rfind('/', len - 1)) {
      const std::string folder = root.substr(0, len);
      if (git_is_repository_(folder, folder)) {
        return std::nullopt;
      }
    }
    return std::move(entries.list);
  }

}  // namespace fast_fs_hash

#endif
