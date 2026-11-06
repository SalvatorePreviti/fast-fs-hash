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

#include "../Watcher.h"
#include "../WatchGlob.h"

#include <algorithm>
#include <cerrno>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  struct WatchBackendBase : IWatchBackend {
    explicit WatchBackendBase(Watcher * w) noexcept : w_(w) {}

    /** Refresh the cached roots / ignore / follow / directories snapshot from the watcher. */
    void refreshConfig_() {
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      this->roots_ = cfg.roots;
      this->ignore_ = cfg.ignore;
      this->follow_ = cfg.followSymlinks;
      this->directories_ = cfg.directories;
      this->shallow_ = cfg.shallowRoots;
      this->members_ = cfg.members;
    }

    /** True when `path` is in the watched set — always true in tree mode (no set). */
    bool isMember_(const std::string & path) const { return !this->members_ || this->members_->count(path) != 0; }

    /** True when `path` is a watcher root (roots_ is sorted). */
    bool isRoot_(const std::string & path) const {
      return this->roots_ && std::binary_search(this->roots_->begin(), this->roots_->end(), path);
    }

    /** True when `path` is a files-mode member, a path the caller listed: a symlink there is followed whatever
     *  followSymlinks says, as a root's is. */
    bool isListedMember_(const std::string & path) const { return this->members_ && this->members_->count(path) != 0; }

    /** Ignore filter: prefixes vs the absolute path, globs vs the path relative to its outermost root (the
     *  first covering one: roots are sorted shallowest first), derived only when there are globs to match. */
    bool ignored_(const std::string & abs) const {
      const IgnoreSet * ign = this->ignore_.get();
      if (!ign || ign->empty()) {
        return false;
      }
      // rel points into `abs` (no allocation); it stays the full path when there
      // are no globs, or is advanced past the matching root prefix when there are.
      const char * rel = abs.c_str();
      if (!ign->globs.empty() && this->roots_) {
        for (const auto & r : *this->roots_) {
          if (abs.size() > r.size() && abs.compare(0, r.size(), r) == 0 && abs[r.size()] == '/') {
            rel = abs.c_str() + r.size() + 1;
            break;
          }
        }
      }
      return ign->matches(abs.c_str(), abs.size(), rel);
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
    std::shared_ptr<const IgnoreSet> ignore_;
    std::shared_ptr<const std::unordered_set<std::string>> members_;  // null = tree mode
    bool follow_ = false;
    bool directories_ = false;
    bool shallow_ = false;  // files-set mode: direct entries of each root only
    bool limitReported_ = false;  // reportWatchFailure_'s latch for ELIMIT
    bool failureReported_ = false;  // and for EBACKEND
  };

}  // namespace fast_fs_hash

#endif
