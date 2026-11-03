#ifndef _FAST_FS_HASH_WATCH_INOTIFY_BACKEND_H
#define _FAST_FS_HASH_WATCH_INOTIFY_BACKEND_H

/**
 * Linux inotify backend.
 *
 * One inotify fd per watcher holds a watch on every directory under the roots
 * (inotify is not recursive, so subdirs are added explicitly and maintained as
 * dirs come and go). The fd is attached to the libuv loop via `uv_poll_t`, so
 * events are drained and delivered **on the loop thread** — no dedicated thread,
 * no cross-thread marshaling. A watch on a directory reports content changes for
 * its direct children (name + IN_MODIFY), so files need no per-file watch.
 *
 * Each event re-stats the affected path and classifies create/update/delete
 * against a `known_` file→FileMeta map, meta-gating no-op modifies (same as the
 * FSEvents backend). IN_Q_OVERFLOW rebuilds watches, then emits the baseline diff to recover dropped events.
 *
 * Teardown is `uv_poll_stop` + fd close after the poll handle finishes closing
 * (the fd stays valid until then), so no callback can run after stop.
 */

#ifdef __linux__

#  include "SnapshotBackendBase.h"  // known_ + classifyFile_ (base); poll_* / watch_classify / watch_diff via PollBackend

#  include <sys/inotify.h>
#  include <unistd.h>

#  include <dirent.h>
#  include <sys/stat.h>

#  include <set>
#  include <unordered_map>

namespace fast_fs_hash {

  class InotifyBackend final : public SnapshotBackendBase {
   public:
    explicit InotifyBackend(Watcher * w) noexcept : SnapshotBackendBase(w) {}

    ~InotifyBackend() override {
      if (this->fd_ >= 0) {
        ::close(this->fd_);
        this->fd_ = -1;
      }
    }

