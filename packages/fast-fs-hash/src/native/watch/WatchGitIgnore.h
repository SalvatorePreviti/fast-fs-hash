#ifndef _FAST_FS_HASH_WATCH_GIT_IGNORE_H
#define _FAST_FS_HASH_WATCH_GIT_IGNORE_H

#include "core/glob.h"
#include "core/includes.h"
#include "git/GitIgnoreCache.h"
#include "io/path-spelling.h"
#include "watch/WatchTypes.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** IgnoreSet::pathIgnored with the git frames (`frames`) read as the judging descends: none under an ignored
   *  folder. */
  inline bool watch_path_ignored(
    const IgnoreSet & ign,
    const char * path,
    size_t len,
    const uint32_t * bases,
    size_t n,
    bool isRoot,
    bool isDir,
    std::vector<GitFrame> & frames
  ) {
    frames.clear();
    if (ign.prefixMatches(path, len)) {
      return true;
    }
    if (n == 0 || isRoot || !ign.hasRules()) {
      return false;
    }
    return ign.git ? ign.git->prunedBelow(ign, path, len, bases[n - 1] - 1, bases, n, isDir, frames)
                   : ign.prunedBelow(path, len, bases[n - 1] - 1, bases, n, nullptr, 0, isDir);
  }

  /** watch_path_ignored before the path's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only
   *  pattern decides (`frames` then holds every frame judging the path). */
  inline int watch_path_ignored_any_kind(
    const IgnoreSet & ign,
    const char * path,
    size_t len,
    const uint32_t * bases,
    size_t n,
    bool isRoot,
    std::vector<GitFrame> & frames
  ) {
    const bool asFile = watch_path_ignored(ign, path, len, bases, n, isRoot, false, frames);
    if (!ign.hasDirOnly(frames.data(), frames.size())) {
      return static_cast<int>(asFile);
    }
    // A folder above it ignored is ignored for both kinds: only the path's own verdict can differ, its frames all read.
    return asFile == ign.pathIgnored(path, len, bases, n, frames.data(), frames.size(), isRoot, true)
      ? static_cast<int>(asFile)
      : -1;
  }

  /** Each `.gitignore` the events from `from` on report changed (a file's event in a tree whose root is not that
   *  file) forgotten by `git`; its folder, whose entries the old rules judged, appended to `dirs` when given. Whether
   *  any. */
  inline bool git_forget_changed(
    GitIgnoreCache & git,
    const std::vector<RawEvent> & events,
    size_t from,
    const std::vector<std::string> & treeRoots,
    std::vector<std::string> * dirs
  ) {
    static constexpr size_t NAME = sizeof("/.gitignore") - 1;
    bool any = false;
    for (size_t i = from; i < events.size(); ++i) {
      const RawEvent & event = events[i];
      const std::string & path = event.path;
      if (event.isDir || path.size() < NAME || path.compare(path.size() - NAME, NAME, "/.gitignore") != 0) [[likely]] {
        continue;
      }
      if (std::ranges::any_of(treeRoots, [&path](const std::string & root) {
            return root.size() < path.size() && watch_root_covers(root, path);
          })) {
        std::string folder(path, 0, watch_parent_folder_len(path));  // `/` keeps its slash, as the walks spell it
        git.forget(folder);
        any = true;
        if (dirs != nullptr) {
          dirs->push_back(std::move(folder));
        }
      }
    }
    return any;
  }

}  // namespace fast_fs_hash

#endif
