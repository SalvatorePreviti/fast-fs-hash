/**
 * git-ignored-core.h — whether git's ignore rules leave out each path asked, as git check-ignore answers for one that
 * is not tracked, without a git process.
 */

#ifndef _FAST_FS_HASH_GIT_IGNORED_CORE_H
#define _FAST_FS_HASH_GIT_IGNORED_CORE_H

#include "git/GitIgnoreRules.h"
#include "git/GitRepository.h"
#include "git/git-files.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace fast_fs_hash {

  /** GIT_IGNORED_* of each of `paths` (absolute, `/`-separated; one ending in `/` is a folder, whatever is on disk, and
   *  judged with its `/` too) into `out`, in order. */
  inline void git_ignored_run(GitRepository & repository, std::vector<std::string> paths, std::vector<uint8_t> & out) {
    out.assign(paths.size(), GIT_IGNORED_UNKNOWN);
    if (paths.empty()) {
      return;
    }
    const std::shared_ptr<const GitSettings> settings = repository.openTree(GitConfigFiles::ALL, GitAsksRules{});
    if (settings == nullptr || !settings->hasTree()) {
      return;
    }
    const std::string & top = settings->spelled;
    const GitIgnoreCall call = settings->rules->begin(repository.since);
    GitAskedPaths asked = settings->askedPaths();
    for (size_t i = 0; i < paths.size(); ++i) {
      std::string & path = paths[i];
      const bool folder = git_cut_slash_(path);
      if (!asked.take(path)) {
        continue;
      }
      if (path.size() == top.size()) {
        out[i] = settings->rules->ofTop(call);
        continue;
      }
      if (folder && git_is_link_(path)) {
        continue;  // beyond a symlink, git takes nothing
      }
      out[i] = settings->rules->of(path, call, folder);
    }
    if (settings->entries.refusals.untold(GitDecides::IGNORES)) [[unlikely]] {
      // Asked last, core.excludesFile may ignore what no other rule does
      std::ranges::replace(out, GIT_IGNORED_NO, GIT_IGNORED_UNKNOWN);
    }
  }

}  // namespace fast_fs_hash

#endif
