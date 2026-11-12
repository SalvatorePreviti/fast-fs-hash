#ifndef _FAST_FS_HASH_WATCH_KQUEUE_BACKEND_H
#define _FAST_FS_HASH_WATCH_KQUEUE_BACKEND_H

/**
 * kqueue backend: the default on FreeBSD, OpenBSD and DragonFly; an opt-in on macOS
 * (`backend: "kqueue"`), where FSEvents is the default.
 *
 * kqueue's EVFILT_VNODE needs an open fd per watched node, so we open one for
 * every directory *and* every file under the roots — a directory's NOTE_WRITE
 * only fires on entry add/remove, never on a child's content change, so files
 * must be watched individually. The kqueue fd is attached to the libuv loop via
 * `uv_poll_t`; events are collected and delivered **on the loop thread**.
 *
 * A directory NOTE_WRITE triggers a re-scan of that directory (diff entries →
 * open/close fds, emit create/delete). A file NOTE_WRITE/EXTEND/ATTRIB re-stats
 * and emits a meta-gated update. NOTE_DELETE/RENAME/REVOKE closes the fd and
 * emits a delete (recursively for directories; a watcher root below one is re-added and diffed, and so is a
 * followed link whose target went away). A followed link with no target has no node: checkResolutions
 * watches it once it resolves.
 */

// NetBSD is intentionally excluded: its `struct kevent::udata` is `intptr_t`
// (not `void *`), which the EV_SET below would not accept — it routes to poll.
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__DragonFly__)

#  include "SnapshotBackendBase.h"  // known_, diffKept_; poll_stat_file / poll_meta_from_stat_ via PollBackend

#  include <sys/event.h>
#  include <sys/stat.h>
#  include <sys/time.h>
#  include <sys/types.h>

#  include <dirent.h>
#  include <fcntl.h>
#  include <unistd.h>

#  include <algorithm>
#  include <atomic>
#  include <map>
#  include <set>
#  include <unordered_map>
#  include <unordered_set>
#  include <vector>

namespace fast_fs_hash {

  // O_NONBLOCK: a FIFO swapped in since the listing opens at once (its fstat skips it, closing it: a writer waiting
  // on it meanwhile sees its reader gone) instead of hanging the loop until a writer comes.
#  ifdef O_EVTONLY
  static constexpr int KQUEUE_OPEN_FLAGS = O_EVTONLY | O_CLOEXEC | O_NONBLOCK;  // macOS: never blocks an unmount
#  else
  static constexpr int KQUEUE_OPEN_FLAGS = O_RDONLY | O_CLOEXEC | O_NONBLOCK;
#  endif

  class KqueueBackend final : public SnapshotBackendBase {
   public:
    explicit KqueueBackend(Watcher * w) noexcept : SnapshotBackendBase(w) {}

    ~KqueueBackend() override {
      this->removeAll_();
      if (this->kq_ >= 0) {
        ::close(this->kq_);
        this->kq_ = -1;
      }
    }

    void start() override {
      this->kq_ = ::kqueue();
      if (this->kq_ < 0) {
        this->reportWatchFailure_(errno, "kqueue", {});  // any cause leaves nothing to watch with: polling takes over
        this->refreshConfig_();
        this->baselineKnown_();  // the poll taking over starts from it
        this->w_->requestFallback();
        return;
      }
      this->arm_(nullptr);  // silent baseline: the nodes' events queue in kq_ until started()
    }

