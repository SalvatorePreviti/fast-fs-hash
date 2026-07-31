#ifndef _FAST_FS_HASH_WATCH_KQUEUE_BACKEND_H
#define _FAST_FS_HASH_WATCH_KQUEUE_BACKEND_H

/**
 * BSD kqueue backend (FreeBSD and friends; macOS uses FSEvents instead).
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

#include "PollBackend.h"  // poll_stat_file / poll_meta_from_stat_
#include "WatchBackendBase.h"

// NetBSD is intentionally excluded: its `struct kevent::udata` is `intptr_t`
// (not `void *`), which the EV_SET below would not accept — it routes to poll.
#if defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__DragonFly__)

#  include <sys/event.h>
#  include <sys/stat.h>
#  include <sys/time.h>
#  include <sys/types.h>

#  include <dirent.h>
#  include <fcntl.h>
#  include <unistd.h>

#  include <unordered_map>
#  include <unordered_set>
#  include <vector>

namespace fast_fs_hash {

  class KqueueBackend final : public WatchBackendBase {
   public:
    explicit KqueueBackend(Watcher * w) noexcept : WatchBackendBase(w) {}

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
        this->w_->reportError("fast-fs-hash: kqueue() failed");
        return false;
      }
      this->arm_(nullptr);  // silent baseline
      uv_poll_init(this->w_->loop(), &this->poll_, this->kq_);
      this->poll_.data = this;
      uv_unref(reinterpret_cast<uv_handle_t *>(&this->poll_));  // keepalive is the core's deliverAsync_
      uv_poll_start(&this->poll_, UV_READABLE, poll_cb_);
      this->polling_ = true;
      return true;
    }

    void onTargetsChanged() override {
      if (this->kq_ >= 0) {
        this->arm_(nullptr);  // rebuild watches, silent re-baseline
      }
    }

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
    static void handle_closed_(uv_handle_t * h) { static_cast<KqueueBackend *>(h->data)->w_->onHandleClosed(); }

   private:
    struct KNode {
      std::string path;
      int fd;
      bool isDir;
      FileMeta meta;  // files only
      std::unordered_set<std::string> children;  // dirs only: direct child paths, for O(children) rescan
    };

    static constexpr uint32_t VNODE_FFLAGS =
      NOTE_DELETE | NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_RENAME | NOTE_REVOKE | NOTE_LINK;

    static void poll_cb_(uv_poll_t * h, int status, int) {
      auto * self = static_cast<KqueueBackend *>(h->data);
      if (status < 0) {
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
      // Dispatch by fd, never by ev.udata: a single kevent() batch can carry a
      // dir's NOTE_WRITE (which frees children via rescan) *and* a now-freed
      // child's event — dereferencing udata there would be a use-after-free.
      auto it = this->byFd_.find(static_cast<int>(ev.ident));
      if (it == this->byFd_.end()) {
        return;  // fd already closed/removed earlier in this same drain
      }
      KNode * node = it->second;
      const uint32_t ff = ev.fflags;
      if (ff & (NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE)) {
        if (node->isDir) {
          this->removeSubtree_(node->path, out);
        } else {
          this->remove_(node, out, true);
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

    /** Re-stat a watched file node; emit update (meta-gated) or delete. */
    void classifyFileNode_(KNode * node, std::vector<RawEvent> & out) {
      FileMeta meta;
      if (!poll_stat_file(node->path.c_str(), meta, this->follow_)) {
        this->remove_(node, out, true);
        return;
      }
      if (node->meta.differs(meta)) {
        node->meta = meta;
        out.push_back(RawEvent{node->path, WatchEventType::Update});
      }
    }

    /** A watched directory changed: diff its entries against tracked children. */
    void rescanDir_(KNode * dirNode, std::vector<RawEvent> & out) {
      const std::string & dir = dirNode->path;  // dirNode is a stable heap node, not removed by this rescan
      std::unordered_set<std::string> cur;
      DIR * d = ::opendir(dir.c_str());
      if (d) {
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
          if (rc != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
            continue;
          }
          cur.insert(child);
          auto existing = this->byPath_.find(child);
          if (existing == this->byPath_.end()) {
            this->add_(child, &out);  // new entry
          } else if (!existing->second->isDir && S_ISREG(st.st_mode)) {
            // Atomic save (rename over the file) swaps the inode, leaving us
            // watching the old, now-unlinked one. Detect the swap, drop the stale
            // fd silently, re-watch the new inode, and surface a single update
            // (not the spurious lone delete the old node's NOTE_DELETE would emit).
            const FileMeta fm = poll_meta_from_stat_(st);
            if (existing->second->meta.ino != fm.ino) {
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
        const int rc = this->follow_ ? ::stat(path.c_str(), &st) : ::lstat(path.c_str(), &st);
        if (rc != 0 || !(S_ISDIR(st.st_mode) || S_ISREG(st.st_mode))) {
          continue;
        }
        const int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
        if (fd < 0) {
          if (!this->limitReported_) {
            this->limitReported_ = true;  // report once; fd exhaustion can fail on many nodes
            this->w_->reportError("fast-fs-hash: open() for kqueue watch failed (fd limit reached?)", "ELIMIT");
          }
          continue;
        }
        const bool isDir = S_ISDIR(st.st_mode) != 0;
        auto * node = new KNode{path, fd, isDir, FileMeta{}, {}};
        this->byPath_.emplace(path, node);
        this->byFd_.emplace(fd, node);
        this->linkToParent_(path);  // parent dir is always added before its children

        struct kevent kev;
        EV_SET(&kev, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, VNODE_FFLAGS, 0, node);
        ::kevent(this->kq_, &kev, 1, nullptr, 0, nullptr);

        if (isDir) {
          if (out && this->directories_) {
            out->push_back(RawEvent{path, WatchEventType::Create, true});  // dir create (opt-in)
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
          node->meta = poll_meta_from_stat_(st);
          if (out) {
            out->push_back(RawEvent{path, WatchEventType::Create});
          }
        }
      }
    }

    /** Close + forget a single node; emit a delete for files when asked. */
    void remove_(KNode * node, std::vector<RawEvent> & out, bool emitDelete) {
      if (emitDelete && (!node->isDir || this->directories_)) {
        out.push_back(RawEvent{node->path, WatchEventType::Delete, node->isDir});
      }
      this->unlinkFromParent_(node->path);
      this->byFd_.erase(node->fd);
      ::close(node->fd);  // auto-removes the kevent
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
        ::close(kv.second->fd);
        delete kv.second;
      }
      this->byPath_.clear();
      this->byFd_.clear();
    }

    /** Rebuild all watches from the current config (silent unless `out` given). */
    void arm_(std::vector<RawEvent> * out) {
      this->refreshConfig_();
      this->removeAll_();
      if (this->roots_) {
        for (const auto & root : *this->roots_) {
          this->add_(root, out);
        }
      }
    }

    int kq_ = -1;
    uv_poll_t poll_;
    bool polling_ = false;
    bool limitReported_ = false;  // reported the fd-limit error once

    std::unordered_map<std::string, KNode *> byPath_;  // owns the nodes
    std::unordered_map<int, KNode *> byFd_;  // fd → node, for event dispatch
  };

}  // namespace fast_fs_hash

#endif  // BSD

#endif
