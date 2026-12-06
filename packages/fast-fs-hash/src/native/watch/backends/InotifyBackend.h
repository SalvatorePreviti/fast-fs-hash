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
#  include <dirent.h>
#  include <unistd.h>

#  include <sys/stat.h>

#  include <algorithm>
#  include <unordered_map>

namespace fast_fs_hash {

  class InotifyBackend final : public SnapshotBackendBase {
   public:
    explicit InotifyBackend(Watcher * watcher) noexcept : SnapshotBackendBase(watcher) {}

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
        this->w_->reportSince(this->known_);
        this->w_->requestFallback();
        return;
      }
      this->reArm_(nullptr);  // silent baseline: the watches' events queue in fd_ until started()
      this->w_->reportSince(this->known_);
    }

    void started() override {
      if (this->fd_ < 0) {
        return;
      }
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
        this->ingestSoon_(out);
      }
    }

    void onTargetsChanged() override { this->retarget_(nullptr); }

    void onMembersChanged() override { this->retarget_(nullptr); }

    /** A root moved (its kind or inode): a watch follows its inode, so one may watch a folder no longer at its
     *  path, with no event on it: they are re-added (covering a target change made in the same call). */
    void onPresenceChanged(const std::vector<std::string> & moved, bool /*targetsChanged*/) override {
      this->retarget_(&moved);
    }

    /** Trees alone re-walk the changed walk units (rediffUnits_), the `moved` roots' too; files alone watch the added
     *  roots and members (retargetMembers_); files at a presence move, followSymlinks with trees alone and a mixed
     *  change re-add every watch. What changed after the drain, under paths both sets watch, comes from the diff. */
    void retarget_(const std::vector<std::string> * moved) {
      if (this->fd_ < 0) {
        return;
      }
      WatchBaseline old = this->takeBaseline();
      const std::vector<std::string> oldReal = std::move(this->rootReal_);
      this->refreshConfig_();
      std::vector<RawEvent> out;
      const bool mixed = this->mixedChange_(old);  // every target walked again, diffed by coverage
      if (moved == nullptr && !mixed && this->members_) {
        this->known_ = std::move(old.known);
        this->retargetMembers_(*old.roots, *old.members);
      } else if (!mixed && !this->members_ && !this->follow_) {
        this->known_ = std::move(old.known);
        this->resolveRootReal_();
        this->rediffUnits_(old.roots, oldReal, out, moved);
      } else {
        this->reArm_(nullptr);
        this->diffKept_(old, out);
      }
      this->ingestSoon_(out);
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
    static void handle_closed_(uv_handle_t * handle) {
      auto * self = static_cast<InotifyBackend *>(handle->data);
      self->w_->onHandleClosed(self);
    }

    /** The kernel queues an event before the syscall that caused it returns: reading
     *  the fd to EAGAIN now takes every change made before the call. */
    void requestBarrier(uint64_t seq) override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->drain_(out);
        this->ingestSoon_(out);
      }
      this->w_->barrierMet(seq);
    }

    /** The rule files no tree event reaches checked (checkRuleFiles_); a dangling link whose folder is still watched
     *  and that resolves now is watched, its files reported as created; one no longer a link there is forgotten. */
    void checkResolutions(bool /*barrier*/) override {
      this->checkRuleFiles_();
      std::vector<RawEvent> out;
      struct stat st;
      for (auto it = this->dangling_.begin(); it != this->dangling_.end();) {
        const std::string & link = *it;
        const size_t slash = watch_parent_folder_len(link);
        if (slash == 0 || (!this->dirToWd_.contains(link.substr(0, slash))) || !this->followedLink_(link)) {
          it = this->dangling_.erase(it);
        } else if (::stat(link.c_str(), &st) == 0) {
          const std::string path = link;
          it = this->dangling_.erase(it);
          this->addSubtree_(path, out);  // may note dangling links under it: a set insert keeps `it` valid
        } else {
          ++it;
        }
      }
      this->ingestSoon_(out);
    }

   private:
    static constexpr uint32_t WATCH_MASK = IN_CREATE | IN_DELETE | IN_MODIFY | IN_CLOSE_WRITE | IN_MOVED_FROM |
      IN_MOVED_TO | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF | IN_EXCL_UNLINK;

    static void poll_cb_(uv_poll_t * handle, int status, int) {
      auto * self = static_cast<InotifyBackend *>(handle->data);
      if (status < 0) {
        self->reportWatchFailure_(-status, "uv_poll", {});  // the fd can no longer be read: polling takes over
        self->w_->requestFallback();
        return;
      }
      std::vector<RawEvent> out;
      self->drain_(out);
      self->ingest_(out);
    }

    /** Read all queued inotify events (until EAGAIN) and classify them. */
    void drain_(std::vector<RawEvent> & out) {
      alignas(struct inotify_event) char buf[64 * 1024];
      for (;;) {
        const ssize_t n = ::read(this->fd_, buf, sizeof(buf));
        if (n <= 0) {
          break;  // EAGAIN / EWOULDBLOCK when the queue is drained
        }
        for (char * cursor = buf; cursor < buf + n;) {
          auto * event = reinterpret_cast<struct inotify_event *>(cursor);
          this->handleEvent_(event, out);
          cursor += sizeof(struct inotify_event) + event->len;
        }
      }
    }

    /** Each folder re-walked and watched again, diffed (removeSubtree_'s rewatch). */
    void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) override {
      for (const std::string & dir : dirs) {
        this->removeSubtree_(dir, out, true);
      }
    }

    void handleEvent_(const struct inotify_event * event, std::vector<RawEvent> & out) {
      if ((event->mask & IN_Q_OVERFLOW) != 0U) {
        this->reArm_(&out);  // dropped events: the re-baseline's diff recovers them
        return;
      }
      auto it = this->wdToDirs_.find(event->wd);
      if (it == this->wdToDirs_.end()) {
        return;  // stale wd (already removed)
      }
      if ((event->mask & IN_IGNORED) != 0U) {
        for (const std::string & dir : it->second) {
          this->dirToWd_.erase(dir);
        }
        this->wdToDirs_.erase(it);
        return;  // kernel dropped this watch (dir gone/unmounted)
      }
      if (it->second.size() == 1) {
        const std::string base = it->second[0];  // handling may erase the entry
        this->handlePathEvent_(base, event, out);
        return;
      }
      // One inode, one wd, every path reaching it: each gets the event; handling one may remove another.
      const std::vector<std::string> bases = it->second;
      for (const std::string & base : bases) {
        const auto watched = this->dirToWd_.find(base);
        if (watched != this->dirToWd_.end() && watched->second == event->wd) {
          this->handlePathEvent_(base, event, out);
        }
      }
    }

    void handlePathEvent_(const std::string & base, const struct inotify_event * event, std::vector<RawEvent> & out) {
      // The watched node itself vanished (e.g. the root was deleted/renamed): drop its watches, deletes for
      // what was under it (removeSubtree_).
      if ((event->mask & (IN_DELETE_SELF | IN_MOVE_SELF)) != 0U) {
        if (((event->mask & IN_MOVE_SELF) != 0U) && this->namesWatch_(base, event->wd)) {
          return;  // a move from a name the inode had before this path joined its watch
        }
        // Re-walked and diffed, not deleted: a followed link, and a watcher root (moved away and back, its files
        // unchanged: what is really gone is the diff's). `base` is the caller's copy.
        this->removeSubtree_(base, out, this->followedLink_(base) || this->isRoot_(base));
        this->w_->rootLost(base);
        return;
      }

      if (event->len == 0 && ((event->mask & IN_ATTRIB) != 0U)) {
        // A watched file lost a name (its link count): when its path names another file now (a hard-linked file
        // saved by a rename over this name, or removed), the path's watch moves there, as IN_DELETE_SELF would.
        const auto known = this->known_.find(base);
        if (known != this->known_.end() && !known->second.isDir && !this->namesWatch_(base, event->wd)) {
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

      const std::string path =
        ((event->len != 0U) && (event->name[0] != 0U)) ? watch_child_path(base, event->name) : base;
      this->gitEntryEvent_(path);

      const bool listed = this->isListedMember_(path);  // watched whatever the rules say
      const int ignoredAnyKind = listed ? 0 : this->entryIgnoredAnyKind_(path);  // the folder holding it is watched
      if (ignoredAnyKind > 0) {
        return;
      }

      // A symlink to a folder comes without IN_ISDIR: followed (a root always), made or moved in it is a folder now;
      // removed or moved out, one its path watched; any other event on it, a folder when one is known there.
      bool isDir = (event->mask & IN_ISDIR) != 0;
      if (!isDir && (this->follow_ || listed || this->isRoot_(path))) {
        struct stat st;
        if ((event->mask & (IN_CREATE | IN_MOVED_TO)) != 0U) {
          isDir = ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
        } else if ((event->mask & (IN_DELETE | IN_MOVED_FROM)) != 0U) {
          isDir = this->dirToWd_.contains(path);
        } else {
          const auto known = this->known_.find(path);
          isDir = known != this->known_.end() && known->second.isDir;
        }
      }
      if (ignoredAnyKind < 0 && this->entryIgnored_(path, isDir)) [[unlikely]] {
        return;
      }
      // With files listed too, the folder holding it may be a member's folder no tree reaches (inside an ignored
      // folder, behind a link not followed).
      if (!listed && this->members_ && !this->treeRoots_->empty() && !this->treeLists_(path)) {
        return;
      }
      // Made or moved in at a path already watched: another node replaced the watched one (a rename over it, which
      // sends no delete for it), or the same node a walk reached before this event.
      bool replaced = false;
      if ((event->mask & (IN_CREATE | IN_MOVED_TO)) != 0U) {
        const auto watched = this->dirToWd_.find(path);
        replaced = watched != this->dirToWd_.end() && !this->namesWatch_(path, watched->second);
      }
      if (isDir) {
        // A followed link or a watcher root is re-walked and diffed, as at IN_DELETE_SELF: only what changed.
        if ((event->mask & (IN_CREATE | IN_MOVED_TO)) != 0U) {
          const bool rewatch = replaced && (this->followedLink_(path) || this->isRoot_(path));
          if (replaced) {
            this->removeSubtree_(path, out, rewatch);
          }
          if (!rewatch) {
            this->addSubtree_(path, out);  // watch + creates for the files within not known yet
          }
        } else if ((event->mask & (IN_DELETE | IN_MOVED_FROM)) != 0U) {
          this->removeSubtree_(path, out, this->followedLink_(path) || this->isRoot_(path));
        }
        return;
      }
      // A followed link to a file made, re-pointed or removed: its watch (on the target) moves with it. Removed, the
      // name's watch only goes: a link made there since comes as its own create, queued after this event.
      if (((event->mask & (IN_DELETE | IN_MOVED_FROM)) != 0U) && !this->isRoot_(path)) {
        this->unwatchPath_(path);
      } else if (((event->mask & (IN_CREATE | IN_MOVED_TO)) != 0U) && !this->isRoot_(path)) {
        if (replaced) {
          this->removeSubtree_(path, out);  // what the replaced node held goes (a followed link's folder)
        }
        if (this->followedLink_(path)) {
          this->watchLink_(path);
        }
      }
      this->classifyFile_(path, out);  // file event: re-stat + create/update/delete
    }

    /** Whether `path` still names the inode `watchDesc` watches, by the kernel's identity: adding a watch for an inode
     *  already watched returns its wd (IN_MASK_ADD with the same mask changes nothing). */
    bool namesWatch_(const std::string & path, int watchDesc) {
      const int now = ::inotify_add_watch(this->fd_, path.c_str(), WATCH_MASK | IN_MASK_ADD);
      if (now >= 0 && now != watchDesc && (!this->wdToDirs_.contains(now))) {
        ::inotify_rm_watch(this->fd_, now);  // made by this check, on another inode
      }
      return now == watchDesc;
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
        std::erase(list, path);
        if (list.empty()) {
          ::inotify_rm_watch(this->fd_, it->second);
          this->wdToDirs_.erase(paths);
        }
      }
      this->dirToWd_.erase(it);
    }

    /** A followed link to a file: watched through its own path (inotify_add_watch follows it: the target's inode
     *  reports its writes there), or kept for checkResolutions when its target is missing. */
    void watchLink_(const std::string & link) {
      struct stat st;
      if (::stat(link.c_str(), &st) == 0) {
        this->watchPath_(link);
      } else {
        this->noteDangling_(link);
      }
    }

    /** Files mode: a member read into `out` as poll_stat_member reads it, one lstat when it is no link; a member
     *  link (not a root) watched through its path, or noted dangling. */
    void watchAndStatMember_(const std::string & member, std::unordered_map<std::string, FileMeta> & out) {
      struct stat st;
      if (::lstat(member.c_str(), &st) != 0) {
        return;
      }
      FileMeta meta;
      if (!S_ISLNK(st.st_mode)) {
        if (poll_member_meta(st, this->directories_, meta)) {
          out[member] = meta;
        }
        return;
      }
      if (!this->isRoot_(member)) {
        this->watchLink_(member);
      }
      if (poll_stat_member(member, this->directories_, meta)) {
        out[member] = meta;
      }
    }

    /** Files mode: the watches reArm_ would hold for the new targets (each root, each member link), only the added
     *  ones made and the rest dropped; added members stat'd silently, removed ones forgotten (rediffMembers_). */
    void retargetMembers_(
      const std::vector<std::string> & oldRoots, const std::unordered_set<std::string> & oldMembers
    ) {
      std::vector<std::string> stale;  // a removed root or member link, or a folder an event's walk watched
      for (const auto & kv : this->dirToWd_) {
        if (!this->isRoot_(kv.first) && !(this->isListedMember_(kv.first) && this->followedLink_(kv.first))) {
          stale.push_back(kv.first);
        }
      }
      for (const std::string & path : stale) {
        this->unwatchPath_(path);
      }
      for (const auto & root : *this->roots_) {
        if (!std::ranges::binary_search(oldRoots, root)) {
          this->watchPath_(root);
        }
      }
      for (const auto & member : oldMembers) {
        if (!this->members_->contains(member)) {
          this->dangling_.erase(member);
        }
      }
      for (const auto & member : *this->members_) {
        if ((!oldMembers.contains(member)) && (!this->dirToWd_.contains(member)) && this->followedLink_(member)) {
          this->watchLink_(member);
        }
      }
      this->rediffMembers_(oldMembers);
    }

    /** inotify_add_watch on `path`; record the wd↔path mapping. */
    void watchPath_(const std::string & path) {
      if (this->atLimit_ || (this->dirToWd_.contains(path))) {
        return;  // past the limit the walk goes on unwatched: the poll taking over starts from its baseline
      }
      const int watchDesc = ::inotify_add_watch(this->fd_, path.c_str(), WATCH_MASK);
      if (watchDesc < 0) {
        if (this->reportWatchFailure_(errno, "inotify_add_watch", path)) {  // ENOSPC: fs.inotify.max_user_watches
          this->atLimit_ = true;
          this->w_->requestFallback();
        }
        return;
      }
      this->wdToDirs_[watchDesc].push_back(path);  // a second path to one inode gets the same wd
      this->dirToWd_[path] = watchDesc;
    }

    /** Watch `path` (dir or file root), every directory under it and each followed link to a file, invoking
     *  `onDir(dir)` and `onFile(child, meta)` per node; `meta` is read after the watch covering the node exists.
     *  Iterative (explicit stack) so a deep tree can't overflow the loop thread's stack.
     *
     *  `shallow` (a member's folder outside the trees) stops the walk at `path`'s direct entries:
     *  inotify needs one watch descriptor per directory, so descending would spend
     *  the user's `max_user_watches` on subtrees holding no member — the fast path
     *  to ELIMIT when a member sits near the top of a big tree. A non-recursive
     *  watch still reports the members (direct children) and `IN_DELETE_SELF`
     *  still covers `path` itself. */
    template <typename OnDir, typename OnFile>
    // each is called once per entry: forwarding would move it on the first call
    // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
    void walkSubtree_(const std::string & path, bool shallow, OnDir && onDir, OnFile && onFile) {
      // The walk every backend shares: a file under every path reaching it, a folder on its own path skipped.
      const bool isRoot = this->isRoot_(path);
      WalkLinks links;
      size_t linksSeen = 0;
      const bool listsMembers = this->members_ && !shallow;
      std::unordered_set<std::string> reachedMembers;  // with files listed: those the rules let the walk meet
      WatchWalkScope scope = this->treeRoots_ ? watch_walk_scope(*this->treeRoots_, path) : WatchWalkScope();
      scope.stop = &this->walksStopped_;  // ends at cancelWalks
      watch_scan_root_each(
        path,
        this->ignoreOrEmpty(),
        this->follow_,
        [&](const std::string & abs, const FileMeta & meta) {
          if (meta.link && this->members_ && this->members_->contains(abs)) [[unlikely]] {
            return;  // a listed link is followed: read as a member, below or by its own folder's walk
          }
          if (listsMembers && this->members_->contains(abs)) {
            reachedMembers.insert(abs);
          }
          if (!meta.isDir) {
            // A file root, or a followed link to a file (the walk adds it to `links` right before this call), has no
            // folder watch reporting it: its meta is read once its own watch exists, so a write in between is an event.
            const bool own = abs == path || (links.size() != linksSeen && links.back().path == abs);
            linksSeen = links.size();
            if (!own) {
              onFile(abs, meta);
              return;
            }
            this->watchPath_(abs);
            FileMeta now;
            if (this->statWatchedFile_(abs, now)) {
              onFile(abs, now);
            } else if (abs != path) {
              this->noteDangling_(abs);  // its target went after the listing: checked with the roots until it is back
            }
          } else if (abs == path || !shallow) {
            this->watchPath_(abs);
            onDir(abs);
          } else {
            onDir(abs);  // files mode: listed, not watched: it may be a member folder
          }
        },
        true,
        scope,
        shallow,
        this->follow_ ? &links : nullptr,
        !isRoot
      );
      if (listsMembers && !this->walksStopped_.load(std::memory_order_relaxed)) {
        // A listed file under `path` the rules hid from the walk is read as reArm_ reads it, so every walk keeps it.
        std::unordered_map<std::string, FileMeta> listed;
        for (const std::string & member : *this->members_) {
          // a listed member under the folder walked
          // NOLINTNEXTLINE(readability-suspicious-call-argument)
          if (member != path && watch_root_covers(path, member) && !reachedMembers.contains(member)) {
            this->watchAndStatMember_(member, listed);
          }
        }
        for (const auto & kv : listed) {
          onFile(kv.first, kv.second);
        }
      }
      for (const WalkLink & link : links) {
        if (link.ino == 0) {
          this->noteDangling_(link.path);  // a missing root is presence's: a root's own walk lists no start link
        }
      }
      if (!this->follow_ && !isRoot && this->followedLink_(path)) {
        this->watchLink_(path);  // files mode: a listed member re-walked (a link: followed, as the caller named it)
      }
    }

    /** Watch `path` and emit creates for every file (and dir, when opted in) discovered. */
    void addSubtree_(const std::string & path, std::vector<RawEvent> & out) {
      const bool shallow = this->members_ && !this->treeWalks_(path);  // a member's folder: its members only
      this->walkSubtree_(
        path,
        shallow,
        [&](const std::string & dir) {
          if (this->directories_ && (!shallow || this->isListedMember_(dir))) {
            watch_classify_dir(this->known_, dir, this->follow_ || dir == path, out);  // a walk's start is followed
          }
        },
        [&](const std::string & found, const FileMeta & meta) {
          if (!shallow) {
            this->classifyRead_(found, true, meta, out);
          } else if (this->isListedMember_(found)) {
            FileMeta listed = meta;
            listed.listedOnly = true;  // no tree walks a member's folder: read as a listed file's stat is
            this->classifyRead_(found, true, listed, out);
          }
        }
      );
    }

    /** A directory disappeared: emit deletes for known files (and dirs) under it and drop its watches. A
     *  watcher root below it is its own walk, which dir's may not reach (a link root): it is watched again
     *  instead, reporting only what changed; so is `dir` itself when `rewatch`. */
    void removeSubtree_(const std::string & dir, std::vector<RawEvent> & out, bool rewatch = false) {
      const std::string prefix = watch_below_prefix(dir);
      std::vector<std::string> below = this->rootsUnder_(prefix);
      if (rewatch) {
        below.push_back(dir);  // walked last, after the roots below it
      }
      std::unordered_map<std::string, FileMeta> before;
      for (auto it = this->known_.begin(); it != this->known_.end();) {
        const std::string & knownPath = it->first;
        if (knownPath != dir && !knownPath.starts_with(prefix)) {
          ++it;
        } else if (std::ranges::any_of(below, [&knownPath](const std::string & root) {
                     return watch_root_covers(root, knownPath);
                   })) {
          before.insert(this->known_.extract(it++));
        } else {
          out.push_back(RawEvent{.path = knownPath, .type = WatchEventType::Delete, .isDir = it->second.isDir});
          it = this->known_.erase(it);
        }
      }
      for (auto it = this->dirToWd_.begin(); it != this->dirToWd_.end();) {
        if (it->first == dir || it->first.starts_with(prefix)) {
          const auto paths = this->wdToDirs_.find(it->second);
          if (paths != this->wdToDirs_.end()) {
            auto & list = paths->second;
            std::erase(list, it->first);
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
      RootsSeen seen;
      for (const auto & root : below) {
        this->silentWalk_(root, fresh);
        if (!this->dirToWd_.contains(root)) {
          this->w_->rootLost(root);  // gone now: back before the next presence check, it is still watched again
          this->rootMissing_(root, seen);
        }
      }
      watch_diff_keeping(before, fresh, out, [&](const std::string & path, const FileMeta & meta) {
        if (!this->rootGone_(path, meta.isDir, &seen)) {
          return false;
        }
        this->known_.emplace(path, meta);  // the root check's: its root does not resolve
        return true;
      });
      this->known_.merge(fresh);
    }

    /** Rebuild all watches + the known-file baseline from the current config.
     *  If `out` is non-null, diff the fresh baseline against the old one and emit. */
    void reArm_(std::vector<RawEvent> * out) {
      this->refreshConfig_();

      // An overflow's re-arm (`out`) keeps the watches while the walk re-adds them (an inode watched gets its wd
      // back, queueing nothing), then removes those it did not reach: removing all first queues an IN_IGNORED per
      // watch, overflowing the queue again, for ever. Start and a retarget remove first: two trees' watches together
      // could pass the user's watch limit, and their own flood's overflow re-arms through the keeping path.
      std::unordered_map<int, std::vector<std::string>> before;
      before.swap(this->wdToDirs_);
      if (out == nullptr) {
        for (const auto & kv : before) {
          ::inotify_rm_watch(this->fd_, kv.first);
        }
        before.clear();
      }
      this->dirToWd_.clear();
      this->dangling_.clear();
      this->resolveRootReal_();

      std::unordered_map<std::string, FileMeta> fresh;
      for (const auto & root : *this->treeRoots_) {
        this->silentWalk_(root, fresh);
      }
      if (this->members_) {
        for (const auto & root : *this->roots_) {
          if (!std::binary_search(this->treeRoots_->begin(), this->treeRoots_->end(), root)) {
            this->watchPath_(root);  // a member's folder: its own watch reports its members
          }
        }
        for (const std::string & member : *this->members_) {
          if (!fresh.contains(member)) {  // one a tree walk mapped keeps the walk's meta
            this->watchAndStatMember_(member, fresh);
          }
        }
      }
      for (const auto & kv : before) {
        if (!this->wdToDirs_.contains(kv.first)) {
          ::inotify_rm_watch(this->fd_, kv.first);
        }
      }

      if (out != nullptr) {
        RootsSeen seen;
        std::vector<std::pair<std::string, FileMeta>> kept;  // what a root not resolving held: the root check's
        watch_diff_keeping(this->known_, fresh, *out, [&](const std::string & path, const FileMeta & meta) {
          if (!this->rootGone_(path, meta.isDir, &seen)) {
            return false;
          }
          kept.emplace_back(path, meta);
          return true;
        });
        for (auto & entry : kept) {
          fresh.insert(std::move(entry));
        }
      }
      this->known_ = std::move(fresh);
    }

    /** Every watch under an outer prefix dropped; its known_ entries rediffUnits_ already took. */
    void unwatchUnder_(const std::vector<std::string> & outer) override {
      std::vector<std::string> under;
      for (const auto & kv : this->dirToWd_) {
        if (unit_covering_(outer, kv.first) != nullptr) {
          under.push_back(kv.first);
        }
      }
      for (const std::string & path : under) {
        this->unwatchPath_(path);
      }
    }

    /** A walk unit's (or a reached folder's) folders watched, its files into `fresh`. */
    void watchScan_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) override {
      this->silentWalk_(path, fresh);
    }

    /** Add watches under `path` and record its files (in files mode its members) into `fresh` — no events emitted. */
    void silentWalk_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) {
      if (this->walksStopped_.load(std::memory_order_relaxed)) [[unlikely]] {
        return;  // the watcher is closing (cancelWalks): nothing it gathers is delivered
      }
      if (this->members_ && !this->treeWalks_(path)) {
        // Files mode, as reArm_: a root's folder (or a listed member link) watched, each member in it read and its
        // links watched by watchAndStatMember_; a member's folder is always a root, walked on its own.
        if (!this->isRoot_(path) && this->followedLink_(path)) {
          this->watchLink_(path);
        } else {
          this->watchPath_(path);
        }
        FileMeta meta;
        if ((this->members_->contains(path)) && poll_stat_member(path, this->directories_, meta)) {
          fresh.emplace(path, meta);
        }
        if (DIR * dirStream = ::opendir(path.c_str())) {
          std::string child = watch_below_prefix(path);
          const size_t prefix = child.size();
          while (const struct dirent * entry = ::readdir(dirStream)) {
            child.resize(prefix);
            child += entry->d_name;
            if (this->members_->contains(child)) {
              this->watchAndStatMember_(child, fresh);
            }
          }
          ::closedir(dirStream);
        }
        return;
      }
      this->walkSubtree_(
        path,
        false,
        [&](const std::string & dir) {
          if (this->directories_) {
            FileMeta dirMeta;
            if (poll_stat_dir(dir.c_str(), dirMeta, this->follow_ || dir == path)) {  // a walk's start is followed
              fresh.emplace(dir, dirMeta);  // baseline the dir so it isn't a spurious create
            }
          }
        },
        [&](const std::string & found, const FileMeta & meta) {
          fresh.emplace(found, meta);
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
