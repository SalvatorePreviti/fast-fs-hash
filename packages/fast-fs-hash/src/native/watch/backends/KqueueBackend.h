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

#  include "watch/backends/LoopFdBackend.h"  // known_, diffKept_; poll_stat_file / poll_meta_from_stat_ via watch-walk.h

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
#  include <optional>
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
  // A symlink not followed is watched itself, as a file: macOS opens the link with O_SYMLINK, FreeBSD with O_PATH and
  // O_NOFOLLOW. Elsewhere (no such flag) the open fails as for a link met since the stat: unwatched, unreported.
#  if defined(O_SYMLINK)
  static constexpr int KQUEUE_LINK_FLAGS = O_SYMLINK;
#  elif defined(O_PATH)
  static constexpr int KQUEUE_LINK_FLAGS = O_PATH | O_NOFOLLOW;
#  else
  static constexpr int KQUEUE_LINK_FLAGS = O_NOFOLLOW;
#  endif

  class KqueueBackend final : public LoopFdBackend {
   public:
    explicit KqueueBackend(Watcher * watcher) noexcept : LoopFdBackend(watcher) {}

    ~KqueueBackend() override { this->removeAll_(); }

    bool beginStop() override {
      LoopFdBackend::beginStop();
      // The nodes' fds back to the shared budget now, not once the poll handle finishes closing: a watcher started in
      // the meantime counts them. fd_ stays open until then, for the poll handle.
      this->removeAll_();
      return true;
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

   protected:
    int openFd_() override {
      const int fd = ::kqueue();
      if (fd < 0) {
        this->reportWatchFailure_(errno, "kqueue", {});
      }
      return fd;
    }

    bool watchesFolder_(const std::string & dir) const override { return this->byPath_.contains(dir); }

    bool hearsWrites_(const std::string & file) const override { return this->byPath_.contains(file); }  // its vnode

    /** By its name in its folder's descriptor (entryAt_), a watcher root too: what its folder lists, not what it opens.
     */
    WatchEntryKind entryKind_(const std::string & path) override {
      const KNode * folder = this->folderNode_(path);
      if (folder == nullptr) {
        return LoopFdBackend::entryKind_(path);
      }
      const EntryAt at = entryAt_(folder, path);
      struct stat st;
      if (::fstatat(at.folderFd, at.name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
        return WatchEntryKind::Gone;
      }
      return S_ISLNK(st.st_mode) ? WatchEntryKind::Link : WatchEntryKind::Other;
    }

    bool statWatchedFile_(const std::string & path, FileMeta & meta) override {
      const bool listed = this->isListedMember_(path);
      struct stat st;
      if (
        !this->statEntry_(path, this->statFollows_(path, listed), st) || (!S_ISREG(st.st_mode) && !S_ISLNK(st.st_mode))
      ) {
        return false;
      }
      meta = poll_meta_from_stat_(st);
      meta.listedOnly = listed;
      return true;
    }

    void watchResolved_(const std::string & path, std::vector<RawEvent> & out) override {
      this->add_(path, &out, this->known_);
    }

    void drain_(std::vector<RawEvent> & out) override {
      struct kevent evs[64];
      const struct timespec zero{.tv_sec = 0, .tv_nsec = 0};
      for (;;) {
        const int n = ::kevent(this->fd_, nullptr, 0, evs, 64, &zero);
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

   private:
    void handleEvent_(const struct kevent & event, std::vector<RawEvent> & out) {
      // Dispatch by fd: one kevent() batch can carry a dir's NOTE_WRITE (whose rescan frees and
      // opens nodes) and a freed node's event; udata is a generation, never a pointer.
      const auto vnodeOf = [this, &event]() -> KVnode * {
        const auto it = this->byFd_.find(static_cast<int>(event.ident));
        // Gone: closed earlier in this same drain, or its fd number reused by a vnode opened since.
        return it != this->byFd_.end() && reinterpret_cast<uintptr_t>(event.udata) == it->second->gen ? it->second
                                                                                                      : nullptr;
      };
      KVnode * vnode = vnodeOf();
      if (vnode == nullptr) {
        return;
      }
      if (vnode->nodes.size() == 1) {
        this->handleNodeEvent_(vnode->nodes[0], event.fflags, out);
        return;
      }
      // Each path reaching it gets the event; handling one may remove or re-point another, or the vnode itself.
      std::vector<std::string> paths;
      paths.reserve(vnode->nodes.size());
      for (const KNode * node : vnode->nodes) {
        paths.push_back(node->path);
      }
      for (const std::string & path : paths) {
        const auto node = this->byPath_.find(path);
        if (node == this->byPath_.end()) {
          continue;
        }
        vnode = vnodeOf();
        if (vnode != nullptr && node->second->vn == vnode) {
          this->handleNodeEvent_(node->second, event.fflags, out);
        }
      }
    }

    void handleNodeEvent_(KNode * node, uint32_t fflags, std::vector<RawEvent> & out) {
      bool retaken = false;
      if (
        // the OS or library flags are int macros
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        ((fflags & (NOTE_DELETE | NOTE_RENAME)) != 0U) && ((fflags & NOTE_REVOKE) == 0U) &&
        this->namesVnode_(node, retaken)
      ) {
        fflags &=
          ~static_cast<uint32_t>(NOTE_DELETE | NOTE_RENAME);  // about a name the object had before this path joined it
      }
      // the OS or library flags are int macros
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      if ((fflags & (NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE)) != 0U) {
        const std::string gone = node->path;  // the node is freed below
        // Re-added and diffed, not deleted: a followed link (a file node too: an atomic save of its target) and a
        // watcher root (moved away and back, its files unchanged: what is really gone is the diff's).
        const bool rewatch = this->followedLink_(gone) || this->isRoot_(gone);
        if (node->isDir || rewatch) {
          this->removeSubtree_(gone, out, rewatch);
        } else if (retaken) {
          // Its folder's rescan may have come first, and taken the new file for the old by a reused inode number.
          this->swapFile_(node, out);
        } else {
          this->remove_(node, out, true);
        }
        this->w_->rootLost(gone);
        return;
      }
      if (node->isDir) {
        // the OS or library flags are int macros
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        if ((fflags & (NOTE_WRITE | NOTE_LINK)) != 0U) {
          this->rescanDir_(node, out);
        }
        // the OS or library flags are int macros
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
      } else if ((fflags & (NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB)) != 0U) {
        // the OS or library flags are int macros
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        this->classifyFileNode_(node, out, (fflags & (NOTE_WRITE | NOTE_EXTEND)) != 0U);
      }
    }

    /** Re-stat a watched file node (classifyFile_, `written` by its NOTE_WRITE); its node closed once the file is
     *  gone and not kept. */
    void classifyFileNode_(KNode * node, std::vector<RawEvent> & out, bool written) {
      if (this->classifyFile_(node->path, out, written)) {
        std::vector<RawEvent> none;  // nothing to report: classifyFile_ sent any delete
        this->remove_(node, none, false);
      }
    }

    /** `path`'s stat at entryAt_, through a link when `follow`. */
    bool statEntry_(const std::string & path, bool follow, struct stat & st) const {
      const EntryAt at = entryAt_(this->isRoot_(path) ? nullptr : this->folderNode_(path), path);
      return ::fstatat(at.folderFd, at.name, &st, follow ? 0 : AT_SYMLINK_NOFOLLOW) == 0;
    }

    /** Whether `node`'s path still names its vnode's object (stat'd as add_ stats it), which still exists: a
     *  delete or rename queued before the path joined the vnode (a rescan drained first) is about another name.
     *  `retaken`: whether another file or symlink holds the path now. */
    bool namesVnode_(const KNode * node, bool & retaken) const {
      const std::string & path = node->path;
      const bool follow = this->follow_ || this->isRoot_(path) || this->isListedMember_(path);
      struct stat st;
      if (!this->statEntry_(path, follow, st)) {
        return false;
      }
      struct stat watched;
      if (
        std::pair<uint64_t, uint64_t>{static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino)} ==
          node->vn->id &&
        ::fstat(node->vn->fd, &watched) == 0 && watched.st_nlink > 0  // 0: gone, its inode number reused
      ) {
        return true;
      }
      retaken = S_ISREG(st.st_mode) || S_ISLNK(st.st_mode);
      return false;
    }

    /** Another file at `node`'s path: the old fd dropped silently, the new file watched, and one update reported, not
     *  the old node's delete. */
    void swapFile_(KNode * node, std::vector<RawEvent> & out) {
      const std::string path = node->path;  // the node is freed below
      const auto reported = this->known_.find(path);
      std::optional<FileMeta> old;
      if (reported != this->known_.end()) {
        old = reported->second;
      }
      this->remove_(node, out, false);
      this->add_(path, nullptr, this->known_);
      const auto added = this->known_.find(path);  // the watched object's fstat: what the next change meets
      const bool watched = added != this->known_.end();
      const FileMeta now = watched ? added->second : FileMeta{};
      if (old) {
        old->ino = ~old->ino;  // another file, so an update, also when it took the old one's freed inode number
        this->known_[path] = *old;
      }
      if (watched) [[likely]] {
        this->classifyRead_(path, now, out);
      } else {
        this->classifyFile_(path, out);  // gone again, or not ours to open
      }
    }

    /** A watched directory changed: diff its entries against tracked children. */
    void rescanDir_(KNode * dirNode, std::vector<RawEvent> & out) {
      const std::string & dir = dirNode->path;  // dirNode is a stable heap node, not removed by this rescan
      std::unordered_set<std::string> cur;
      std::vector<std::string> added;  // added after the removals
      const bool shallow = this->members_ && !this->treeWalks_(dir);  // a member's folder: only members get a node
      DIR * dirStream = listFolder_(dirNode->vn->fd);
      if (dirStream != nullptr) {
        bool hasGit = false;
        struct dirent * entry;
        while ((entry = ::readdir(dirStream)) != nullptr) {
          const char * name = entry->d_name;
          if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
          }
          hasGit = hasGit || std::strcmp(name, ".git") == 0;
          const std::string child = watch_child_path(dir, name);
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
          const int rc = ::fstatat(::dirfd(dirStream), name, &st, follow ? 0 : AT_SYMLINK_NOFOLLOW);  // as listed
          if (rc != 0) {
            if (follow) {
              this->noteDanglingAt_({.folderFd = ::dirfd(dirStream), .name = name}, child);
            }
            continue;
          }
          if (!S_ISDIR(st.st_mode) && !S_ISREG(st.st_mode) && !S_ISLNK(st.st_mode)) {
            continue;  // a special file; a link lstat read is not followed: a file
          }
          if (ignoredAnyKind < 0 && this->entryIgnored_(child, S_ISDIR(st.st_mode))) [[unlikely]] {
            continue;
          }
          if (S_ISLNK(st.st_mode) && this->isRoot_(child)) [[unlikely]] {
            // A root at the link, as add_ lists it: no node of this folder's; a file in known_ but where a tree root.
            if (!std::ranges::binary_search(*this->treeRoots_, child)) {
              this->classifyRead_(child, poll_meta_from_stat_(st), out);
            }
            continue;
          }
          cur.insert(child);
          const auto existing = this->byPath_.find(child);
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
            // An atomic save (rename over the file) swaps the inode: the node watches the old one, now unlinked.
            const auto knownIt = this->known_.find(child);
            if (knownIt != this->known_.end() && knownIt->second.ino != static_cast<uint64_t>(st.st_ino)) {
              this->swapFile_(existing->second, out);
            }
          }
        }
        ::closedir(dirStream);
        if (!shallow) {
          this->gitFolderListed_(dir, hasGit);  // `.git` made or removed: no node watches it
        }
      }
      // Removed entries: tracked direct children of `dir` no longer present.
      // The child index makes this O(children-of-dir), not O(all watched nodes).
      std::vector<std::string> gone;
      for (const auto & child : dirNode->children) {
        if (!cur.contains(child)) {
          gone.push_back(child);
        }
      }
      for (const auto & change : gone) {
        const auto it = this->byPath_.find(change);
        if (it == this->byPath_.end()) {
          continue;
        }
        if (it->second->isDir) {
          this->removeSubtree_(change, out);
        } else {
          this->remove_(it->second, out, true);
        }
      }
      for (const auto & change : added) {
        this->add_(change, &out, this->known_);
      }
    }

    /** The node of the folder holding `path`; null when it is not watched. */
    KNode * folderNode_(const std::string & path) const {
      const size_t slash = watch_parent_folder_len(path);
      const auto it = slash == 0 ? this->byPath_.end() : this->byPath_.find(path.substr(0, slash));
      return it != this->byPath_.end() && it->second->isDir ? it->second : nullptr;
    }

    /** An entry as the *at() calls take it. */
    struct EntryAt {
      int folderFd;
      const char * name;
    };

    /** `path` by its name in `folder`, whatever the folder's own path names by now: a folder above renamed for a moment
     *  hides nothing, and an entry not found left `folder`, whose event says so, or is a followed link with no target
     *  (noteDanglingAt_). By its path, `folder` null: a watcher root, or an entry whose folder is not watched. */
    static EntryAt entryAt_(const KNode * folder, const std::string & path) {
      return folder == nullptr ? EntryAt{.folderFd = AT_FDCWD, .name = path.c_str()}
                               : EntryAt{.folderFd = folder->vn->fd, .name = path.c_str() + path.rfind('/') + 1};
    }

    /** noteDangling_, its link read at `at`. */
    void noteDanglingAt_(const EntryAt & at, const std::string & path) {
      struct stat st;
      if (::fstatat(at.folderFd, at.name, &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(st.st_mode)) {
        this->dangling_.insert(path);
      }
    }

    /** Index `path` under its parent dir's child set (if the parent is tracked). */
    void linkToParent_(const std::string & path) {
      if (KNode * const folder = this->folderNode_(path)) {
        folder->children.insert(path);
      }
    }

    /** Drop `path` from its parent dir's child set (if the parent is still tracked). */
    void unlinkFromParent_(const std::string & path) {
      if (KNode * const folder = this->folderNode_(path)) {
        folder->children.erase(path);
      }
    }

    /** Open + register a watch for `root` (descending into directories), its metas into `into`, or classified into
     *  `out` against known_ when given (the one per-path rule). Iterative (explicit stack) so a deep tree can't
     *  overflow the loop thread's stack.
     *
     *  From a member's folder outside the trees (`shallow`) only a watcher root's direct entries are
     *  registered and no other directory is enumerated: kqueue needs an open fd per
     *  watched node, so descending would burn the process fd limit on subtrees that
     *  hold no member. The stack carries a per-entry `enumerate` flag rather than a
     *  depth counter — a root lists its children, its children do not. */
    void add_(const std::string & root, std::vector<RawEvent> * out, std::unordered_map<std::string, FileMeta> & into) {
      struct Entry {
        std::string path;
        KNode * folder;  // whose listing it is from, or that holds the start; null: opened by its path (entryAt_)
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
      // A backend's sightings, as PollWalkBases': each folder's own .git, a known top's removed since too
      // (readFolderAt), and each listed folder holding .git, which this walk's lookups found before any backend saw it.
      GitIgnoreCache * const git = this->ignore_ ? this->ignore_->git.get() : nullptr;
      std::vector<Entry> stack;
      stack.push_back(
        Entry{
          .path = root,
          .folder = rootIsTarget ? nullptr : this->folderNode_(root),
          .enumerate = !shallow || rootIsTarget,
          .depth = 0,
          .belowLink = false,
          .listed = false,
          .info = PollListed(),
        }
      );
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
        if (this->walksStopped_.load(std::memory_order_relaxed)) [[unlikely]] {
          return;  // the watcher is closing (cancelWalks): nothing this walk opens is delivered, beginStop closes it
        }
        const std::string path = std::move(stack.back().path);
        KNode * const folder = stack.back().folder;
        const bool enumerate = stack.back().enumerate;
        const bool belowLink = stack.back().belowLink;
        PollListed info = stack.back().listed ? std::move(stack.back().info) : PollListed{};
        const bool listed = stack.back().listed;
        onPath.resize(stack.back().depth);
        stack.pop_back();
        if (listed && info.meta.link && this->isRoot_(path)) [[unlikely]] {
          // A root at a link this walk does not follow: the root's node follows it; the link is the listing tree's
          // file but where it is a tree root, which no walk lists (rescanDir_ judges it again).
          if (!std::ranges::binary_search(*this->treeRoots_, path)) {
            into[path] = info.meta;
          }
          continue;
        }
        if (this->byPath_.contains(path)) {
          continue;
        }
        // A listed member is followed, as the caller named it, and so is a root linking to a folder or a file;
        // `followSymlinks` governs the rest.
        const bool follow = listed ? this->follow_ || this->isListedMember_(path)
                                   : this->follow_ || (rootIsTarget && path == root) || this->isListedMember_(path);
        const EntryAt at = entryAt_(folder, path);
        if (!listed) {
          const auto read = [&] {
            struct stat st;
            if (::fstatat(at.folderFd, at.name, &st, follow ? 0 : AT_SYMLINK_NOFOLLOW) == 0) {
              poll_listed_from_stat_(st, info);
            }
          };
          read();
          // A root not resolving is walked again at the next check if it is back; one back since the read, read again.
          if (info.kind == PollListed::Kind::NONE && this->askRoot_(path, false) == RootAnswer::Back) {
            read();
          }
        }
        if (info.kind == PollListed::Kind::NONE) {
          if ((this->follow_ || this->isListedMember_(path)) && !(rootIsTarget && path == root)) {
            this->noteDanglingAt_(at, path);  // a missing root is presence's
          }
          continue;
        }
        if (info.kind == PollListed::Kind::OTHER) {
          continue;
        }
        // Following, a folder on its own path is a symlink back to it: a cycle, skipped.
        const auto cycle = [&](std::pair<uint64_t, uint64_t> id) {
          if (!aboveRead) {
            aboveRead = true;
            this->foldersAbove_(root, above);
          }
          return std::ranges::find(above, id) != above.end() || std::ranges::find(onPath, id) != onPath.end();
        };
        const std::pair<uint64_t, uint64_t> listedId{info.dev, info.meta.ino};
        if (info.kind == PollListed::Kind::DIRECTORY && this->follow_ && cycle(listedId)) {
          continue;
        }
        // Watched, `info` becomes the watched object's fstat, taken after its kevent: a change after it is an event,
        // one before it is in it.
        KNode * const node = this->atLimit_ ? nullptr : this->watchNode_(path, folder, info, follow);
        if (node == nullptr && !this->atLimit_) {
          continue;  // a node it may not open: skipped
        }  // past the limit the walk goes on unwatched, so the poll taking over starts from the whole baseline
        const bool isDir = info.kind == PollListed::Kind::DIRECTORY;
        const std::pair<uint64_t, uint64_t> dirId{info.dev, info.meta.ino};
        if (isDir && this->follow_ && dirId != listedId && cycle(dirId)) {  // swapped for a link back since the listing
          std::vector<RawEvent> none;
          this->remove_(node, none, false);
          continue;
        }

        if (!isDir) {
          info.meta.listedOnly = this->isListedMember_(path);  // as statWatchedFile_: a listed path's meta
          if (out != nullptr) {
            this->classifyRead_(path, info.meta, *out);
          } else {
            into[path] = info.meta;
          }
          continue;
        }
        if (this->directories_ && (!shallow || this->isListedMember_(path))) {  // there a folder only as a member
          if (out != nullptr) {
            this->classifyRead_(path, info.meta, *out);
          } else {
            into[path] = info.meta;  // the baseline a rebuild's diff reads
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
        const auto push = [&](std::string && child, const PollListed & pushedEntry) {
          stack.push_back(
            Entry{
              .path = std::move(child),
              .folder = node,
              .enumerate = !shallow,
              .depth = onPath.size(),
              .belowLink = belowLink || pushedEntry.isLink,
              .listed = true,
              .info = pushedEntry,
            }
          );
        };
        if (git != nullptr && !shallow && node != nullptr) {
          git->readFolderAt(path, node->vn->fd);  // before its entries are judged, whatever its path names by now
        }
        const bool keep = this->follow_ && belowLink;
        const auto kept = keep ? listings.find(dirId) : listings.end();
        if (kept != listings.end()) {
          if (this->follow_) {
            onPath.push_back(dirId);
          }
          if (git != nullptr && std::ranges::any_of(kept->second, [](const PollListed & e) {
                return e.name == ".git";
              })) [[unlikely]] {
            git->topSeen(path, true);  // before its entries are judged
          }
          for (const PollListed & keptEntry : kept->second) {
            std::string child = watch_child_path(path, keptEntry.name);
            if (skipped(child, static_cast<int>(keptEntry.kind == PollListed::Kind::DIRECTORY)) == 0) {
              push(std::move(child), keptEntry);
            }
          }
          continue;
        }
        // The folder watched, whatever its path names by now; unwatched past the limit, the path as it was judged.
        DIR * dirStream =
          node != nullptr ? listFolder_(node->vn->fd) : listFolder_(AT_FDCWD, path.c_str(), follow ? 0 : O_NOFOLLOW);
        if (dirStream == nullptr) {
          continue;
        }
        if (this->follow_) {
          onPath.push_back(dirId);
        }
        const int dfd = ::dirfd(dirStream);
        std::vector<PollListed> * listing = keep ? &listings[dirId] : nullptr;
        const size_t pushedFrom = stack.size();
        struct dirent * entry;
        while ((entry = ::readdir(dirStream)) != nullptr) {
          const char * name = entry->d_name;
          if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
          }
          bool flipped = false;
          if (git != nullptr && std::strcmp(name, ".git") == 0) [[unlikely]] {
            git->topSeen(path, true, &flipped);
          }
          if (flipped) [[unlikely]] {
            // The entries read before it were judged as the cache knew this folder: judged again under its new rules
            // (nothing is recorded before they are popped).
            stack.resize(pushedFrom);
            if (listing != nullptr) {
              listing->clear();
            }
            ::rewinddir(dirStream);
            continue;
          }
          std::string child = watch_child_path(path, name);
          const int skippedAnyKind = skipped(child, -1);
          bool skip = skippedAnyKind > 0;
          if (skip && (listing == nullptr)) {
            continue;
          }
          PollListed entryInfo;
          struct stat st;
          // A member is followed as the caller named it.
          if (::fstatat(dfd, name, &st, this->follow_ || this->isListedMember_(child) ? 0 : AT_SYMLINK_NOFOLLOW) == 0) {
            poll_listed_from_stat_(st, entryInfo);
          }
          if (entry->d_type == DT_LNK) {
            entryInfo.isLink = true;
          } else if (entry->d_type == DT_UNKNOWN && this->follow_ && entryInfo.kind == PollListed::Kind::DIRECTORY) {
            struct stat lst;
            entryInfo.isLink = ::fstatat(dfd, name, &lst, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(lst.st_mode);
          }
          if (skippedAnyKind < 0) [[unlikely]] {
            skip = skipped(child, static_cast<int>(entryInfo.kind == PollListed::Kind::DIRECTORY)) > 0;
          }
          if (!skip) {
            push(std::move(child), entryInfo);
          }
          if (listing != nullptr) {
            entryInfo.name = name;
            listing->push_back(std::move(entryInfo));
          }
        }
        ::closedir(dirStream);
      }
    }
    /** The (dev, ino) of each folder from `path`'s outermost root down to its parent: a watched one's from its node,
     *  others (a nested root added before the roots over it) by a stat. */
    void foldersAbove_(const std::string & path, std::vector<std::pair<uint64_t, uint64_t>> & above) {
      if (!this->roots_) {
        return;
      }
      const std::string rel = watch_root_rel_base(*this->roots_, path);
      std::string ancestor = path;
      for (size_t levels = rel.empty() ? 0 : std::count(rel.begin(), rel.end(), '/') + 1; levels > 0; --levels) {
        ancestor.resize(watch_parent_folder_len(ancestor));
        const auto it = this->byPath_.find(ancestor);
        struct stat st;
        const auto read = [&] {
          return ::stat(ancestor.c_str(), &st) == 0;
        };
        if (it != this->byPath_.end()) {
          above.push_back(it->second->dirId);
        } else if (read() || (this->askRoot_(path, true) == RootAnswer::Back && read())) {
          above.emplace_back(static_cast<uint64_t>(st.st_dev), static_cast<uint64_t>(st.st_ino));
        }
      }
    }

    /** Watch `path` (entryAt_), stat'd as `info`, through links when `follow`: by another path's vnode of it, else
     *  opened; `info` becomes the watched object's fstat. Null when it cannot; at the limit (the process's or the
     *  budget) the core is asked to swap to polling and no more watch calls are made. */
    KNode * watchNode_(const std::string & path, KNode * folder, PollListed & info, bool follow) {
      struct stat st;
      const std::pair<uint64_t, uint64_t> listedId{info.dev, info.meta.ino};
      if (KVnode * shared = this->liveVnode_(listedId, st)) {
        poll_listed_from_stat_(st, info);
        return this->attach_(path, shared, info.kind == PollListed::Kind::DIRECTORY, shared->id, folder);
      }
      const EntryAt at = entryAt_(folder, path);
      int fd = -1;
      if (fdsHeld_.fetch_add(1, std::memory_order_relaxed) < this->fdBudget_) {  // reserved first: watchers on other
                                                                                 // threads
        // the OS or library flags are int macros
        // NOLINTNEXTLINE(bugprone-signed-bitwise)
        fd = ::openat(
          at.folderFd,
          at.name,
          KQUEUE_OPEN_FLAGS |
            (follow             ? 0
               : info.meta.link ? KQUEUE_LINK_FLAGS
                                : O_NOFOLLOW)
        );
      } else {
        errno = EMFILE;
      }
      if (fd < 0) {
        fdsHeld_.fetch_sub(1, std::memory_order_relaxed);
        if (errno == ENOENT && follow && !this->isRoot_(path)) {
          this->noteDanglingAt_(at, path);  // a followed link's target went since its stat: no event of the link's
          return nullptr;
        }
        // A link now where the stat saw none (ELOOP; FreeBSD EMLINK): its folder's rescan reads it.
        if ((follow || (errno != ELOOP && errno != EMLINK)) && this->reportWatchFailure_(errno, "open", path)) {
          this->atLimit_ = true;
          this->w_->requestFallback();
        }
        return nullptr;
      }
      const uintptr_t gen = ++this->vnodeGen_;
      struct kevent kev;
      // kevent carries the generation back through its void * udata
      // NOLINTNEXTLINE(performance-no-int-to-ptr)
      EV_SET(&kev, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, VNODE_FFLAGS, 0, reinterpret_cast<void *>(gen));
      ::kevent(this->fd_, &kev, 1, nullptr, 0, nullptr);
      // After the kevent: a change from here on is an event on it, one before it is in this stat.
      if (::fstat(fd, &st) != 0 || (!S_ISDIR(st.st_mode) && !S_ISREG(st.st_mode) && !S_ISLNK(st.st_mode))) {
        closeNodeFd_(fd);  // not a file, folder or link not followed: swapped in since the listing
        return nullptr;
      }
      poll_listed_from_stat_(st, info);
      const std::pair<uint64_t, uint64_t> id{info.dev, info.meta.ino};
      KVnode * shared = id != listedId ? this->liveVnode_(id, st) : nullptr;
      if (shared != nullptr) {  // swapped since the stat for an object already watched: one fd for it
        closeNodeFd_(fd);
        return this->attach_(path, shared, info.kind == PollListed::Kind::DIRECTORY, id, folder);
      }
      auto * vnode = new KVnode{.fd = fd, .gen = gen, .id = id, .nodes = {}};
      this->byVnode_[id] = vnode;  // replaces a deleted one (liveVnode_ declined it): its fd closes with its last path
      this->byFd_.emplace(fd, vnode);
      return this->attach_(path, vnode, info.kind == PollListed::Kind::DIRECTORY, id, folder);
    }

    /** The open vnode watching (dev, ino), when it still names a file that exists, its fstat into `st`: a deleted
     *  one whose events are still queued keeps its fd until they remove its paths, and an inode number freed
     *  meanwhile may be reused. */
    KVnode * liveVnode_(std::pair<uint64_t, uint64_t> id, struct stat & st) const {
      const auto it = this->byVnode_.find(id);
      return it != this->byVnode_.end() && ::fstat(it->second->fd, &st) == 0 && st.st_nlink > 0 ? it->second : nullptr;
    }

    KNode * attach_(
      const std::string & path, KVnode * vnode, bool isDir, std::pair<uint64_t, uint64_t> dirId, KNode * folder
    ) {
      auto * node = new KNode{.path = path, .vn = vnode, .isDir = isDir, .children = {}, .dirId = dirId};
      vnode->nodes.push_back(node);
      this->byPath_.emplace(path, node);
      if (folder != nullptr) {
        folder->children.insert(path);
      }
      return node;
    }

    /** A listing of the folder `rel` names from `dirFd`, opened with `flags` added; null when it is no folder. */
    static DIR * listFolder_(int dirFd, const char * rel, int flags) {
      // the OS or library flags are int macros
      // NOLINTNEXTLINE(bugprone-signed-bitwise)
      const int fd = ::openat(dirFd, rel, O_RDONLY | O_DIRECTORY | O_CLOEXEC | flags);
      DIR * const dirStream = fd >= 0 ? ::fdopendir(fd) : nullptr;
      if (dirStream == nullptr && fd >= 0) {
        ::close(fd);
      }
      return dirStream;
    }

    /** A listing of the folder a node's `fd` watches, whatever its path names by now. */
    static DIR * listFolder_(int fd) { return listFolder_(fd, ".", 0); }

    static void closeNodeFd_(int fd) {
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
        out.push_back(RawEvent{.path = node->path, .type = WatchEventType::Delete, .isDir = node->isDir});
      }
      this->unlinkFromParent_(node->path);
      this->known_.erase(node->path);
      KVnode * vnode = node->vn;
      vnode->nodes.erase(std::ranges::find(vnode->nodes, node));
      if (vnode->nodes.empty()) {  // its last path: the fd closes
        const auto it = this->byVnode_.find(vnode->id);
        if (it != this->byVnode_.end() && it->second == vnode) {  // not when a newer vnode took its id
          this->byVnode_.erase(it);
        }
        this->byFd_.erase(vnode->fd);
        closeNodeFd_(vnode->fd);
        delete vnode;
      }
      this->byPath_.erase(node->path);
      delete node;
    }

   protected:
    /** Every node under an outer prefix closed silently; its known_ entries the caller (rediffUnits_, removeSubtree_)
     *  already took. */
    void unwatchUnder_(const std::vector<std::string> & outer) override {
      std::vector<KNode *> under;
      for (const auto & kv : this->byPath_) {
        if (unit_covering_(outer, kv.first) != nullptr) {
          under.push_back(kv.second);
        }
      }
      std::vector<RawEvent> none;
      for (KNode * node : under) {
        this->remove_(node, none, false);
      }
    }
    /** A walk unit's (or a reached folder's) nodes opened, its metas into `fresh`. */
    bool watchScan_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) override {
      this->add_(path, nullptr, fresh);
      return this->byPath_.contains(path);
    }
    /** A listed file opens a node of its own. */
    void readMember_(const std::string & member, std::unordered_map<std::string, FileMeta> & out) override {
      this->add_(member, nullptr, out);
    }
    /** A link a walk lists as a file: its own node, as add_ opens one for a link it meets. */
    void watchScanLink_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) override {
      this->add_(path, nullptr, fresh);
    }

   private:
    /** A rebuild's root: its nodes opened, its metas into known_ (readRoot_). */
    void addRoot_(const std::string & root) {
      this->readRoot_(root, [&] {
        this->add_(root, nullptr, this->known_);
        return this->atLimit_ || this->byPath_.contains(root);
      });
    }

    void removeAll_() {
      for (const auto & kv : this->byFd_) {  // every vnode, a replaced one too
        closeNodeFd_(kv.first);
        delete kv.second;
      }
      for (const auto & kv : this->byPath_) {
        delete kv.second;
      }
      this->byPath_.clear();
      this->byVnode_.clear();
      this->byFd_.clear();
      this->dangling_.clear();
    }

   protected:
    /** Files mode: the nodes of removed members and roots closed, added ones opened and baselined silently (as at
     *  start()); kept nodes untouched, so nothing is reported for them. Leaves the nodes `rearm_` would open. */
    void retargetMembers_(
      const std::vector<std::string> & oldRoots, const std::unordered_set<std::string> & oldMembers
    ) override {
      const auto & roots = *this->roots_;
      const auto & members = *this->members_;
      std::vector<RawEvent> none;
      for (const auto & member : oldMembers) {
        if (members.contains(member)) {
          continue;
        }
        this->dangling_.erase(member);
        const auto it = this->byPath_.find(member);
        if (it != this->byPath_.end() && !this->isRoot_(member)) {
          this->remove_(it->second, none, false);
        } else {
          this->known_.erase(member);  // a root's node stays: only its entry as a member goes
        }
      }
      // Deepest first, as rearm_: a root that is a member folder of a shallower root is listed as a root.
      std::vector<const std::string *> added;
      for (const auto & root : roots) {
        if (!std::ranges::binary_search(oldRoots, root)) {
          added.push_back(&root);
        }
      }
      std::ranges::sort(added, [](const std::string * lhs, const std::string * rhs) {
        return lhs->size() > rhs->size();
      });
      for (const std::string * root : added) {
        if (this->byPath_.contains(*root)) {
          this->unlinkFromParent_(*root);  // a member folder now a root: its members are added below
        } else {
          this->addRoot_(*root);
        }
      }
      // After the added roots: a parent that is one of them has its node now.
      for (const auto & root : oldRoots) {
        const auto it = std::ranges::binary_search(roots, root) ? this->byPath_.end() : this->byPath_.find(root);
        if (it == this->byPath_.end()) {
          continue;
        }
        if (members.contains(root)) {
          this->linkToParent_(root);  // a member folder of its parent's root, as rearm_ leaves it
        } else {
          this->remove_(it->second, none, false);  // the members in it went above
        }
      }
      for (const auto & member : members) {
        if (oldMembers.contains(member)) {
          continue;
        }
        FileMeta meta;
        struct stat st;
        if (!this->byPath_.contains(member)) {
          this->add_(member, nullptr, this->known_);
        } else if (this->statEntry_(member, true, st) && poll_member_meta(st, this->directories_, meta)) {
          this->known_[member] = meta;  // a root's node, a member folder now: its entry as one, as add_ records it
        }
      }
    }

    void rearm_() override {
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
        std::ranges::sort(order, [](const std::string * lhs, const std::string * rhs) {
          return lhs->size() > rhs->size();
        });
        for (const std::string * root : order) {
          this->addRoot_(*root);
        }
      }
    }

   private:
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
