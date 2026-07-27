#ifndef _FAST_FS_HASH_WATCH_BACKEND_BASE_H
#define _FAST_FS_HASH_WATCH_BACKEND_BASE_H

/**
 * Shared base for the OS-event backends. Holds the cached config snapshot (roots
 * / ignore / followSymlinks) each backend re-reads at arm/rebuild time, and the
 * ignore filter that every backend applies per event.
 *
 * The snapshot-style backends (FSEvents / inotify / Win32) derive from
 * SnapshotBackendBase, which extends this with the shared `known_` set; kqueue
 * derives from this directly (fd-per-node model, no `known_`). The poll backend
 * does not derive from this at all — it reads the config snapshot directly.
 */

#include "../Watcher.h"
#include "../WatchGlob.h"

#include <memory>
#include <string>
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
    }

    /** Ignore filter: prefixes vs the absolute path, globs vs the root-relative path.
     *  The root-relative path is only derived when there are globs to match. */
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

    Watcher * w_;
    std::shared_ptr<const std::vector<std::string>> roots_;
    std::shared_ptr<const IgnoreSet> ignore_;
    bool follow_ = false;
    bool directories_ = false;
  };

}  // namespace fast_fs_hash

#endif