    void started() override {
      if (this->kq_ < 0) {
        return;
      }
      uv_poll_init(this->w_->loop(), &this->poll_, this->kq_);
      this->poll_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->poll_));  // keepalive is the core's deliverAsync_
      uv_poll_start(&this->poll_, UV_READABLE, poll_cb_);
      this->polling_ = true;
    }

    /** Events for the old watches, read before they close, judged by the old targets. */
    void drainForTargetChange() override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->drain_(out);
        this->ingestSoon_(out);
      }
    }

    void onTargetsChanged() override { this->retarget_(false); }

    /** A root moved (its kind or inode): its nodes may watch a folder no longer at its path, with no event
     *  on them, so every node is re-opened (covering a target change made in the same call). */
    void onPresenceChanged(const std::vector<std::string> & /*moved*/, bool /*targetsChanged*/) override {
      this->retarget_(true);
    }

    /** Trees alone re-open only the walk units that changed (rediffUnits_), files alone only the members and roots
     *  that changed (retargetMembers_); `everything`, followSymlinks with trees alone and a change mixing the kinds
     *  (mixedChange_) re-open every node. What changed meanwhile, under paths both sets watch, is diffed. */
    void retarget_(bool everything) {
      if (this->kq_ < 0) {
        return;
      }
      WatchBaseline old = this->takeBaseline();
      std::vector<std::string> oldReal = std::move(this->rootReal_);
      this->refreshConfig_();
      std::vector<RawEvent> out;
      const bool mixed = this->mixedChange_(old);  // every target opened again, diffed by coverage
      if (!everything && !mixed && this->members_) {
        this->known_ = std::move(old.known);
        this->retargetMembers_(*old.roots, *old.members);
      } else if (!everything && !mixed && !this->follow_) {
        this->known_ = std::move(old.known);
        this->resolveRootReal_();
        this->rediffUnits_(old.roots, oldReal, out);
      } else {
        this->arm_(nullptr);
        this->diffKept_(old, out);
      }
      this->ingestSoon_(out);
    }

    /** Files mode holds an fd per member: a member change is a target change. */
    void onMembersChanged() override { this->onTargetsChanged(); }

    bool beginStop() override {
      if (this->polling_) {
        uv_poll_stop(&this->poll_);
        this->polling_ = false;
      }
      return true;  // synchronous; fds closed in the destructor after the poll handle closes
    }

    int handleCount() const override { return this->kq_ >= 0 ? 1 : 0; }

    void closeHandles() override {
      if (this->kq_ >= 0) {
        uv_close(reinterpret_cast<uv_handle_t *>(&this->poll_), handle_closed_);
      }
    }

    /** Close cb for `poll_` (`.data` == this backend); recovers the Watcher. */
    static void handle_closed_(uv_handle_t * h) {
      auto * b = static_cast<KqueueBackend *>(h->data);
      b->w_->onHandleClosed(b);
    }

    /** kevent reports a vnode change before the syscall that caused it returns: a
     *  zero-timeout drain now takes every change made before the call. */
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
        if (slash == std::string::npos || !this->byPath_.count(link.substr(0, slash)) || !this->followedLink_(link)) {
          it = this->dangling_.erase(it);
        } else if (::stat(link.c_str(), &st) == 0) {
          const std::string path = link;
          it = this->dangling_.erase(it);
          this->add_(path, &out, this->known_);  // may note dangling links under it: a set insert keeps `it` valid
        } else {
          ++it;
        }
      }
      this->ingestSoon_(out);
    }

   private:
    struct KNode;

    /** One watched file or folder, (dev, ino), with the one fd and kevent every path reaching it shares. */
    struct KVnode {
      int fd;
      uintptr_t gen;  // its kevent's udata: tells its events from a closed vnode's with the same fd
      std::pair<uint64_t, uint64_t> id;
      std::vector<KNode *> nodes;  // the paths watching it, at least one
    };

    struct KNode {
      std::string path;
      KVnode * vn;
      bool isDir;
      std::unordered_set<std::string> children;  // dirs only: direct child paths, for O(children) rescan
      std::pair<uint64_t, uint64_t> dirId;  // (dev, ino): its vnode's, for the cycle guard and a folder moved in
    };

    static constexpr uint32_t VNODE_FFLAGS =
      NOTE_DELETE | NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME | NOTE_REVOKE | NOTE_LINK;

    static void poll_cb_(uv_poll_t * h, int status, int) {
      auto * self = static_cast<KqueueBackend *>(h->data);
      if (status < 0) {
        self->reportWatchFailure_(-status, "uv_poll", {});  // the fd can no longer be read: polling takes over
        self->w_->requestFallback();
        return;
      }
      std::vector<RawEvent> out;
      self->drain_(out);
      self->ingest_(out);
    }

    void drain_(std::vector<RawEvent> & out) {
      struct kevent evs[64];
      struct timespec zero{0, 0};
      for (;;) {
        const int n = ::kevent(this->kq_, nullptr, 0, evs, 64, &zero);
        if (n <= 0) {
          break;
        }
        for (int i = 0; i < n; ++i) {
          this->handleEvent_(evs[i], out);
        }
        if (n < 64) {
          break;
        }
      }
    }

    /** Each folder's nodes closed and opened again under the new rules, diffed (removeSubtree_'s rewatch). */
    void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) override {
      for (const std::string & dir : dirs) {
        this->removeSubtree_(dir, out, true);
      }
    }

    void handleEvent_(const struct kevent & ev, std::vector<RawEvent> & out) {
      // Dispatch by fd: one kevent() batch can carry a dir's NOTE_WRITE (whose rescan frees and
      // opens nodes) and a freed node's event; udata is a generation, never a pointer.
      const auto vnodeOf = [this, &ev]() -> KVnode * {
        const auto it = this->byFd_.find(static_cast<int>(ev.ident));
        // Gone: closed earlier in this same drain, or its fd number reused by a vnode opened since.
        return it != this->byFd_.end() && reinterpret_cast<uintptr_t>(ev.udata) == it->second->gen ? it->second
                                                                                                   : nullptr;
      };
      KVnode * vn = vnodeOf();
      if (!vn) {
        return;
      }
      if (vn->nodes.size() == 1) {
        this->handleNodeEvent_(vn->nodes[0], ev.fflags, out);
        return;
      }
      // Each path reaching it gets the event; handling one may remove or re-point another, or the vnode itself.
      std::vector<std::string> paths;
      paths.reserve(vn->nodes.size());
      for (const KNode * node : vn->nodes) {
        paths.push_back(node->path);
      }
      for (const std::string & path : paths) {
        const auto node = this->byPath_.find(path);
        if (node != this->byPath_.end() && (vn = vnodeOf()) != nullptr && node->second->vn == vn) {
          this->handleNodeEvent_(node->second, ev.fflags, out);
        }
      }
    }

    void handleNodeEvent_(KNode * node, uint32_t ff, std::vector<RawEvent> & out) {
      if ((ff & (NOTE_DELETE | NOTE_RENAME)) && !(ff & NOTE_REVOKE) && this->namesVnode_(node)) {
        ff &=
          ~static_cast<uint32_t>(NOTE_DELETE | NOTE_RENAME);  // about a name the object had before this path joined it
      }
      if (ff & (NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE)) {
        const std::string gone = node->path;  // the node is freed below
        // Re-added and diffed, not deleted: a followed link (a file node too: an atomic save of its target) and a
        // watcher root (moved away and back, its files unchanged: what is really gone is the diff's).
        const bool rewatch = this->followedLink_(gone) || this->isRoot_(gone);
        if (node->isDir || rewatch) {
          this->removeSubtree_(gone, out, rewatch);
        } else {
          this->remove_(node, out, true);
        }
        this->w_->rootLost(gone);
        return;
      }
      if (node->isDir) {
        if (ff & (NOTE_WRITE | NOTE_LINK)) {
          this->rescanDir_(node, out);
        }
      } else if (ff & (NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB)) {
        this->classifyFileNode_(node, out);
      }
    }

    /** Re-stat a watched file node; emit update (meta-gated against known_) or delete. */
    void classifyFileNode_(KNode * node, std::vector<RawEvent> & out) {
      FileMeta meta;
      if (!this->statWatchedFile_(node->path, meta)) {
        this->remove_(node, out, true);
        return;
      }
      FileMeta & known = this->known_[node->path];
      if (known.differs(meta)) {
        known = meta;
        out.push_back(RawEvent{node->path, WatchEventType::Update, false, meta.size, meta.mtime_ns});
      }
    }

    /** Whether `node`'s path still names its vnode's object (stat'd as add_ stats it), which still exists: a
     *  delete or rename queued before the path joined the vnode (a rescan drained first) is about another name. */
    bool namesVnode_(const KNode * node) const {
      const std::string & path = node->path;
      const bool follow = this->follow_ || this->isRoot_(path) || this->isListedMember_(path);
      struct stat st;
      if (
        (follow ? ::stat(path.c_str(), &st) : ::lstat(path.c_str(), &st)) != 0 ||
        std::pair<uint64_t, uint64_t>{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)} !=
          node->vn->id
      ) {
        return false;
      }
      return ::fstat(node->vn->fd, &st) == 0 && st.st_nlink > 0;
    }

    /** A watched directory changed: diff its entries against tracked children. */
    void rescanDir_(KNode * dirNode, std::vector<RawEvent> & out) {
      const std::string & dir = dirNode->path;  // dirNode is a stable heap node, not removed by this rescan
      std::unordered_set<std::string> cur;
      std::vector<std::string> added;  // added after the removals
      const bool shallow = this->members_ && !this->treeWalks_(dir);  // a member's folder: only members get a node
      DIR * d = ::opendir(dir.c_str());
      if (d) {
        bool hasGit = false;
        struct dirent * de;
        while ((de = ::readdir(d)) != nullptr) {
          const char * name = de->d_name;
          if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
          }
          hasGit = hasGit || std::strcmp(name, ".git") == 0;
          const std::string child = dir + "/" + name;
          const bool listed = this->isListedMember_(child);  // watched whatever the rules say
          if (shallow && !listed) {
            continue;  // a member's folder: only members get a node, as add_ enumerates
          }
          const int ignoredAnyKind = listed ? 0 : this->entryIgnoredAnyKind_(child);
          if (ignoredAnyKind > 0) {
            this->noteIgnoredEntry_(child);
            continue;
          }
          struct stat st;
          const bool follow = this->follow_ || listed;  // a member is followed, as the caller named it
          const int rc = follow ? ::stat(child.c_str(), &st) : ::lstat(child.c_str(), &st);
          if (rc != 0) {
            if (follow) {
              this->noteDangling_(child);
            }
            continue;
          }
          if (!(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
            continue;
          }
          if (ignoredAnyKind < 0 && this->entryIgnored_(child, S_ISDIR(st.st_mode))) [[unlikely]] {
            continue;
          }
          cur.insert(child);
          auto existing = this->byPath_.find(child);
          if (existing == this->byPath_.end()) {
            added.push_back(child);
          } else if (existing->second->isDir != S_ISDIR(st.st_mode)) {
            // The other kind took the path: its node's own delete may come later in this drain, after the new one's.
            if (existing->second->isDir) {
              this->removeSubtree_(child, out);
            } else {
              this->remove_(existing->second, out, true);
            }
            added.push_back(child);
          } else if (
            existing->second->isDir &&
            existing->second->dirId !=
              std::pair<uint64_t, uint64_t>{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)}
          ) {
            // A folder moved in over one of the same name: the old node watches the folder that went away.
            this->removeSubtree_(child, out);
            added.push_back(child);
          } else if (!existing->second->isDir) {
            // Atomic save (rename over the file) swaps the inode, leaving us
            // watching the old, now-unlinked one. Detect the swap, drop the stale
            // fd silently, re-watch the new inode, and surface a single update
            // (not the spurious lone delete the old node's NOTE_DELETE would emit).
            const auto kn = this->known_.find(child);
            if (kn != this->known_.end() && kn->second.ino != static_cast<uint64_t>(st.st_ino)) {
              this->remove_(existing->second, out, false);
              this->add_(child, nullptr, this->known_);
              const auto added = this->known_.find(child);  // the watched object's fstat: what the next change meets
              const FileMeta now = added != this->known_.end() ? added->second : poll_meta_from_stat_(st);
              out.push_back(RawEvent{child, WatchEventType::Update, false, now.size, now.mtime_ns});
            }
          }
        }
        ::closedir(d);
        if (!shallow) {
          this->gitFolderListed_(dir, hasGit);  // `.git` made or removed: no node watches it
        }
      }
      // Removed entries: tracked direct children of `dir` no longer present.
      // The child index makes this O(children-of-dir), not O(all watched nodes).
      std::vector<std::string> gone;
      for (const auto & child : dirNode->children) {
        if (!cur.count(child)) {
          gone.push_back(child);
        }
      }
      for (const auto & p : gone) {
        auto it = this->byPath_.find(p);
        if (it == this->byPath_.end()) {
          continue;
        }
        if (it->second->isDir) {
          this->removeSubtree_(p, out);
        } else {
          this->remove_(it->second, out, true);
        }
      }
      for (const auto & p : added) {
        this->add_(p, &out, this->known_);
      }
    }

    /** Index `path` under its parent dir's child set (if the parent is tracked). */
    void linkToParent_(const std::string & path) {
      const size_t slash = path.find_last_of('/');
      if (slash == std::string::npos || slash == 0) {
        return;
      }
      auto it = this->byPath_.find(path.substr(0, slash));
      if (it != this->byPath_.end() && it->second->isDir) {
        it->second->children.insert(path);
      }
    }

    /** Drop `path` from its parent dir's child set (if the parent is still tracked). */
    void unlinkFromParent_(const std::string & path) {
      const size_t slash = path.find_last_of('/');
      if (slash == std::string::npos || slash == 0) {
        return;
      }
      auto it = this->byPath_.find(path.substr(0, slash));
      if (it != this->byPath_.end() && it->second->isDir) {
        it->second->children.erase(path);
      }
    }

    /** Open + register a watch for `root` (descending into directories), its metas into `into`. Emits
     *  creates for files when `out` is non-null. Iterative (explicit stack) so a
     *  deep tree can't overflow the loop thread's stack.
     *
     *  From a member's folder outside the trees (`shallow`) only a watcher root's direct entries are
     *  registered and no other directory is enumerated: kqueue needs an open fd per
     *  watched node, so descending would burn the process fd limit on subtrees that
     *  hold no member. The stack carries a per-entry `enumerate` flag rather than a
     *  depth counter — a root lists its children, its children do not. */
    void add_(const std::string & root, std::vector<RawEvent> * out, std::unordered_map<std::string, FileMeta> & into) {
      struct Entry {
        std::string path;
        bool enumerate;
        size_t depth;  // its parent's index in `onPath` + 1
        bool belowLink;  // following: a followed link is on its path from `root`
        bool listed;  // `info` holds its parent's listing of it; the start is stat'd when popped
        PollListed info;
      };
      // A watcher root opened here stays out of its parent folder's children: that folder's rescan lstats a link
      // root as no folder and would drop it.
      const bool rootIsTarget = this->isRoot_(root);
      const bool shallow = this->members_ && !this->treeWalks_(root);  // a member's folder: lists its members only
      std::vector<Entry> stack;
      stack.push_back(Entry{root, !shallow || rootIsTarget, 0, false, false, {}});
      // A folder below a followed link may be reached again by another path: its listing is kept and replayed then,
      // ignored entries too (a glob skipping one on this path may not on another), as poll_scan_tree does.
      std::map<std::pair<uint64_t, uint64_t>, std::vector<PollListed>> listings;
      // Following, a folder is skipped only when on its own path (a cycle), so one two links reach is watched under
      // each: `above`, the folders from the outermost root down to `root`'s parent (read at the first folder met);
      // `onPath`, those this walk entered (watched or not).
      std::vector<std::pair<uint64_t, uint64_t>> above;
      bool aboveRead = false;
      std::vector<std::pair<uint64_t, uint64_t>> onPath;
      while (!stack.empty()) {
        const std::string path = std::move(stack.back().path);
        const bool enumerate = stack.back().enumerate;
        const bool belowLink = stack.back().belowLink;
        PollListed info = stack.back().listed ? std::move(stack.back().info) : PollListed{};
        const bool listed = stack.back().listed;
        onPath.resize(stack.back().depth);
        stack.pop_back();
        if (this->byPath_.count(path)) {
          continue;
        }
        // A listed member is followed, as the caller named it, and so is a root linking to a folder or a file;
        // `followSymlinks` governs the rest.
        const bool follow = listed ? this->follow_ || this->isListedMember_(path)
                                   : this->follow_ || (rootIsTarget && path == root) || this->isListedMember_(path);
        if (!listed) {
          struct stat st;
          if ((follow ? ::stat(path.c_str(), &st) : ::lstat(path.c_str(), &st)) == 0) {
            poll_listed_from_stat_(st, info);
          }
        }
        if (info.kind == PollListed::NONE) {
          if ((this->follow_ || this->isListedMember_(path)) && !(rootIsTarget && path == root)) {
            this->noteDangling_(path);  // a missing root is presence's
          }
          continue;
        }
        if (info.kind == PollListed::OTHER) {
          continue;
        }
        // Following, a folder on its own path is a symlink back to it: a cycle, skipped.
        const auto cycle = [&](std::pair<uint64_t, uint64_t> id) {
          if (!aboveRead) {
            aboveRead = true;
            this->foldersAbove_(root, above);
          }
          return std::find(above.begin(), above.end(), id) != above.end() ||
            std::find(onPath.begin(), onPath.end(), id) != onPath.end();
        };
        const std::pair<uint64_t, uint64_t> listedId{info.dev, info.meta.ino};
        if (info.kind == PollListed::DIRECTORY && this->follow_ && cycle(listedId)) {
          continue;
        }
        // Watched, `info` becomes the watched object's fstat, taken after its kevent: a change after it is an event,
        // one before it is in it.
        const bool watched = !this->atLimit_ && this->watchNode_(path, info, follow, !rootIsTarget || path != root);
        if (!watched && !this->atLimit_) {
          continue;  // a node it may not open: skipped
        }  // past the limit the walk goes on unwatched, so the poll taking over starts from the whole baseline
        const bool isDir = info.kind == PollListed::DIRECTORY;
        const std::pair<uint64_t, uint64_t> dirId{info.dev, info.meta.ino};
        if (isDir && this->follow_ && dirId != listedId && cycle(dirId)) {  // swapped for a link back since the listing
          std::vector<RawEvent> none;
          this->remove_(this->byPath_.find(path)->second, none, false);
          continue;
        }

        if (!isDir) {
          info.meta.listedOnly = this->isListedMember_(path);  // as statWatchedFile_: a listed path's meta
          into[path] = info.meta;
          if (out) {
            out->push_back(RawEvent{path, WatchEventType::Create, false, info.meta.size, info.meta.mtime_ns});
          }
          continue;
        }
        if (this->directories_ && (!shallow || this->isListedMember_(path))) {  // there a folder only as a member
          into[path] = info.meta;  // the baseline a rebuild's diff reads
          if (out) {
            out->push_back(RawEvent{path, WatchEventType::Create, true});  // dir create (opt-in)
          }
        }
        if (!enumerate) {
          continue;
        }
        // In a member's folder no tree reaches (`shallow`) only members get an fd: this dir's NOTE_WRITE reports its
        // other entries coming and going, and a large root would otherwise cost one fd per entry.
        const auto skipped = [this, shallow](const std::string & child, int isDir) {
          if (this->isListedMember_(child)) {
            return 0;  // watched whatever the rules say
          }
          if (shallow) {
            return 1;
          }
          const int ignored =
            isDir < 0 ? this->entryIgnoredAnyKind_(child) : static_cast<int>(this->entryIgnored_(child, isDir));
          if (ignored > 0) {
            this->noteIgnoredEntry_(child);
          }
          return ignored;
        };
        const auto push = [&](std::string && child, const PollListed & en) {
          stack.push_back(Entry{std::move(child), !shallow, onPath.size(), belowLink || en.isLink, true, en});
        };
        const bool keep = this->follow_ && belowLink;
        const auto kept = keep ? listings.find(dirId) : listings.end();
        if (kept != listings.end()) {
          if (this->follow_) {
            onPath.push_back(dirId);
          }
          for (const PollListed & en : kept->second) {
            std::string child = path + "/" + en.name;
            if (!skipped(child, en.kind == PollListed::DIRECTORY)) {
              push(std::move(child), en);
            }
          }
          continue;
        }
        DIR * d = ::opendir(path.c_str());
        if (!d) {
          continue;
        }
        if (this->follow_) {
          onPath.push_back(dirId);
        }
        const int dfd = ::dirfd(d);
        std::vector<PollListed> * listing = keep ? &listings[dirId] : nullptr;
        struct dirent * de;
        while ((de = ::readdir(d)) != nullptr) {
          const char * name = de->d_name;
          if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
          }
          std::string child = path + "/" + name;
          const int skippedAnyKind = skipped(child, -1);
          bool skip = skippedAnyKind > 0;
          if (skip && !listing) {
            continue;
          }
          PollListed en;
          struct stat st;
          // A member is followed as the caller named it.
          if (::fstatat(dfd, name, &st, this->follow_ || this->isListedMember_(child) ? 0 : AT_SYMLINK_NOFOLLOW) == 0) {
            poll_listed_from_stat_(st, en);
          }
          if (de->d_type == DT_LNK) {
            en.isLink = true;
          } else if (de->d_type == DT_UNKNOWN && this->follow_ && en.kind == PollListed::DIRECTORY) {
            struct stat lst;
            en.isLink = ::fstatat(dfd, name, &lst, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(lst.st_mode);
          }
          if (skippedAnyKind < 0) [[unlikely]] {
            skip = skipped(child, en.kind == PollListed::DIRECTORY) > 0;
          }
          if (!skip) {
            push(std::move(child), en);
          }
          if (listing) {
            en.name = name;
            listing->push_back(std::move(en));
          }
        }
        ::closedir(d);
      }
    }
    /** The (dev, ino) of each folder from `path`'s outermost root down to its parent: a watched one's from its node,
     *  others (a nested root added before the roots over it) by a stat. */
    void foldersAbove_(const std::string & path, std::vector<std::pair<uint64_t, uint64_t>> & above) const {
      if (!this->roots_) {
        return;
      }
      const std::string rel = watch_root_rel_base(*this->roots_, path);
      std::string up = path;
      for (size_t n = rel.empty() ? 0 : std::count(rel.begin(), rel.end(), '/') + 1; n > 0; --n) {
        up.resize(up.find_last_of('/'));
        const auto it = this->byPath_.find(up);
        struct stat st;
        if (it != this->byPath_.end()) {
          above.push_back(it->second->dirId);
        } else if (::stat(up.c_str(), &st) == 0) {
          above.push_back({static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)});
        }
      }
    }

    /** Watch `path`, stat'd as `info` (through links when `follow`, as it is opened): through another path's vnode of
     *  it, else opened; either way `info` becomes the watched object's fstat. False when it cannot; at the limit (the
     *  process's or the budget) the backend asks the core to swap it for polling and makes no more watch calls. */
    bool watchNode_(const std::string & path, PollListed & info, bool follow, bool childOfParent) {
      struct stat st;
      const std::pair<uint64_t, uint64_t> listedId{info.dev, info.meta.ino};
      if (KVnode * shared = this->liveVnode_(listedId, st)) {
        poll_listed_from_stat_(st, info);
        this->attach_(path, shared, info.kind == PollListed::DIRECTORY, shared->id, childOfParent);
        return true;
      }
      int fd = -1;
      if (fdsHeld_.fetch_add(1, std::memory_order_relaxed) < this->fdBudget_) {  // reserved first: watchers on other
                                                                                 // threads
        fd = ::open(path.c_str(), KQUEUE_OPEN_FLAGS | (follow ? 0 : O_NOFOLLOW));
      } else {
        errno = EMFILE;
      }
      if (fd < 0) {
        fdsHeld_.fetch_sub(1, std::memory_order_relaxed);
        // A link now where the stat saw none (ELOOP; FreeBSD EMLINK): its folder's rescan reads it.
        if (!(!follow && (errno == ELOOP || errno == EMLINK)) && this->reportWatchFailure_(errno, "open", path)) {
          this->atLimit_ = true;
          this->w_->requestFallback();
        }
        return false;
      }
      const uintptr_t gen = ++this->vnodeGen_;
      struct kevent kev;
      EV_SET(&kev, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, VNODE_FFLAGS, 0, reinterpret_cast<void *>(gen));
      ::kevent(this->kq_, &kev, 1, nullptr, 0, nullptr);
      // After the kevent: a change from here on is an event on it, one before it is in this stat.
      if (::fstat(fd, &st) != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
        this->closeNodeFd_(fd);  // not a file or folder: swapped in since the listing
        return false;
      }
      poll_listed_from_stat_(st, info);
      const std::pair<uint64_t, uint64_t> id{info.dev, info.meta.ino};
      KVnode * shared = id != listedId ? this->liveVnode_(id, st) : nullptr;
      if (shared) {  // swapped since the stat for an object already watched: one fd for it
        this->closeNodeFd_(fd);
        this->attach_(path, shared, info.kind == PollListed::DIRECTORY, id, childOfParent);
        return true;
      }
      auto * vn = new KVnode{fd, gen, id, {}};
      this->byVnode_[id] = vn;  // replaces a deleted one (liveVnode_ declined it): its fd closes with its last path
      this->byFd_.emplace(fd, vn);
      this->attach_(path, vn, info.kind == PollListed::DIRECTORY, id, childOfParent);
      return true;
    }

    /** The open vnode watching (dev, ino), when it still names a file that exists, its fstat into `st`: a deleted
     *  one whose events are still queued keeps its fd until they remove its paths, and an inode number freed
     *  meanwhile may be reused. */
    KVnode * liveVnode_(std::pair<uint64_t, uint64_t> id, struct stat & st) const {
      const auto it = this->byVnode_.find(id);
      return it != this->byVnode_.end() && ::fstat(it->second->fd, &st) == 0 && st.st_nlink > 0 ? it->second : nullptr;
    }

    void attach_(
      const std::string & path, KVnode * vn, bool isDir, std::pair<uint64_t, uint64_t> dirId, bool childOfParent
    ) {
      auto * node = new KNode{path, vn, isDir, {}, dirId};
      vn->nodes.push_back(node);
      this->byPath_.emplace(path, node);
      if (childOfParent) {
        this->linkToParent_(path);  // parent dir is always added before its children
      }
    }

    void closeNodeFd_(int fd) {
      ::close(fd);  // auto-removes the kevent
      fdsHeld_.fetch_sub(1, std::memory_order_relaxed);
    }

    /** Close + forget a single node; emit a delete for files when asked. */
    void remove_(KNode * node, std::vector<RawEvent> & out, bool emitDelete) {
      if (
        emitDelete &&
        (!node->isDir ||
         (this->directories_ &&
          (this->isMember_(node->path) || watch_targets_cover(this->treeRoots_, nullptr, node->path))))
      ) {
        out.push_back(RawEvent{node->path, WatchEventType::Delete, node->isDir});
      }
      this->unlinkFromParent_(node->path);
      this->known_.erase(node->path);
      KVnode * vn = node->vn;
      vn->nodes.erase(std::find(vn->nodes.begin(), vn->nodes.end(), node));
      if (vn->nodes.empty()) {  // its last path: the fd closes
        const auto it = this->byVnode_.find(vn->id);
        if (it != this->byVnode_.end() && it->second == vn) {  // not when a newer vnode took its id
          this->byVnode_.erase(it);
        }
        this->byFd_.erase(vn->fd);
        this->closeNodeFd_(vn->fd);
        delete vn;
      }
      this->byPath_.erase(node->path);
      delete node;
    }

    /** Close + forget every node at/under `dir`; emit deletes for files. A watcher root below `dir` is its own
     *  walk, which dir's may not reach (a link root): it is re-added instead, reporting only what changed; so is
     *  `dir` itself when `rewatch`. */
    void removeSubtree_(const std::string & dir, std::vector<RawEvent> & out, bool rewatch = false) {
      const std::string prefix = dir + "/";
      std::vector<std::string> below = this->rootsUnder_(prefix);
      if (rewatch) {
        below.insert(below.begin(), dir);  // re-added last, after the roots below it
      }
      std::vector<std::string> keys;
      for (const auto & kv : this->byPath_) {
        if (kv.first == dir || kv.first.compare(0, prefix.size(), prefix) == 0) {
          keys.push_back(kv.first);
        }
      }
      std::unordered_map<std::string, FileMeta> before;
      std::vector<RawEvent> none;
      for (const auto & k : keys) {
        auto it = this->byPath_.find(k);
        if (it == this->byPath_.end()) {
          continue;
        }
        if (std::any_of(below.begin(), below.end(), [&k](const std::string & r) {
              return watch_root_covers(r, k);
            })) {
          const auto kn = this->known_.find(k);
          if (kn != this->known_.end()) {
            before.insert(this->known_.extract(kn));
          }
          this->remove_(it->second, none, false);
        } else {
          this->remove_(it->second, out, true);
        }
      }
      if (below.empty()) {
        return;
      }
      std::unordered_map<std::string, FileMeta> fresh;
      for (auto root = below.rbegin(); root != below.rend(); ++root) {  // each root before its ancestors, as arm_
        this->add_(*root, nullptr, fresh);
        if (!this->byPath_.count(*root)) {
          this->w_->rootLost(*root);  // gone now: back before the next presence check, it is still watched again
        }
      }
      watch_diff(before, fresh, out);
      this->known_.merge(fresh);
    }

    /** Every node under an outer prefix closed silently; its known_ entries rediffUnits_ already took. */
    void unwatchUnder_(const std::vector<std::string> & outer) override {
      std::vector<KNode *> under;
      for (const auto & kv : this->byPath_) {
        if (unit_covering_(outer, kv.first)) {
          under.push_back(kv.second);
        }
      }
      std::vector<RawEvent> none;
      for (KNode * node : under) {
        this->remove_(node, none, false);
      }
    }

    /** A walk unit's (or a reached folder's) nodes opened, its metas into `fresh`. */
    void watchScan_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) override {
      this->add_(path, nullptr, fresh);
    }

    void removeAll_() {
      for (auto & kv : this->byFd_) {  // every vnode, a replaced one too
        this->closeNodeFd_(kv.first);
        delete kv.second;
      }
      for (auto & kv : this->byPath_) {
        delete kv.second;
      }
      this->byPath_.clear();
      this->byVnode_.clear();
      this->byFd_.clear();
      this->dangling_.clear();
    }

    /** Files mode: the nodes of removed members and roots closed, added ones opened and baselined silently (as at
     *  start()); kept nodes untouched, so nothing is reported for them. Leaves the nodes `arm_` would open. */
    void retargetMembers_(
      const std::vector<std::string> & oldRoots, const std::unordered_set<std::string> & oldMembers
    ) {
      const auto & roots = *this->roots_;
      const auto & members = *this->members_;
      std::vector<RawEvent> none;
      for (const auto & m : oldMembers) {
        if (members.count(m)) {
          continue;
        }
        this->dangling_.erase(m);
        const auto it = this->byPath_.find(m);
        if (it != this->byPath_.end() && !this->isRoot_(m)) {
          this->remove_(it->second, none, false);
        } else {
          this->known_.erase(m);  // a root's node stays: only its entry as a member goes
        }
      }
      // Deepest first, as arm_: a root that is a member folder of a shallower root is listed as a root.
      std::vector<const std::string *> added;
      for (const auto & r : roots) {
        if (!std::binary_search(oldRoots.begin(), oldRoots.end(), r)) {
          added.push_back(&r);
        }
      }
      std::sort(added.begin(), added.end(), [](const std::string * a, const std::string * b) {
        return a->size() > b->size();
      });
      for (const std::string * r : added) {
        if (this->byPath_.count(*r)) {
          this->unlinkFromParent_(*r);  // a member folder now a root: its members are added below
        } else {
          this->add_(*r, nullptr, this->known_);
        }
      }
      // After the added roots: a parent that is one of them has its node now.
      for (const auto & r : oldRoots) {
        const auto it = std::binary_search(roots.begin(), roots.end(), r) ? this->byPath_.end() : this->byPath_.find(r);
        if (it == this->byPath_.end()) {
          continue;
        }
        if (members.count(r)) {
          this->linkToParent_(r);  // a member folder of its parent's root, as arm_ leaves it
        } else {
          this->remove_(it->second, none, false);  // the members in it went above
        }
      }
      for (const auto & m : members) {
        if (oldMembers.count(m)) {
          continue;
        }
        FileMeta meta;
        if (!this->byPath_.count(m)) {
          this->add_(m, nullptr, this->known_);
        } else if (poll_stat_member(m, this->directories_, meta)) {
          this->known_[m] = meta;  // a root's node, a member folder now: its entry as one, as add_ records it
        }
      }
    }

    /** Rebuild all watches from the current config (silent unless `out` given). */
    void arm_(std::vector<RawEvent> * out) {
      this->refreshConfig_();
      this->removeAll_();
      this->fdBudget_ = ::getdtablesize() / 2;  // the rest stays the process's own
      this->known_.clear();  // rebuilt by add_; a rebuild took the old one first
      this->resolveRootReal_();
      if (this->roots_) {
        // Deepest first: a derived root that is also a member folder of a shallower root is reached
        // there as a child, never enumerated; added first as a root, it lists its own members.
        std::vector<const std::string *> order;
        order.reserve(this->roots_->size());
        for (const auto & root : *this->roots_) {
          order.push_back(&root);
        }
        std::sort(order.begin(), order.end(), [](const std::string * a, const std::string * b) {
          return a->size() > b->size();
        });
        for (const std::string * root : order) {
          this->add_(*root, out, this->known_);
        }
      }
    }

    int kq_ = -1;
    uv_poll_t poll_;
    bool polling_ = false;
    bool atLimit_ = false;  // a limit was hit: no more watch calls, the core swaps to polling
    int fdBudget_ = 0;  // node fds all kqueue watchers may hold together: half the process's limit
    static inline std::atomic<int> fdsHeld_{0};  // node fds held by every kqueue watcher in the process

    std::unordered_map<std::string, KNode *> byPath_;  // owns the nodes
    std::map<std::pair<uint64_t, uint64_t>, KVnode *> byVnode_;  // (dev, ino) → its live vnode, for sharing
    std::unordered_map<int, KVnode *> byFd_;  // fd → vnode, every open one (owns them): event dispatch
    uintptr_t vnodeGen_ = 0;  // the last KVnode::gen given
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__ || BSD

#endif
