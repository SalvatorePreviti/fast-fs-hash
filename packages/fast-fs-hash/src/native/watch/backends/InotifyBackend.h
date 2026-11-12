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
      this->reArm_(nullptr);  // silent baseline: the watches' events queue in fd_ until started()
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

    void onTargetsChanged() override { this->retarget_(false); }

    void onMembersChanged() override { this->retarget_(false); }

    /** A root moved (its kind or inode): a watch follows its inode, so one may watch a folder no longer at its
     *  path, with no event on it: every watch is re-added (covering a target change made in the same call). */
    void onPresenceChanged(const std::vector<std::string> & /*moved*/, bool /*targetsChanged*/) override {
      this->retarget_(true);
    }

    /** Trees alone re-walk the changed walk units (rediffUnits_), files alone watch the added roots and members
     *  (retargetMembers_); `everything`, followSymlinks with trees alone and a change mixing the kinds re-add every
     *  watch. What changed after the drain, under paths both sets watch, comes from the diff. */
    void retarget_(bool everything) {
      if (this->fd_ < 0) {
        return;
      }
      WatchBaseline old = this->takeBaseline();
      std::vector<std::string> oldReal = std::move(this->rootReal_);
      this->refreshConfig_();
      std::vector<RawEvent> out;
      const bool mixed = this->mixedChange_(old);  // every target walked again, diffed by coverage
      if (!everything && !mixed && this->members_) {
        this->known_ = std::move(old.known);
        this->retargetMembers_(*old.roots, *old.members);
      } else if (!everything && !mixed && !this->follow_) {
        this->known_ = std::move(old.known);
        this->resolveRootReal_();
        this->rediffUnits_(old.roots, oldReal, out);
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
      this->ingestSoon_(out);
    }

   private:
    static constexpr uint32_t WATCH_MASK = IN_CREATE | IN_DELETE | IN_MODIFY | IN_CLOSE_WRITE | IN_MOVED_FROM |
      IN_MOVED_TO | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF | IN_EXCL_UNLINK;

    static void poll_cb_(uv_poll_t * h, int status, int) {
      auto * self = static_cast<InotifyBackend *>(h->data);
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
        for (char * p = buf; p < buf + n;) {
          auto * e = reinterpret_cast<struct inotify_event *>(p);
          this->handleEvent_(e, out);
          p += sizeof(struct inotify_event) + e->len;
        }
      }
    }

    /** Each folder re-walked and watched again, diffed (removeSubtree_'s rewatch). */
    void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) override {
      for (const std::string & dir : dirs) {
        this->removeSubtree_(dir, out, true);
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
      this->gitEntryEvent_(path);

      const bool listed = this->isListedMember_(path);  // watched whatever the rules say
      const int ignoredAnyKind = listed ? 0 : this->entryIgnoredAnyKind_(path);  // the folder holding it is watched
      if (ignoredAnyKind > 0) {
        return;
      }

      // A symlink to a folder comes without IN_ISDIR: followed (a root always), made or moved in it is a folder now;
      // removed or moved out, one its path watched; any other event on it, a folder when one is known there.
      bool isDir = (e->mask & IN_ISDIR) != 0;
      if (!isDir && (this->follow_ || listed || this->isRoot_(path))) {
        struct stat st;
        if (e->mask & (IN_CREATE | IN_MOVED_TO)) {
          isDir = ::stat(path.c_str(), &st) == 0 && S_ISDIR(st.st_mode);
        } else if (e->mask & (IN_DELETE | IN_MOVED_FROM)) {
          isDir = this->dirToWd_.count(path) != 0;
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
      if (e->mask & (IN_CREATE | IN_MOVED_TO)) {
        const auto watched = this->dirToWd_.find(path);
        replaced = watched != this->dirToWd_.end() && !this->namesWatch_(path, watched->second);
      }
      if (isDir) {
        // A followed link or a watcher root is re-walked and diffed, as at IN_DELETE_SELF: only what changed.
        if (e->mask & (IN_CREATE | IN_MOVED_TO)) {
          const bool rewatch = replaced && (this->followedLink_(path) || this->isRoot_(path));
          if (replaced) {
            this->removeSubtree_(path, out, rewatch);
          }
          if (!rewatch) {
            this->addSubtree_(path, out);  // watch + creates for the files within not known yet
          }
        } else if (e->mask & (IN_DELETE | IN_MOVED_FROM)) {
          this->removeSubtree_(path, out, this->followedLink_(path) || this->isRoot_(path));
        }
        return;
      }
      // A followed link to a file made, re-pointed or removed: its watch (on the target) moves with it. Removed, the
      // name's watch only goes: a link made there since comes as its own create, queued after this event.
      if ((e->mask & (IN_DELETE | IN_MOVED_FROM)) && !this->isRoot_(path)) {
        this->unwatchPath_(path);
      } else if ((e->mask & (IN_CREATE | IN_MOVED_TO)) && !this->isRoot_(path)) {
        if (replaced) {
          this->removeSubtree_(path, out);  // what the replaced node held goes (a followed link's folder)
        }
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
      for (const auto & r : *this->roots_) {
        if (!std::binary_search(oldRoots.begin(), oldRoots.end(), r)) {
          this->watchPath_(r);
        }
      }
      for (const auto & m : oldMembers) {
        if (!this->members_->count(m)) {
          this->dangling_.erase(m);
        }
      }
      for (const auto & m : *this->members_) {
        if (!oldMembers.count(m) && !this->dirToWd_.count(m) && this->followedLink_(m)) {
          this->watchLink_(m);
        }
      }
      this->rediffMembers_(oldMembers);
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
    void walkSubtree_(const std::string & path, bool shallow, OnDir && onDir, OnFile && onFile) {
      // The walk every backend shares: a file under every path reaching it, a folder on its own path skipped.
      const bool isRoot = this->isRoot_(path);
      WalkLinks links;
      size_t linksSeen = 0;
      const bool listsMembers = this->members_ && !shallow;
      std::unordered_set<std::string> reachedMembers;  // with files listed: those the rules let the walk meet
      watch_scan_root_each(
        path,
        this->ignoreOrEmpty(),
        this->follow_,
        [&](const std::string & abs, const FileMeta & m) {
          if (listsMembers && this->members_->count(abs)) {
            reachedMembers.insert(abs);
          }
          if (!m.isDir) {
            // A file root, or a followed link to a file (the walk adds it to `links` right before this call), has no
            // folder watch reporting it: its meta is read once its own watch exists, so a write in between is an event.
            const bool own = abs == path || (links.size() != linksSeen && links.back().path == abs);
            linksSeen = links.size();
            if (!own) {
              onFile(abs, m);
              return;
            }
            this->watchPath_(abs);
            FileMeta now;
            if (this->statWatchedFile_(abs, now)) {
              onFile(abs, now);
            }
          } else if (abs == path || !shallow) {
            this->watchPath_(abs);
            onDir(abs);
          } else {
            onDir(abs);  // files mode: listed, not watched: it may be a member folder
          }
        },
        true,
        this->treeRoots_ ? watch_walk_scope(*this->treeRoots_, path) : WatchWalkScope(),
        shallow,
        this->follow_ ? &links : nullptr,
        !isRoot
      );
      if (listsMembers) {
        // A listed file under `path` the rules hid from the walk is read as reArm_ reads it, so every walk keeps it.
        std::unordered_map<std::string, FileMeta> listed;
        for (const std::string & member : *this->members_) {
          if (member != path && watch_root_covers(path, member) && !reachedMembers.count(member)) {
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
        [&](const std::string & p, const FileMeta & meta) {
          if (!shallow || this->isListedMember_(p)) {  // as classifyFile_, from the walk's stat
            watch_classify_meta(this->known_, p, true, meta, out);
          }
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

      // An overflow's re-arm (`out`) keeps the watches while the walk re-adds them (an inode watched gets its wd
      // back, queueing nothing), then removes those it did not reach: removing all first queues an IN_IGNORED per
      // watch, overflowing the queue again, for ever. Start and a retarget remove first: two trees' watches together
      // could pass the user's watch limit, and their own flood's overflow re-arms through the keeping path.
      std::unordered_map<int, std::vector<std::string>> before;
      before.swap(this->wdToDirs_);
      if (!out) {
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
          if (!fresh.count(member)) {  // one a tree walk mapped keeps the walk's meta
            this->watchAndStatMember_(member, fresh);
          }
        }
      }
      for (const auto & kv : before) {
        if (!this->wdToDirs_.count(kv.first)) {
          ::inotify_rm_watch(this->fd_, kv.first);
        }
      }

      if (out) {
        watch_diff(this->known_, fresh, *out);
      }
      this->known_ = std::move(fresh);
    }

    /** Every watch under an outer prefix dropped; its known_ entries rediffUnits_ already took. */
    void unwatchUnder_(const std::vector<std::string> & outer) override {
      std::vector<std::string> under;
      for (const auto & kv : this->dirToWd_) {
        if (unit_covering_(outer, kv.first)) {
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
      if (this->members_ && !this->treeWalks_(path)) {
        // Files mode, as reArm_: a root's folder (or a listed member link) watched, each member in it read and its
        // links watched by watchAndStatMember_; a member's folder is always a root, walked on its own.
        if (!this->isRoot_(path) && this->followedLink_(path)) {
          this->watchLink_(path);
        } else {
          this->watchPath_(path);
        }
        FileMeta m;
        if (this->members_->count(path) && poll_stat_member(path, this->directories_, m)) {
          fresh.emplace(path, m);
        }
        if (DIR * d = ::opendir(path.c_str())) {
          std::string child = path + "/";
          const size_t prefix = child.size();
          while (const struct dirent * de = ::readdir(d)) {
            child.resize(prefix);
            child += de->d_name;
            if (this->members_->count(child)) {
              this->watchAndStatMember_(child, fresh);
            }
          }
          ::closedir(d);
        }
        return;
      }
      this->walkSubtree_(
        path,
        false,
        [&](const std::string & dir) {
          if (this->directories_) {
            FileMeta dm;
            if (poll_stat_dir(dir.c_str(), dm, this->follow_ || dir == path)) {  // a walk's start is followed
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