    bool start() override {
      this->fd_ = ::inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
      if (this->fd_ < 0) {
        if (!this->reportWatchFailure_(errno, "inotify_init1", {})) {  // EMFILE: fs.inotify.max_user_instances
          return false;
        }
        this->refreshConfig_();
        this->baselineKnown_();  // the poll taking over starts from it
        this->w_->requestFallback();
        return true;
      }
      this->reArm_(nullptr);  // silent baseline
      uv_poll_init(this->w_->loop(), &this->poll_, this->fd_);
      this->poll_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->poll_));  // keepalive is the core's deliverAsync_
      uv_poll_start(&this->poll_, UV_READABLE, poll_cb_);
      this->polling_ = true;
      return true;
    }

    /** Events queued for the old watches, read while the old targets still judge them (an
     *  overflow among them re-arms against those). */
    void drainForTargetChange() override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->drain_(out);
        this->w_->ingestSoon(out);
      }
    }

    /** What changed after the drain, under paths both sets watch, comes from the diff; the rest is silent. */
    void onTargetsChanged() override {
      if (this->fd_ < 0) {
        return;
      }
      std::vector<RawEvent> out;
      WatchBaseline old = this->takeBaseline();
      this->reArm_(nullptr);
      this->diffKept_(old, out);
      this->w_->ingestSoon(out);
    }

    /** As onTargetsChanged: the diff after the drain, merged in that order. */
    void onMembersChanged() override {
      if (this->fd_ < 0) {
        return;
      }
      std::vector<RawEvent> out;
      this->rebaselineMembers_(out);
      this->w_->ingestSoon(out);
    }

    bool beginStop() override {
      if (this->polling_) {
        uv_poll_stop(&this->poll_);
        this->polling_ = false;
      }
      return true;  // synchronous; fd closed in the destructor after the poll handle closes
    }

    int handleCount() const override { return this->fd_ >= 0 ? 1 : 0; }

    void closeHandles() override {
      if (this->fd_ >= 0) {
        uv_close(reinterpret_cast<uv_handle_t *>(&this->poll_), handle_closed_);
      }
    }

    /** Close cb for `poll_` (`.data` == this backend); recovers the Watcher. */
    static void handle_closed_(uv_handle_t * h) {
      auto * b = static_cast<InotifyBackend *>(h->data);
      b->w_->onHandleClosed(b);
    }

    /** The kernel queues an event before the syscall that caused it returns: reading
     *  the fd to EAGAIN now takes every change made before the call. */
    void requestBarrier(uint64_t seq) override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->drain_(out);
        this->w_->ingestSoon(out);
      }
      this->w_->barrierMet(seq);
    }

   private:
    static constexpr uint32_t WATCH_MASK = IN_CREATE | IN_DELETE | IN_MODIFY | IN_CLOSE_WRITE | IN_MOVED_FROM | IN_MOVED_TO |
      IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF | IN_EXCL_UNLINK;

    static void poll_cb_(uv_poll_t * h, int status, int) {
      auto * self = static_cast<InotifyBackend *>(h->data);
      if (status < 0) {
        self->reportWatchFailure_(-status, "uv_poll", {});  // the fd can no longer be read: polling takes over
        self->w_->requestFallback();
        return;
      }
      std::vector<RawEvent> out;
      self->drain_(out);
      if (!out.empty()) {
        self->w_->ingest(out);
      }
    }

    /** Read all queued inotify events (until EAGAIN) and classify them. */
    void drain_(std::vector<RawEvent> & out) {
      alignas(struct inotify_event) char buf[64 * 1024];
      for (;;) {
        const ssize_t n = ::read(this->fd_, buf, sizeof(buf));
        if (n <= 0) {
          break;  // EAGAIN / EWOULDBLOCK when the queue is drained
        }
        for (char * p = buf; p < buf + n;) {
          auto * e = reinterpret_cast<struct inotify_event *>(p);
          this->handleEvent_(e, out);
          p += sizeof(struct inotify_event) + e->len;
        }
      }
    }

    void handleEvent_(const struct inotify_event * e, std::vector<RawEvent> & out) {
      if (e->mask & IN_Q_OVERFLOW) {
        this->reArm_(&out);  // dropped events: the re-baseline's diff recovers them
        return;
      }
      auto it = this->wdToDir_.find(e->wd);
      if (it == this->wdToDir_.end()) {
        return;  // stale wd (already removed)
      }
      const std::string & base = it->second;

      if (e->mask & IN_IGNORED) {
        this->dirToWd_.erase(base);
        this->wdToDir_.erase(it);
        return;  // kernel dropped this watch (dir gone/unmounted)
      }

      // The watched node itself vanished (e.g. the root was deleted/renamed):
      // emit deletes for everything under it and drop its watches.
      if (e->mask & (IN_DELETE_SELF | IN_MOVE_SELF)) {
        const std::string gone = base;  // removeSubtree_ erases the map entry `base` refers to
        this->removeSubtree_(gone, out);
        if (this->w_->rootLost(gone)) {
          out.push_back(RawEvent{gone, WatchEventType::Delete, true});
        }
        return;
      }

      const std::string path = (e->len && e->name[0]) ? base + "/" + std::string(e->name) : base;

      if (this->ignored_(path)) {
        return;
      }

      if (e->mask & IN_ISDIR) {
        if (e->mask & (IN_CREATE | IN_MOVED_TO)) {
          this->addSubtree_(path, out);  // new dir: watch + emit creates for files within
        } else if (e->mask & (IN_DELETE | IN_MOVED_FROM)) {
          this->removeSubtree_(path, out);  // dir gone: emit deletes for tracked files under it
        }
        return;
      }
      this->classifyFile_(path, out);  // file event: re-stat + create/update/delete
    }

    /** inotify_add_watch on `path`; record the wd↔path mapping. */
    void watchPath_(const std::string & path) {
      if (this->atLimit_ || this->dirToWd_.count(path)) {
        return;  // past the limit the walk goes on unwatched: the poll taking over starts from its baseline
      }
      const int wd = ::inotify_add_watch(this->fd_, path.c_str(), WATCH_MASK);
      if (wd < 0) {
        if (this->reportWatchFailure_(errno, "inotify_add_watch", path)) {  // ENOSPC: fs.inotify.max_user_watches
          this->atLimit_ = true;
          this->w_->requestFallback();
        }
        return;
      }
      this->wdToDir_[wd] = path;
      this->dirToWd_[path] = wd;
    }

    /** Watch `path` (dir or file root) plus every directory under it, invoking
     *  `onDir(dir)` and `onFile(child, meta)` per node. Iterative (explicit stack)
     *  so a deep tree can't overflow the loop thread's stack.
     *
     *  In files-set mode (`shallow_`) the walk stops at `path`'s direct entries:
     *  inotify needs one watch descriptor per directory, so descending would spend
     *  the user's `max_user_watches` on subtrees holding no member — the fast path
     *  to ELIMIT when a member sits near the top of a big tree. A non-recursive
     *  watch still reports the members (direct children) and `IN_DELETE_SELF`
     *  still covers `path` itself. */
    template <typename OnDir, typename OnFile>
    void walkSubtree_(const std::string & path, OnDir && onDir, OnFile && onFile) {
      FileMeta m;
      if (poll_stat_file(path.c_str(), m, this->follow_)) {
        this->watchPath_(path);  // a file root: watch it directly
        onFile(path, m);
        return;
      }
      std::vector<std::string> stack;
      stack.push_back(path);
      std::set<std::pair<uint64_t, uint64_t>> visitedDirs;  // followSymlinks: (dev, ino) entered, as poll_scan_tree
      if (this->follow_) {
        struct stat rst;
        if (::stat(path.c_str(), &rst) == 0) {
          visitedDirs.insert({static_cast<uint64_t>(rst.st_dev), static_cast<uint64_t>(rst.st_ino)});
        }
      }
      while (!stack.empty()) {
        const std::string dir = std::move(stack.back());
        stack.pop_back();
        this->watchPath_(dir);
        onDir(dir);
        DIR * d = ::opendir(dir.c_str());
        if (!d) {
          continue;
        }
        struct dirent * de;
        while ((de = ::readdir(d)) != nullptr) {
          const char * name = de->d_name;
          if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
          }
          const std::string child = dir + "/" + name;
          if (this->ignored_(child)) {
            continue;
          }
          struct stat st;
          const int rc = this->follow_ ? ::stat(child.c_str(), &st) : ::lstat(child.c_str(), &st);
          if (rc != 0) {
            continue;
          }
          if (S_ISDIR(st.st_mode)) {
            if (
              this->follow_ &&
              !visitedDirs.insert({static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)}).second
            ) {
              continue;  // a symlink back to a folder this walk entered: a cycle
            }
            if (!this->shallow_) {
              stack.push_back(child);
            }
          } else if (S_ISREG(st.st_mode)) {
            onFile(child, poll_meta_from_stat_(st));
          }
        }
        ::closedir(d);
      }
    }

    /** Watch `path` and emit creates for every file (and dir, when opted in) discovered. */
    void addSubtree_(const std::string & path, std::vector<RawEvent> & out) {
      this->walkSubtree_(
        path,
        [&](const std::string & dir) {
          if (this->directories_ && this->isMember_(dir)) {
            watch_classify_dir(this->known_, dir, this->follow_, out);  // emit create for the new dir
          }
        },
        [&](const std::string & p, const FileMeta &) {
          this->classifyFile_(p, out);
        }
      );
    }

    /** A directory disappeared: emit deletes for known files (and dirs) under it and drop its watches. */
    void removeSubtree_(const std::string & dir, std::vector<RawEvent> & out) {
      const std::string prefix = dir + "/";
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        if (it->first == dir || it->first.compare(0, prefix.size(), prefix) == 0) {
          out.push_back(RawEvent{it->first, WatchEventType::Delete, it->second.isDir});
          it = this->known_.erase(it);
        } else {
          ++it;
        }
      }
      for (auto it = this->dirToWd_.begin(); it != this->dirToWd_.end();) {
        if (it->first == dir || it->first.compare(0, prefix.size(), prefix) == 0) {
          ::inotify_rm_watch(this->fd_, it->second);
          this->wdToDir_.erase(it->second);
          it = this->dirToWd_.erase(it);
        } else {
          ++it;
        }
      }
    }

    /** Rebuild all watches + the known-file baseline from the current config.
     *  If `out` is non-null, diff the fresh baseline against the old one and emit. */
    void reArm_(std::vector<RawEvent> * out) {
      this->refreshConfig_();

      for (const auto & kv : this->wdToDir_) {
        ::inotify_rm_watch(this->fd_, kv.first);
      }
      this->wdToDir_.clear();
      this->dirToWd_.clear();

      std::unordered_map<std::string, FileMeta> fresh;
      if (this->members_) {
        if (this->roots_) {
          for (const auto & root : *this->roots_) {
            this->watchPath_(root);  // files mode: the derived roots' own watch reports their members
          }
        }
        this->scanMembers_(fresh);  // the baseline every backend keeps in files mode
      } else if (this->roots_) {
        for (const auto & root : *this->roots_) {
          this->silentWalk_(root, fresh);
        }
      }

      if (out) {
        watch_diff(this->known_, fresh, *out);
      }
      this->known_ = std::move(fresh);
    }

    /** Add watches under `path` and record files into `fresh` — no events emitted. */
    void silentWalk_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) {
      this->walkSubtree_(
        path,
        [&](const std::string & dir) {
          if (this->directories_) {
            FileMeta dm;
            if (poll_stat_dir(dir.c_str(), dm, this->follow_)) {
              fresh.emplace(dir, dm);  // baseline the dir so it isn't a spurious create
            }
          }
        },
        [&](const std::string & p, const FileMeta & meta) {
          fresh.emplace(p, meta);
        }
      );
    }

    int fd_ = -1;
    uv_poll_t poll_;
    bool polling_ = false;
    bool atLimit_ = false;  // a limit was hit: no more watch calls, the core swaps to polling

    std::unordered_map<int, std::string> wdToDir_;  // watch descriptor → dir/file path
    std::unordered_map<std::string, int> dirToWd_;  // reverse, for dedup/removal
    // `known_` lives in SnapshotBackendBase (shared with FSEvents/Win32).
  };

}  // namespace fast_fs_hash

#endif  // __linux__

#endif
