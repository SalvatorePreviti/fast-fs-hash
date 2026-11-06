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

#  include "SnapshotBackendBase.h"  // known_ + classifyFile_ (base); poll_* / watch_classify_dir / watch_diff via PollBackend

#  include <sys/inotify.h>
#  include <unistd.h>

#  include <sys/stat.h>

#  include <algorithm>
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

    void start() override {
      this->fd_ = ::inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
      if (this->fd_ < 0) {
        // EMFILE: fs.inotify.max_user_instances; any cause leaves nothing to watch with, so polling takes over.
        this->reportWatchFailure_(errno, "inotify_init1", {});
        this->refreshConfig_();
        this->baselineKnown_();  // the poll taking over starts from it
        this->w_->requestFallback();
        return;
      }
      this->reArm_(nullptr);  // silent baseline
      uv_poll_init(this->w_->loop(), &this->poll_, this->fd_);
      this->poll_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->poll_));  // keepalive is the core's deliverAsync_
      uv_poll_start(&this->poll_, UV_READABLE, poll_cb_);
      this->polling_ = true;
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
      this->syncMemberLinks_();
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

    /** A dangling link whose folder is still watched and that resolves now is watched, its files reported as
     *  created; one no longer a link there is forgotten. */
    void checkDanglingLinks() override {
      if (this->dangling_.empty()) {
        return;
      }
      std::vector<RawEvent> out;
      struct stat st;
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        const std::string & link = *it;
        const size_t slash = link.find_last_of('/');
        if (slash == std::string::npos || !this->dirToWd_.count(link.substr(0, slash)) || !this->followedLink_(link)) {
          it = this->dangling_.erase(it);
        } else if (::stat(link.c_str(), &st) == 0) {
          const std::string path = link;
          it = this->dangling_.erase(it);
          this->addSubtree_(path, out);  // may note dangling links under it: a set insert keeps `it` valid
        } else {
          ++it;
        }
      }
      this->w_->ingestSoon(out);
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
      auto it = this->wdToDirs_.find(e->wd);
      if (it == this->wdToDirs_.end()) {
        return;  // stale wd (already removed)
      }
      if (e->mask & IN_IGNORED) {
        for (const std::string & dir : it->second) {
          this->dirToWd_.erase(dir);
        }
        this->wdToDirs_.erase(it);
        return;  // kernel dropped this watch (dir gone/unmounted)
      }
      if (it->second.size() == 1) {
        const std::string base = it->second[0];  // handling may erase the entry
        this->handlePathEvent_(base, e, out);
        return;
      }
      // One inode, one wd, every path reaching it: each gets the event; handling one may remove another.
      const std::vector<std::string> bases = it->second;
      for (const std::string & base : bases) {
        const auto watched = this->dirToWd_.find(base);
        if (watched != this->dirToWd_.end() && watched->second == e->wd) {
          this->handlePathEvent_(base, e, out);
        }
      }
    }

    void handlePathEvent_(const std::string & base, const struct inotify_event * e, std::vector<RawEvent> & out) {
      // The watched node itself vanished (e.g. the root was deleted/renamed): drop its watches, deletes for
      // what was under it (removeSubtree_).
      if (e->mask & (IN_DELETE_SELF | IN_MOVE_SELF)) {
        if ((e->mask & IN_MOVE_SELF) && this->namesWatch_(base, e->wd)) {
          return;  // a move from a name the inode had before this path joined its watch
        }
        // Re-walked and diffed, not deleted: a followed link, and a watcher root (moved away and back, its files
        // unchanged: what is really gone is the diff's). `base` is the caller's copy.
        this->removeSubtree_(base, out, this->followedLink_(base) || this->isRoot_(base));
        this->w_->rootLost(base);
        return;
      }

      if (e->len == 0 && (e->mask & IN_ATTRIB)) {
        // A watched file lost a name (its link count): when its path names another file now (a hard-linked file
        // saved by a rename over this name, or removed), the path's watch moves there, as IN_DELETE_SELF would.
        const auto known = this->known_.find(base);
        if (known != this->known_.end() && !known->second.isDir && !this->namesWatch_(base, e->wd)) {
          this->unwatchPath_(base);
          struct stat st;
          if (!this->isRoot_(base)) {
            this->watchLink_(base);  // a followed link: its target now, or dangling
          } else if (::stat(base.c_str(), &st) == 0) {
            this->watchPath_(base);
          } else {
            this->w_->rootLost(base);
          }
        }
      }

      const std::string path = (e->len && e->name[0]) ? base + "/" + std::string(e->name) : base;

      if (this->ignored_(path)) {
        return;
      }

      // A symlink to a folder comes without IN_ISDIR: followed, made or moved in it is a folder now; removed or
      // moved out, one its path watched.
      bool isDir = (e->mask & IN_ISDIR) != 0;
      if (!isDir && (this->follow_ || this->isListedMember_(path))) {
        struct stat st;
        isDir = (e->mask & (IN_CREATE | IN_MOVED_TO))
          ? ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode)
          : (e->mask & (IN_DELETE | IN_MOVED_FROM)) && this->dirToWd_.count(path);
      }
      if (isDir) {
        if (e->mask & (IN_CREATE | IN_MOVED_TO)) {
          this->addSubtree_(path, out);  // new dir: watch + emit creates for files within
        } else if (e->mask & (IN_DELETE | IN_MOVED_FROM)) {
          this->removeSubtree_(path, out);  // dir gone: deletes for what was under it
        }
        return;
      }
      // A followed link to a file made, re-pointed or removed: its watch (on the target) moves with it.
      if (
        (e->mask & (IN_CREATE | IN_MOVED_TO | IN_DELETE | IN_MOVED_FROM)) && !this->isRoot_(path) &&
        (this->dirToWd_.count(path) || this->followedLink_(path))
      ) {
        this->unwatchPath_(path);
        if (this->followedLink_(path)) {
          this->watchLink_(path);
        }
      }
      this->classifyFile_(path, out);  // file event: re-stat + create/update/delete
    }

    /** Whether `path` still names the inode `wd` watches, by the kernel's identity: adding a watch for an inode
     *  already watched returns its wd (IN_MASK_ADD with the same mask changes nothing). */
    bool namesWatch_(const std::string & path, int wd) {
      const int now = ::inotify_add_watch(this->fd_, path.c_str(), WATCH_MASK | IN_MASK_ADD);
      if (now >= 0 && now != wd && !this->wdToDirs_.count(now)) {
        ::inotify_rm_watch(this->fd_, now);  // made by this check, on another inode
      }
      return now == wd;
    }

    /** Stop watching `path`; its wd stays while another path to the inode watches it. */
    void unwatchPath_(const std::string & path) {
      const auto it = this->dirToWd_.find(path);
      if (it == this->dirToWd_.end()) {
        return;
      }
      const auto paths = this->wdToDirs_.find(it->second);
      if (paths != this->wdToDirs_.end()) {
        auto & list = paths->second;
        list.erase(std::remove(list.begin(), list.end(), path), list.end());
        if (list.empty()) {
          ::inotify_rm_watch(this->fd_, it->second);
          this->wdToDirs_.erase(paths);
        }
      }
      this->dirToWd_.erase(it);
    }

    /** A followed link to a file: watched through its own path (inotify_add_watch follows it: the target's inode
     *  reports its writes there), or kept for checkDanglingLinks when its target is missing. */
    void watchLink_(const std::string & link) {
      struct stat st;
      if (::stat(link.c_str(), &st) == 0) {
        this->watchPath_(link);
      } else {
        this->noteDangling_(link);
      }
    }

    /** Files mode: each listed member that is a symlink watched through its path, a watch for a path no longer a
     *  root or member dropped. */
    void syncMemberLinks_() {
      std::vector<std::string> stale;
      for (const auto & kv : this->dirToWd_) {
        if (!this->isRoot_(kv.first) && !this->isListedMember_(kv.first)) {
          stale.push_back(kv.first);
        }
      }
      for (const std::string & path : stale) {
        this->unwatchPath_(path);
      }
      if (!this->members_) {
        return;
      }
      for (const std::string & member : *this->members_) {
        if (!this->dirToWd_.count(member) && this->followedLink_(member)) {
          this->watchLink_(member);
        }
      }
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
      this->wdToDirs_[wd].push_back(path);  // a second path to one inode gets the same wd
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
      // The walk every backend shares: a file under every path reaching it, a folder on its own path skipped.
      const bool isRoot = this->isRoot_(path);
      WalkLinks links;
      watch_scan_root_each(
        path,
        this->ignoreOrEmpty(),
        this->follow_,
        [&](const std::string & abs, const FileMeta & m) {
          if (!m.isDir) {
            if (abs == path) {
              this->watchPath_(path);  // a file root (followed when a link): watched directly
            }
            onFile(abs, m);
          } else if (abs == path || !this->shallow_) {
            this->watchPath_(abs);
            onDir(abs);
          } else {
            onDir(abs);  // files mode: listed, not watched: it may be a member folder
          }
        },
        true,
        this->roots_ ? watch_root_rel_base(*this->roots_, path) : std::string(),
        this->shallow_,
        this->follow_ ? &links : nullptr,
        !isRoot
      );
      for (const WalkLink & link : links) {
        if (link.ino == 0) {
          this->noteDangling_(link.path);  // a missing root is presence's: a root's own walk lists no start link
        } else {
          this->watchPath_(link.path);  // a link to a file: its target's watch (a folder link's has one already)
        }
      }
      if (!this->follow_ && !isRoot && this->followedLink_(path)) {
        this->watchLink_(path);  // files mode: a listed member re-walked (a link: followed, as the caller named it)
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

    /** A directory disappeared: emit deletes for known files (and dirs) under it and drop its watches. A
     *  watcher root below it is its own walk, which dir's may not reach (a link root): it is watched again
     *  instead, reporting only what changed; so is `dir` itself when `rewatch`. */
    void removeSubtree_(const std::string & dir, std::vector<RawEvent> & out, bool rewatch = false) {
      const std::string prefix = dir + "/";
      std::vector<std::string> below = this->rootsUnder_(prefix);
      if (rewatch) {
        below.push_back(dir);  // walked last, after the roots below it
      }
      std::unordered_map<std::string, FileMeta> before;
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & p = it->first;
        if (p != dir && p.compare(0, prefix.size(), prefix) != 0) {
          ++it;
        } else if (std::any_of(below.begin(), below.end(), [&p](const std::string & r) {
                     return watch_root_covers(r, p);
                   })) {
          before.insert(this->known_.extract(it++));
        } else {
          out.push_back(RawEvent{p, WatchEventType::Delete, it->second.isDir});
          it = this->known_.erase(it);
        }
      }
      for (auto it = this->dirToWd_.begin(); it != this->dirToWd_.end();) {
        if (it->first == dir || it->first.compare(0, prefix.size(), prefix) == 0) {
          const auto paths = this->wdToDirs_.find(it->second);
          if (paths != this->wdToDirs_.end()) {
            auto & list = paths->second;
            list.erase(std::remove(list.begin(), list.end(), it->first), list.end());
            if (list.empty()) {  // the wd's last path: another path to the inode keeps the watch
              ::inotify_rm_watch(this->fd_, it->second);
              this->wdToDirs_.erase(paths);
            }
          }
          it = this->dirToWd_.erase(it);
        } else {
          ++it;
        }
      }
      if (below.empty()) {
        return;
      }
      std::unordered_map<std::string, FileMeta> fresh;
      for (const auto & root : below) {
        this->silentWalk_(root, fresh);
        if (!this->dirToWd_.count(root)) {
          this->w_->rootLost(root);  // gone now: back before the next presence check, it is still watched again
        }
      }
      watch_diff(before, fresh, out);
      this->known_.merge(fresh);
    }

    /** Rebuild all watches + the known-file baseline from the current config.
     *  If `out` is non-null, diff the fresh baseline against the old one and emit. */
    void reArm_(std::vector<RawEvent> * out) {
      this->refreshConfig_();

      for (const auto & kv : this->wdToDirs_) {
        ::inotify_rm_watch(this->fd_, kv.first);
      }
      this->wdToDirs_.clear();
      this->dirToWd_.clear();
      this->dangling_.clear();

      std::unordered_map<std::string, FileMeta> fresh;
      if (this->members_) {
        if (this->roots_) {
          for (const auto & root : *this->roots_) {
            this->watchPath_(root);  // files mode: the derived roots' own watch reports their members
          }
        }
        this->syncMemberLinks_();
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

    /** Add watches under `path` and record its files (in files mode its members) into `fresh` — no events emitted. */
    void silentWalk_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) {
      if (this->members_) {
        // Files mode: the walk only watches; each member under `path` is read as scanMembers_ reads it, whatever the
        // walk lists (it skips links).
        this->walkSubtree_(
          path,
          [](const std::string &) {
          },
          [](const std::string &, const FileMeta &) {
          }
        );
        FileMeta m;
        for (const std::string & member : *this->members_) {
          if (watch_root_covers(path, member)) {
            if (poll_stat_member(member, this->directories_, m)) {
              fresh.emplace(member, m);
            }
          }
        }
        return;
      }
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

    std::unordered_map<int, std::vector<std::string>> wdToDirs_;  // watch descriptor → every path watching its inode
    std::unordered_map<std::string, int> dirToWd_;  // reverse, for dedup/removal
    // `known_` lives in SnapshotBackendBase (shared with FSEvents/Win32).
  };

}  // namespace fast_fs_hash

#endif  // __linux__

#endif
