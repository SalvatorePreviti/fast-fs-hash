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
 * emits a delete (recursively for directories).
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
#  include <set>
#  include <unordered_map>
#  include <unordered_set>
#  include <vector>

namespace fast_fs_hash {

#  ifdef O_EVTONLY
  static constexpr int KQUEUE_OPEN_FLAGS = O_EVTONLY | O_CLOEXEC;  // macOS: a watch never blocks unmounting its volume
#  else
  static constexpr int KQUEUE_OPEN_FLAGS = O_RDONLY | O_CLOEXEC;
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

    bool start() override {
      this->kq_ = ::kqueue();
      if (this->kq_ < 0) {
        if (!this->reportWatchFailure_(errno, "kqueue", {})) {
          return false;
        }
        this->refreshConfig_();
        this->baselineKnown_();  // the poll taking over starts from it
        this->w_->requestFallback();
        return true;
      }
      this->arm_(nullptr);  // silent baseline
      uv_poll_init(this->w_->loop(), &this->poll_, this->kq_);
      this->poll_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->poll_));  // keepalive is the core's deliverAsync_
      uv_poll_start(&this->poll_, UV_READABLE, poll_cb_);
      this->polling_ = true;
      return true;
    }

    /** Events for the old watches, read before they close, judged by the old targets. */
    void drainForTargetChange() override {
      if (this->polling_) {
        std::vector<RawEvent> out;
        this->drain_(out);
        this->w_->ingestSoon(out);
      }
    }

    /** Re-opens every node; what changed while it ran, under paths both sets watch, comes from the
     *  diff (a node closed and not yet re-opened sees no event); the rest is silent. */
    void onTargetsChanged() override {
      if (this->kq_ >= 0) {
        WatchBaseline old = this->takeBaseline();
        this->arm_(nullptr);
        std::vector<RawEvent> out;
        this->diffKept_(old, out);
        this->w_->ingestSoon(out);
      }
    }

    /** Files mode holds an fd per member: a member change re-opens, as a targets change does. */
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
        this->w_->ingestSoon(out);
      }
      this->w_->barrierMet(seq);
    }

   private:
    struct KNode {
      std::string path;
      int fd;
      bool isDir;
      std::unordered_set<std::string> children;  // dirs only: direct child paths, for O(children) rescan
      std::pair<uint64_t, uint64_t> dirId;  // dirs: (dev, ino), its entry in walkedDirs_
      uintptr_t gen;  // its kevent's udata: tells its events from a closed node's with the same fd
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
      if (!out.empty()) {
        self->w_->ingest(out);
      }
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

    void handleEvent_(const struct kevent & ev, std::vector<RawEvent> & out) {
      // Dispatch by fd: one kevent() batch can carry a dir's NOTE_WRITE (whose rescan frees and
      // opens nodes) and a freed node's event; udata is a generation, never a pointer.
      auto it = this->byFd_.find(static_cast<int>(ev.ident));
      if (it == this->byFd_.end()) {
        return;  // fd already closed/removed earlier in this same drain
      }
      KNode * node = it->second;
      if (reinterpret_cast<uintptr_t>(ev.udata) != node->gen) {
        return;  // queued for a node closed earlier in this drain, whose fd number a new node reuses
      }
      const uint32_t ff = ev.fflags;
      if (ff & (NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE)) {
        const std::string gone = node->path;  // the node is freed below
        if (node->isDir) {
          this->removeSubtree_(gone, out);
        } else {
          this->remove_(node, out, true);
        }
        if (this->w_->rootLost(gone)) {
          out.push_back(RawEvent{gone, WatchEventType::Delete, true});
        }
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
      if (!poll_stat_file(node->path.c_str(), meta, this->follow_)) {
        this->remove_(node, out, true);
        return;
      }
      FileMeta & known = this->known_[node->path];
      if (known.differs(meta)) {
        known = meta;
        out.push_back(RawEvent{node->path, WatchEventType::Update});
      }
    }

    /** A watched directory changed: diff its entries against tracked children. */
    void rescanDir_(KNode * dirNode, std::vector<RawEvent> & out) {
      const std::string & dir = dirNode->path;  // dirNode is a stable heap node, not removed by this rescan
      std::unordered_set<std::string> cur;
      std::vector<std::string> added;  // added after the removals: a folder renamed here keeps its inode (walkedDirs_)
      DIR * d = ::opendir(dir.c_str());
      if (d) {
        struct dirent * de;
        while ((de = ::readdir(d)) != nullptr) {
          const char * name = de->d_name;
          if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
          }
          const std::string child = dir + "/" + name;
          if (this->ignored_(child) || (this->shallow_ && !this->isMember_(child))) {
            continue;  // files mode: only members get a node, as add_ enumerates
          }
          struct stat st;
          const int rc = this->follow_ ? ::stat(child.c_str(), &st) : ::lstat(child.c_str(), &st);
          if (rc != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
            continue;
          }
          cur.insert(child);
          auto existing = this->byPath_.find(child);
          if (existing == this->byPath_.end()) {
            added.push_back(child);
          } else if (!existing->second->isDir && S_ISREG(st.st_mode)) {
            // Atomic save (rename over the file) swaps the inode, leaving us
            // watching the old, now-unlinked one. Detect the swap, drop the stale
            // fd silently, re-watch the new inode, and surface a single update
            // (not the spurious lone delete the old node's NOTE_DELETE would emit).
            const auto kn = this->known_.find(child);
            if (kn != this->known_.end() && kn->second.ino != static_cast<uint64_t>(st.st_ino)) {
              this->remove_(existing->second, out, false);
              this->add_(child, nullptr);
              out.push_back(RawEvent{child, WatchEventType::Update});
            }
          }
        }
        ::closedir(d);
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
        this->add_(p, &out);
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

    /** Open + register a watch for `root` (descending into directories). Emits
     *  creates for files when `out` is non-null. Iterative (explicit stack) so a
     *  deep tree can't overflow the loop thread's stack.
     *
     *  In files-set mode (`shallow_`) only `root`'s direct entries are registered
     *  and no child directory is enumerated: kqueue needs an open fd per watched
     *  node, so descending would burn the process fd limit on subtrees that hold
     *  no member. The stack carries a per-entry `enumerate` flag rather than a
     *  depth counter — `root` must always list its children, its children must
     *  not. */
    void add_(const std::string & root, std::vector<RawEvent> * out) {
      std::vector<std::pair<std::string, bool>> stack;  // path + may-enumerate
      stack.emplace_back(root, true);
      while (!stack.empty()) {
        const std::string path = std::move(stack.back().first);
        const bool enumerate = stack.back().second;
        stack.pop_back();
        if (this->byPath_.count(path)) {
          continue;
        }
        struct stat st;
        // A root linking to a directory is followed (as every backend does); one linking to a file stays a link,
        // as the re-stat of a file node never follows it. `followSymlinks` governs the rest.
        const bool follow = this->follow_ || path == root;
        int rc = follow ? ::stat(path.c_str(), &st) : ::lstat(path.c_str(), &st);
        if (rc == 0 && !this->follow_ && path == root && !S_ISDIR(st.st_mode)) {
          rc = ::lstat(path.c_str(), &st);
        }
        if (rc != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
          continue;
        }
        const bool isDir = S_ISDIR(st.st_mode) != 0;
        const std::pair<uint64_t, uint64_t> dirId{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)};
        if (isDir && this->follow_ && !this->walkedDirs_.insert(dirId).second) {
          continue;  // a symlink to a folder already watched: a cycle, or a second path to it
        }
        if (!this->atLimit_ && !this->watchNode_(path, isDir, dirId) && !this->atLimit_) {
          continue;  // a node it may not open: skipped
        }  // past the limit the walk goes on unwatched, so the poll taking over starts from the whole baseline

        if (isDir) {
          if (this->directories_ && this->isMember_(path)) {  // files mode: a folder only as a member
            FileMeta dm = poll_meta_from_stat_(st);
            dm.isDir = true;
            this->known_[path] = dm;  // the baseline a rebuild's diff reads
            if (out) {
              out->push_back(RawEvent{path, WatchEventType::Create, true});  // dir create (opt-in)
            }
          }
          DIR * d = enumerate ? ::opendir(path.c_str()) : nullptr;
          if (d) {
            struct dirent * de;
            while ((de = ::readdir(d)) != nullptr) {
              const char * name = de->d_name;
              if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
                continue;
              }
              const std::string child = path + "/" + name;
              if (this->ignored_(child)) {
                continue;
              }
              // Files-set mode: only members get their own fd. A non-member
              // sibling needs none — this dir's NOTE_WRITE already reports
              // entries appearing and disappearing — and a root that happens to
              // be a large directory would otherwise cost one fd per entry.
              if (this->shallow_ && !this->isMember_(child)) {
                continue;
              }
              stack.emplace_back(child, !this->shallow_);
            }
            ::closedir(d);
          }
        } else {
          this->known_[path] = poll_meta_from_stat_(st);
          if (out) {
            out->push_back(RawEvent{path, WatchEventType::Create});
          }
        }
      }
    }

    /** Open `path` and register its kevent. False when it cannot; at the limit (the process's or the
     *  budget) the backend asks the core to swap it for polling and makes no more watch calls. */
    bool watchNode_(const std::string & path, bool isDir, std::pair<uint64_t, uint64_t> dirId) {
      int fd = -1;
      if (fdsHeld_.fetch_add(1, std::memory_order_relaxed) < this->fdBudget_) {  // reserved first: watchers on other threads
        fd = ::open(path.c_str(), KQUEUE_OPEN_FLAGS);
      } else {
        errno = EMFILE;
      }
      if (fd < 0) {
        fdsHeld_.fetch_sub(1, std::memory_order_relaxed);
        if (this->reportWatchFailure_(errno, "open", path)) {
          this->atLimit_ = true;
          this->w_->requestFallback();
        }
        return false;
      }
      auto * node = new KNode{path, fd, isDir, {}, dirId, ++this->nodeGen_};
      this->byPath_.emplace(path, node);
      this->byFd_.emplace(fd, node);
      this->linkToParent_(path);  // parent dir is always added before its children
      struct kevent kev;
      EV_SET(&kev, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, VNODE_FFLAGS, 0, reinterpret_cast<void *>(node->gen));
      ::kevent(this->kq_, &kev, 1, nullptr, 0, nullptr);
      return true;
    }

    void closeNodeFd_(int fd) {
      ::close(fd);  // auto-removes the kevent
      fdsHeld_.fetch_sub(1, std::memory_order_relaxed);
    }

    /** Close + forget a single node; emit a delete for files when asked. */
    void remove_(KNode * node, std::vector<RawEvent> & out, bool emitDelete) {
      if (emitDelete && (!node->isDir || (this->directories_ && this->isMember_(node->path)))) {
        out.push_back(RawEvent{node->path, WatchEventType::Delete, node->isDir});
      }
      if (node->isDir) {
        this->walkedDirs_.erase(node->dirId);  // empty unless followSymlinks
      }
      this->unlinkFromParent_(node->path);
      this->known_.erase(node->path);
      this->byFd_.erase(node->fd);
      this->closeNodeFd_(node->fd);
      this->byPath_.erase(node->path);
      delete node;
    }

    /** Close + forget every node at/under `dir`; emit deletes for files. */
    void removeSubtree_(const std::string & dir, std::vector<RawEvent> & out) {
      const std::string prefix = dir + "/";
      std::vector<std::string> keys;
      for (const auto & kv : this->byPath_) {
        if (kv.first == dir || kv.first.compare(0, prefix.size(), prefix) == 0) {
          keys.push_back(kv.first);
        }
      }
      for (const auto & k : keys) {
        auto it = this->byPath_.find(k);
        if (it != this->byPath_.end()) {
          this->remove_(it->second, out, true);
        }
      }
    }

    void removeAll_() {
      for (auto & kv : this->byPath_) {
        this->closeNodeFd_(kv.second->fd);
        delete kv.second;
      }
      this->byPath_.clear();
      this->byFd_.clear();
      this->walkedDirs_.clear();
    }

    /** Rebuild all watches from the current config (silent unless `out` given). */
    void arm_(std::vector<RawEvent> * out) {
      this->refreshConfig_();
      this->removeAll_();
      this->fdBudget_ = ::getdtablesize() / 2;  // the rest stays the process's own
      this->known_.clear();  // rebuilt by add_; a rebuild took the old one first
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
          this->add_(*root, out);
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
    std::unordered_map<int, KNode *> byFd_;  // fd → node, for event dispatch
    // followSymlinks: the folders walked, by (dev, ino), so a link back to one (a cycle) is skipped,
    // at start and at every rescan; past the limit it also holds the folders walked unwatched.
    std::set<std::pair<uint64_t, uint64_t>> walkedDirs_;
    uintptr_t nodeGen_ = 0;  // the last KNode::gen given
  };

}  // namespace fast_fs_hash

#endif  // __APPLE__ || BSD

#endif
