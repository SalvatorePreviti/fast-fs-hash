/**
 * git-folder-core.h — what git finds in a folder that holds nothing of the index, read no further than the first file
 * that tells.
 */

#ifndef _FAST_FS_HASH_GIT_FOLDER_CORE_H
#define _FAST_FS_HASH_GIT_FOLDER_CORE_H

#include "git/GitIgnoreRules.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-listing.h"
#include "io/path-spelling.h"

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** What a folder holds: NOTHING git lists, nothing but what the rules leave out, or a file they do not. */
  enum class GitFolderHolds : uint8_t { NOTHING, IGNORED, UNTRACKED, UNKNOWN };

  /** What `folder` holds, the work tree's top (`top`) or below it, nothing of the index in it; another repository, by
   *  `gitDir` ours, counts as a file. With no `rules` any file is UNTRACKED. UNKNOWN where nothing beside a folder that
   *  may not be listed tells. Read on past a file only where the rules leave that one out, not the folder it is in. */
  inline GitFolderHolds git_folder_holds_(
    const std::string & folder,
    bool top,
    const std::string & gitDir,
    const GitConfig & config,
    GitIgnoreRules * rules,
    GitIgnoreCall call
  ) {
    struct Folder {
      std::string path;
      bool ignored;
    };
    const auto judge = [&](const std::string & path) {
      return rules == nullptr ? GIT_IGNORED_NO : rules->of(path, call, false);
    };
    const uint8_t own = top ? GIT_IGNORED_NO : judge(folder);  // git asks the rules of what is in the top alone
    if (own == GIT_IGNORED_UNKNOWN) {
      return GitFolderHolds::UNKNOWN;
    }
    std::vector<Folder> left{{.path = folder, .ignored = own == GIT_IGNORED_YES}};
    GitListBuffers buffers;
    GitNameComposer composer(config.precomposeUnicode);
    GitFolderHolds holds = GitFolderHolds::NOTHING;
    bool denied = false;
    const auto found = [&holds](bool ignored) {
      holds = ignored ? GitFolderHolds::IGNORED : GitFolderHolds::UNTRACKED;
    };
    for (bool start = top; !left.empty() && holds != GitFolderHolds::UNTRACKED; start = false) {
      const Folder in = std::move(left.back());
      left.pop_back();
      if (in.ignored && holds == GitFolderHolds::IGNORED) {
        continue;
      }
      if (const GitNested nested = start ? GitNested::NO : git_nested_(in.path, gitDir); nested != GitNested::NO) {
        if (nested == GitNested::FAILS) {
          return GitFolderHolds::UNKNOWN;
        }
        found(in.ignored);
        continue;
      }
      bool told = true;
      const auto take = [&](std::string & name, GitEntryKind kind) {
        if (
          (name.size() == 4 && watch_equal_n(name.data(), ".git", 4, config.ignoreCase == 1)) ||
          kind == GitEntryKind::OTHER || kind == GitEntryKind::GONE || kind == GitEntryKind::DENIED
        ) {
          return true;
        }
        const bool file = kind == GitEntryKind::FILE;
        if (file && (in.ignored || rules == nullptr)) {
          found(in.ignored);
          return false;
        }
        told = (file || kind == GitEntryKind::FOLDER) && composer.compose(name);
        if (!told) {
          return false;
        }
        std::string path = watch_child_path(in.path, name);
        const uint8_t answer = in.ignored ? GIT_IGNORED_YES : judge(path);
        told = answer != GIT_IGNORED_UNKNOWN;
        const bool ignored = answer == GIT_IGNORED_YES;
        if (told && file) {
          found(ignored);
        } else if (told) {
          left.push_back({.path = std::move(path), .ignored = ignored});
        }
        return told && holds != GitFolderHolds::UNTRACKED;
      };
      const GitEntryKind listed = git_list_(in.path, buffers, take);
      if (!told || listed == GitEntryKind::UNREADABLE) {
        return GitFolderHolds::UNKNOWN;
      }
      denied = denied || listed == GitEntryKind::DENIED;
    }
    return holds == GitFolderHolds::NOTHING && denied ? GitFolderHolds::UNKNOWN : holds;
  }

}  // namespace fast_fs_hash

#endif
