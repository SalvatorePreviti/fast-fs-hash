/**
 * git-config-core.h — every entry of git's config for a work tree, as `git config --list` gives them, or none where git
 * would fail or only git can tell.
 */

#ifndef _FAST_FS_HASH_GIT_CONFIG_CORE_H
#define _FAST_FS_HASH_GIT_CONFIG_CORE_H

#include "git-attribute-core.h"
#include "watch/WatchGitIgnore.h"

#include <cstddef>
#include <cstdint>
#include <fstream>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace fast_fs_hash {

  /** Whether `text` is UTF-8 as a JS string keeps it: no overlong form, no surrogate, nothing past U+10FFFF. */
  inline bool git_is_utf8_(std::string_view text) noexcept {
    for (size_t i = 0; i < text.size();) {
      const auto lead = static_cast<uint8_t>(text[i++]);
      if (lead < 0x80) {
        continue;
      }
      if (lead < 0xC2 || lead > 0xF4) {
        return false;
      }
      const size_t more = lead < 0xE0 ? 1 : (lead < 0xF0 ? 2 : 3);
      // What the second byte is held to where the lead alone does not settle it
      const uint8_t low = lead == 0xE0 ? 0xA0 : (lead == 0xF0 ? 0x90 : 0x80);
      const uint8_t high = lead == 0xED ? 0x9F : (lead == 0xF4 ? 0x8F : 0xBF);
      for (size_t k = 0; k < more; ++k, ++i) {
        const auto byte = i < text.size() ? static_cast<uint8_t>(text[i]) : uint8_t{0};
        if (byte < (k == 0 ? low : 0x80) || byte > (k == 0 ? high : 0xBF)) {
          return false;
        }
      }
    }
    return true;
  }

  /** Whether the system's files of `git` may lie elsewhere than its place tells: there is none, or it is a script or a
   *  Nix package, which name another. */
  inline bool git_system_unknown_(const std::string & git) {
    char start[2] = {};
    return git.empty() || git.starts_with("/nix/store/") ||
      !std::ifstream(git, std::ios::binary).read(start, sizeof(start)) || (start[0] == '#' && start[1] == '!');
  }

  /** Whether git, started in `root`, opens the repository of the `.git` in `top`: no folder from one to the other is a
   *  bare repository (the work tree's own git directory is one) or, unless the environment lets git cross, another
   * disk's. */
  inline bool git_climbs_to_(const std::string & root, const std::string & top, bool acrossFilesystem) {
#ifndef _WIN32
    struct stat start;
    if (::stat(root.c_str(), &start) != 0) {
      return false;
    }
#endif
    for (size_t len = root.size(); len != std::string::npos && len >= top.size(); len = root.rfind('/', len - 1)) {
      const std::string folder = root.substr(0, len);
#ifndef _WIN32
      struct stat st;
      if (!acrossFilesystem && (::stat(folder.c_str(), &st) != 0 || st.st_dev != start.st_dev)) {
        return false;
      }
#endif
      if (len > top.size() && git_is_directory_(folder, folder)) {
        return false;
      }
    }
    return true;
  }

  /** The repository git opens for the folder `asked` (absolute, `/`-separated), the innermost work tree at or above its
   *  real path, into `tree` and its config into `entries`: false where git fails or only git can tell. */
  inline bool git_open_tree_(
    const std::string & asked, const GitEnv & env, GitQueryTree & tree, GitConfigEntries & entries
  ) {
    for (const std::string * path : {&env.home, &env.xdgConfigHome, &env.configGlobal, &env.configSystemFile}) {
      if (!path->empty() && !git_absolute_(*path)) {
        return false;  // relative to the folder git runs in
      }
    }
    const std::string root = git_real_folder_(asked);
    if (root.empty()) {
      return false;
    }
    entries.asked = asked;
    entries.root = root;
    return tree.read(root, env, &entries) && !entries.failed && entries.opens(tree.config.versioned) &&
      git_is_directory_(tree.gitDir, tree.commonDir) && git_climbs_to_(root, tree.top, env.acrossFilesystem);
  }

  /** The config entries of the innermost work tree at or above the folder `asked` leads to (absolute, `/`-separated) in
   *  the order git reads them, `local`: those of the repository's own file and what it includes. None where git fails
   *  or only git can tell. */
  inline std::optional<std::vector<GitConfigEntry>> git_config_run(
    const std::string & asked, bool local, const GitEnv & env
  ) {
    GitConfigEntries entries;
    GitQueryTree tree;
    if (!git_open_tree_(asked, env, tree, entries)) {
      return std::nullopt;
    }
    if (!local && !env.hasConfigSystemFile && !env.noSystem && git_system_unknown_(tree.system.git)) {
      return std::nullopt;
    }
    // A linked worktree takes core.worktree from its own config.worktree alone, and none without a format version.
    if (entries.worktree && tree.config.versioned && (tree.gitDir == tree.commonDir || tree.config.worktreeConfig)) {
      const std::string & worktree = *entries.worktree;
      if (
        worktree.empty() || git_real_folder_(git_absolute_(worktree) ? worktree : tree.gitDir + "/" + worktree).empty()
      ) {
        return std::nullopt;
      }
    }
    if (local) {
      // Git starts by reading them all, failing on any; then this one, a hasconfig condition asking for its own URLs.
      entries = GitConfigEntries{.asked = asked, .root = std::move(entries.root), .local = true};
      GitConfig unused;
      GitStampedFiles files;
      git_read_configs_(env, tree.system, tree.xdgGit, unused, files, tree.gitDir, tree.commonDir, &entries);
      if (entries.failed || !files.front().second.present) {
        return std::nullopt;
      }
    }
    for (const auto & [key, value] : entries.list) {
      if (!git_is_utf8_(key) || (value && !git_is_utf8_(*value))) {
        return std::nullopt;
      }
    }
    return std::move(entries.list);
  }

}  // namespace fast_fs_hash

#endif
