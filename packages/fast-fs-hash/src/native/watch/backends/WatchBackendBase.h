#ifndef _FAST_FS_HASH_WATCH_BACKEND_BASE_H
#define _FAST_FS_HASH_WATCH_BACKEND_BASE_H

/**
 * Shared base for the OS-event backends. Holds the cached config snapshot (roots
 * / ignore / followSymlinks) each backend re-reads at arm/rebuild time, and the
 * ignore filter every backend applies per event (an empty set in files-set mode).
 *
 * The OS-event backends (FSEvents / inotify / kqueue / Win32) derive from
 * SnapshotBackendBase, which extends this with the shared `known_` set. The poll
 * backend does not derive from this at all — it reads the config snapshot directly.
 */

#include "core/glob.h"
#include "io/path-spelling.h"
#include "watch/WatchGitIgnore.h"
#include "watch/Watcher.h"

#include <algorithm>
#include <cerrno>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  struct WatchBackendBase : IWatchBackend {
    explicit WatchBackendBase(Watcher * watcher) noexcept : w_(watcher) {}

    /** Refresh the cached roots / ignore / follow / directories snapshot from the watcher. */
    void refreshConfig_() {
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      this->roots_ = cfg.roots;
      this->treeRoots_ = cfg.treeRoots;
      this->ignore_ = cfg.ignore;
      this->follow_ = cfg.followSymlinks;
      this->directories_ = cfg.directories;
      this->members_ = cfg.members;
    }

    /** True when `path` is in the watched set — always true in tree mode (no set). */
    bool isMember_(const std::string & path) const { return !this->members_ || this->members_->contains(path); }

    /** True when `path` is a watcher root (roots_ is sorted). */
    bool isRoot_(const std::string & path) const {
      return this->roots_ && std::binary_search(this->roots_->begin(), this->roots_->end(), path);
    }

    /** True when `path` is a files-mode member, a path the caller listed: a symlink there is followed whatever
     *  followSymlinks says, as a root's is. */
    bool isListedMember_(const std::string & path) const { return this->members_ && this->members_->contains(path); }

    /** Whether an event's path is ignored, `isDir` its kind: judged under every root covering it, from the innermost
     *  one down. */
    bool ignored_(const std::string & abs, bool isDir) const {
      const IgnoreSet * ign = this->ignore_.get();
      if ((ign == nullptr) || ign->empty()) {
        return false;
      }
      IgnoreContext & context = this->context_(abs, true);
      return watch_path_ignored(
        *ign,
        abs.c_str(),
        abs.size(),
        context.bases.at.data(),
        context.bases.at.size(),
        context.bases.isRoot,
        isDir,
        context.git
      );
    }

    /** ignored_ before the event's kind is known: 1 or 0 when both kinds agree, -1 when a folder-only pattern decides
     *  (ask ignored_ again with the kind). */
    int ignoredAnyKind_(const std::string & abs) const {
      const IgnoreSet * ign = this->ignore_.get();
      if ((ign == nullptr) || ign->empty()) {
        return 0;
      }
      IgnoreContext & context = this->context_(abs, true);
      return watch_path_ignored_any_kind(
        *ign,
        abs.c_str(),
        abs.size(),
        context.bases.at.data(),
        context.bases.at.size(),
        context.bases.isRoot,
        context.git
      );
    }

    /** A walk's or rescan's entry under a folder kept: 1 ignored, 0 kept, -1 decided by its kind (ask
     *  entryIgnored_ again once known). */
    int entryIgnoredAnyKind_(const std::string & abs) const {
      const IgnoreSet * ign = this->ignore_.get();
      if ((ign == nullptr) || ign->empty()) {
        return 0;
      }
      const IgnoreContext & context = this->context_(abs, false);
      return ign->entryIgnoredAnyKind(
        abs.c_str(),
        abs.size(),
        context.bases.at.data(),
        context.bases.at.size(),
        context.git.data(),
        context.git.size()
      );
    }

    bool entryIgnored_(const std::string & abs, bool isDir) const {
      const IgnoreSet * ign = this->ignore_.get();
      if ((ign == nullptr) || ign->empty()) {
        return false;
      }
      const IgnoreContext & context = this->context_(abs, false);
      return ign->entryIgnored(
        abs.c_str(),
        abs.size(),
        context.bases.at.data(),
        context.bases.at.size(),
        context.git.data(),
        context.git.size(),
        isDir
      );
    }

    /** The roots above a path and its git frames. */
    struct IgnoreContext {
      IgnoreBases bases;
      std::vector<GitFrame> git;
      std::string gitFolder;  // the entry folder `git` was read for (an entry's siblings reuse it)
      size_t gitRoot = 0;  // the length of the root git starts in for it
      uint64_t gitOf = 0;  // the cache `git` came from, by id: 0 none
    };

    /** `abs`'s context in a per-thread buffer (walks run off the loop thread too): `whole`, its bases alone (an event:
     *  watch_path_ignored reads the frames as it judges), else the frames of its folder too (an entry, its folders
     *  kept). */
    IgnoreContext & context_(const std::string & abs, bool whole) const {
      thread_local IgnoreContext context;
      const IgnoreSet & ign = *this->ignore_;
      if (!this->treeRoots_ || !ign.hasRules()) {
        context.bases.at.clear();
        context.bases.isRoot = false;
        context.git.clear();
        context.gitOf = 0;
        return context;
      }
      watch_ignore_bases(*this->treeRoots_, abs.c_str(), abs.size(), context.bases);  // a member's folder is no base
      if (!ign.git || context.bases.at.empty()) {
        context.git.clear();
        context.gitOf = 0;
        return context;
      }
      if (whole) {
        context.gitOf = 0;  // the frames watch_path_ignored reads are not one folder's
        return context;
      }
      const size_t slash = watch_parent_folder_len(abs);
      const size_t root = std::max<size_t>(context.bases.at.back() - 1, 1);  // the innermost root's; POSIX `/` 1
      if (
        context.gitOf != ign.git->id() || context.gitRoot != root ||
        context.gitFolder.compare(0, std::string::npos, abs, 0, slash) != 0
      ) {
        context.gitFolder.assign(abs, 0, slash);
        context.gitOf = ign.git->id();
        context.gitRoot = root;
        ign.git->folderFrames(abs, slash, root, context.git);
      }
      return context;
    }

    /** The cached ignore set, or a shared empty one when none is configured. */
    const IgnoreSet & ignoreOrEmpty() const {
      static const IgnoreSet empty;
      return this->ignore_ ? *this->ignore_ : empty;
    }

    /** Report a failed watch by its errno, each code once per backend: a limit (ENOSPC, ENOMEM,
     *  EMFILE, ENFILE) as `ELIMIT`, any other cause as `EBACKEND`, and a node gone between the scan
     *  and the watch (ENOENT, ENOTDIR) not at all. Returns whether the failure was a limit. */
    bool reportWatchFailure_(int err, const char * call, const std::string & path) {
      if (err == ENOENT || err == ENOTDIR) {
        return false;
      }
      const bool limit = err == ENOSPC || err == ENOMEM || err == EMFILE || err == ENFILE;
      bool & reported = limit ? this->limitReported_ : this->failureReported_;
      if (!reported) {
        reported = true;
        std::string msg =
          std::string("fast-fs-hash: ") + call + (path.empty() ? "" : " ") + path + ": " + std::strerror(err);
        this->w_->reportError(std::move(msg), limit ? "ELIMIT" : "EBACKEND");
      }
      return limit;
    }

    Watcher * w_;
    std::shared_ptr<const std::vector<std::string>> roots_;
    std::shared_ptr<const std::vector<std::string>> treeRoots_;  // what, with members_, the targets cover
    std::shared_ptr<const IgnoreSet> ignore_;
    std::shared_ptr<const std::unordered_set<std::string>> members_;  // null = tree mode
    bool follow_ = false;
    bool directories_ = false;
    bool limitReported_ = false;  // reportWatchFailure_'s latch for ELIMIT
    bool failureReported_ = false;  // and for EBACKEND
  };

}  // namespace fast_fs_hash

#endif
