#ifndef _FAST_FS_HASH_WATCH_WIN32_BACKEND_H
#define _FAST_FS_HASH_WATCH_WIN32_BACKEND_H

/**
 * Windows ReadDirectoryChangesW backend.
 *
 * libuv's IOCP is private, so we run one dedicated worker thread per watcher
 * servicing our own completion port. Each root directory is opened with
 * FILE_FLAG_OVERLAPPED and watched recursively (bWatchSubtree = TRUE); the
 * thread blocks in GetQueuedCompletionStatus, parses FILE_NOTIFY_INFORMATION
 * records, classifies each path (re-stat + meta-gate, same as the FSEvents
 * backend), and hands batches to the core via `pushEventsFromBackendThread()`
 * (lock-guarded inbox + the core's uv_async). A folder or link entry added, removed
 * or renamed gets no record for what is under it: its subtree is rescanned. A
 * zero-byte completion means the kernel dropped notifications → we rescan that root. A record spells a path as its
 * opener did: an 8.3 short name is reported by its long name, and one already gone rescans that root as a drop does.
 *
 * An open directory handle forbids renaming any folder above it. Each handle holds a read-handle oplock: a rename
 * or delete of its folder or one above breaks it to read-only, and closing the handle (the acknowledgement) lets
 * that rename run. A change inside breaks it to none: acknowledged at once and asked for again OPLOCK_REGRANT_MS
 * later, so a burst of writes costs one break. A root without a working handle (a rename above closed it, another
 * program holds its folder without sharing, its read stopped) is opened again at the next check and rescanned; one
 * whose first read Windows refuses (a volume without change notification) hands the watcher over to polling.
 *
 * A target change of trees without followSymlinks, or of listed files alone, closes, opens and walks only what changed,
 * on the watcher thread; the other handles read on. A change of the listed files beside trees walks the baseline
 * again; any other target change, and a root moved, reopen every handle, armed before the walk.
 *
 * Teardown sets a stop flag, cancels pending reads, posts a wake packet, joins
 * the thread, then closes the handles — fully synchronous, so no completion can
 * be delivered after stop.
 */

#ifdef _WIN32

#  include "SnapshotBackendBase.h"  // known_ + classifyFile_ (base); poll_* / watch_scan_roots via PollBackend

#  include <process.h>
#  include <winioctl.h>  // FSCTL_REQUEST_OPLOCK

#  include <algorithm>
#  include <atomic>
#  include <cwchar>
#  include <mutex>
#  include <string>
#  include <unordered_map>
#  include <vector>

namespace fast_fs_hash {

  class Win32Backend final : public SnapshotBackendBase {
   public:
    explicit Win32Backend(Watcher * w) noexcept : SnapshotBackendBase(w) {}

    ~Win32Backend() override { this->stopInternal_(); }

    void start() override {
      this->refreshConfig_();
      const bool opened = this->openRoots_();
      this->baselineFollowing_();
      this->w_->reportSince(this->known_);  // before run_(): the watcher thread owns known_ from then
      if (opened) {
        this->run_();
      }
    }

    /** Trees without followSymlinks, or listed files alone: only what changed is closed, opened and walked, on the
     *  watcher thread (retargetDelta_), a kept root's handle reading on; any other change reopens every handle. */
    void onTargetsChanged() override {
      if (!this->deltaApplies_() || !this->onThread_(TARGETS_KEY)) {
        this->rewatchAll_();
      }
    }

    /** A root moved: its handle may watch a folder no longer at its path, so every handle is reopened. */
    void onPresenceChanged(const std::vector<std::string> & /*moved*/, bool /*targetsChanged*/) override {
      this->rewatchAll_();
    }

    /** Every handle reopened, then a new baseline; what changed before it, unread by the old handles, comes from the
     *  diff over the paths both sets watch. */
    void rewatchAll_() {
      this->stopInternal_();
      WatchBaseline old = this->takeBaseline();
      this->refreshConfig_();
      const bool opened = this->openRoots_();
      this->baselineFollowing_();
      std::vector<RawEvent> out;
      this->diffKept_(old, out);
      this->pushEvents_(out);  // before the new handles' events
      if (opened) {
        this->run_();
      }
      if (const uint64_t seq = this->w_->barrierOutstanding()) {
        this->requestBarrier(seq);  // its packet went with the old port
      }
    }

    bool beginStop() override {
      this->stopInternal_();
      return true;  // fully synchronous (thread joined)
    }

    int handleCount() const override { return 0; }  // delivery uses the core's uv_async
    void closeHandles() override {}

    /** At each check (before a flush()'s barrier too), on the watcher thread: each root without a working handle
     *  opened again and rescanned, the followed links resolved, the rule files no tree event reaches checked. */
    void checkResolutions(bool /*barrier*/) override {
      if (this->thread_ != 0) {
        PostQueuedCompletionStatus(this->iocp_, 0, RESOLUTIONS_KEY, nullptr);
      }
    }

    /** Run on the watcher thread, which reads `known_` and the members; the loop waits. Listed files alone change per
     *  delta, as a target change; with trees too the members are baselined again. */
    void onMembersChanged() override {
      if (this->thread_ == 0) {
        SnapshotBackendBase::onMembersChanged();  // no watcher thread to race
        return;
      }
      if (!this->onThread_(this->deltaApplies_() ? TARGETS_KEY : MEMBERS_KEY)) {
        this->stopInternal_();
        const bool opened = this->openRoots_();
        std::vector<RawEvent> out;
        this->rebaselineMembersFollowing_(out);
        this->pushEvents_(out);
        if (opened) {
          this->run_();
        }
        if (const uint64_t seq = this->w_->barrierOutstanding()) {
          this->requestBarrier(seq);  // its packet went with the old port
        }
      }
    }

    /** A packet on the completion port, met on the watcher thread at its second pass: a change notified before the
     *  call completes a read whose packet comes first, or is held by the kernel until its read is armed again, which
     *  happens before the first pass. A change Windows has not notified (a file still open) is not waited for. */
    void requestBarrier(uint64_t seq) override {
      if (this->thread_ == 0) {
        this->w_->barrierMet(seq);  // no watcher thread: nothing is watched
      } else if (!PostQueuedCompletionStatus(this->iocp_, 0, BARRIER_KEY, nullptr)) {
        this->stopInternal_();
        const bool opened = this->openRoots_();
        std::vector<RawEvent> out;
        this->rescanAllFollowing_(out);
        this->pushEvents_(out);
        if (opened) {
          this->run_();
        }
        this->w_->barrierMet(seq);
      }
    }

   private:
    struct WatchDir {
      HANDLE dir = INVALID_HANDLE_VALUE;  // closed by the watcher thread, under armMu_, when a rename above needs it
      OVERLAPPED ov{};
      OVERLAPPED oplockOv{};  // the oplock request: completes when it breaks
      OVERLAPPED ackOv{};
      REQUEST_OPLOCK_OUTPUT_BUFFER oplockOut{};
      REQUEST_OPLOCK_OUTPUT_BUFFER ackOut{};
      ULONGLONG regrantAt = 0;  // GetTickCount64() when the oplock is asked for again; 0: not due
      std::string path;  // absolute, forward-slash — the watched directory
      std::string file;  // non-empty = single-file root: only this abs path is reported
      std::string report;  // a file root that is a link: the root, which `file` (its target) is reported as
      std::string
        target;  // a followed link's target no root covers (wantedExtra_): its records by the links' spellings
      size_t root = NO_ROOT;  // a root's handle: its index in roots_ (rootReal_), set again at each delta
      int ops = 0;  // its read and oplock requests not drained yet: a closed handle is freed at 0
      alignas(DWORD) char buf[64 * 1024];
    };

    static constexpr size_t NO_ROOT = SIZE_MAX;

    static constexpr ULONG_PTR BARRIER_KEY = 1;  // never a WatchDir address
    static constexpr ULONG_PTR MEMBERS_KEY = 2;
    static constexpr ULONG_PTR RESOLUTIONS_KEY = 3;
    static constexpr ULONG_PTR BARRIER_MET_KEY = 4;  // a barrier's second pass, its OVERLAPPED pointer the seq asked
    static constexpr ULONG_PTR TARGETS_KEY = 5;  // retargetDelta_, its OVERLAPPED pointer the event the loop waits on
    static constexpr ULONGLONG OPLOCK_REGRANT_MS = 16;  // at once makes writers 1.3-1.7x slower; 16 ms: no difference

    static constexpr DWORD NOTIFY_FILTER = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
      FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_CREATION |
      FILE_NOTIFY_CHANGE_ATTRIBUTES;

    /** The port and every root's handle, armed before the walk that baselines them: a change after the walk read a
     *  path waits in the port for the thread (run_). False when the port cannot be made (polling takes over). */
    bool openRoots_() {
      this->stop_.store(false, std::memory_order_relaxed);
      this->iocp_ = CreateIoCompletionPort(INVALID_HANDLE_VALUE, nullptr, 0, 0);
      if (!this->iocp_) {
        this->w_->reportError("fast-fs-hash: CreateIoCompletionPort failed");
        this->w_->requestFallback();  // nothing watched: polling takes over from the baseline
        return false;
      }
      if (this->roots_) {
        for (size_t i = 0; i < this->roots_->size(); ++i) {
          this->openRoot_(i);
        }
      }
      return true;
    }

    /** After the walk: the followed targets beyond the roots watched (their links are the walk's), and the watcher
     *  thread started on what the handles queued meanwhile. */
    void run_() {
      this->resolveRootRealIfNeeded_();  // the targets a root covers get no handle of their own
      this->watchExtra_();
      unsigned tid = 0;
      this->thread_ = _beginthreadex(nullptr, 64 * 1024, threadEntry_, this, 0, &tid);
      if (this->thread_ == 0) {
        // No servicing thread → armed reads would never drain. Surface it instead
        // of silently delivering nothing; stopInternal_ cleans up the handles.
        this->w_->reportError("fast-fs-hash: failed to start the Win32 watcher thread");
        this->w_->requestFallback();
      }
    }

    /** Open the handle of root `i` (roots_), armed: a folder's own (a link to a folder opens its target); a missing
     *  root's none (the root checks watch it once it appears). */
    void openRoot_(size_t i) {
      const std::string & root = (*this->roots_)[i];
      const std::wstring wroot = poll_widen_(root);
      const DWORD attr = GetFileAttributesW(wroot.c_str());
      if (attr == INVALID_FILE_ATTRIBUTES) {
        return;
      }
      if (attr & FILE_ATTRIBUTE_DIRECTORY) {
        this->openDir_(root, {}, {}, i, {});
        return;
      }
      // ReadDirectoryChangesW needs a directory handle: a file root watches its folder, filtered to the file; one
      // that is a link, its target's folder, filtered to the target and reported as the root.
      std::string file = root;
      std::string report;
      if (watch_win_is_link(wroot, attr) && watch_realpath(root.c_str(), file)) {
        report = root;
      }
      if (const size_t folder = watch_parent_folder_len(file)) {
        this->openDir_(file.substr(0, folder), file, std::move(report), i, {});
      }
    }

    /** The root a root's handle is for: a file root's (`report` when it is a link), else its folder. */
    static const std::string & rootOf_(const WatchDir * wd) {
      return !wd->report.empty() ? wd->report : (wd->file.empty() ? wd->path : wd->file);
    }

    /** Run `key`'s work on the watcher thread (it owns the handles and `known_`), the loop waiting: false when the
     *  packet cannot be posted. */
    bool onThread_(ULONG_PTR key) {
      HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      const bool posted = done && PostQueuedCompletionStatus(this->iocp_, 0, key, reinterpret_cast<LPOVERLAPPED>(done));
      if (posted) {
        WaitForSingleObject(done, INFINITE);
      }
      if (done) {
        CloseHandle(done);
      }
      return posted;
    }

    /** Whether the target change in the config now can be made per delta: the watcher thread runs, and it keeps to
     *  trees without followSymlinks or to listed files alone (mixedChange_ is symmetric: the new config stands in for
     *  the old there). The fields read are written only while the loop waits or the thread is stopped. */
    bool deltaApplies_() {
      if (this->thread_ == 0) {
        return false;
      }
      const WatchConfigSnapshot cfg = this->w_->snapshotConfig();
      return !this->mixedChange_(WatchBaseline{{}, cfg.roots, cfg.members, cfg.treeRoots}) &&
        (cfg.members || !cfg.followSymlinks);
    }

    /** The target change per delta (watcher thread), kept handles reading on: trees re-walk the walk units that
     *  changed (rediffUnits_, through unwatchUnder_ and watchScan_); listed files open and close the folders that
     *  changed, then baseline the added members (rediffMembers_). What changed where both sets watch goes to `out`. */
    void retargetDelta_(std::vector<RawEvent> & out) {
      this->reopenRoots_(out);  // first, by the old targets: the delta opens only what it changes, without a rescan
      WatchBaseline old = this->takeBaseline();
      std::vector<std::string> oldReal = std::move(this->rootReal_);
      this->refreshConfig_();
      this->known_ = std::move(old.known);
      if (!this->members_) {
        this->resolveRootReal_();
        this->deriveCuts_();
        this->rediffUnits_(old.roots, oldReal, out);
        this->rewatchRoots_();
        return;
      }
      if (*old.roots == *this->roots_) {
        this->rootReal_ = std::move(oldReal);  // before takeMemberLinks_, whose setFollowed_ derives the cuts from them
      }
      this->rewatchRoots_();
      const std::unordered_set<std::string> & oldMembers = *old.members;
      this->rediffMembers_(oldMembers);
      std::vector<std::string> added;
      this->takeMemberLinks_(added, [&oldMembers](const std::string & m) {
        return !oldMembers.count(m);
      });
      this->resolveRootRealIfNeeded_();
      for (const auto & f : this->followed_) {
        added.push_back(f.first);  // a kept link whose target a dropped folder covered: read once its handle opens
      }
      this->followTargets_(added, out);
    }

    /** Each root without a working handle opened again (armed), then rescanned with the listed links under it: what
     *  changed while nothing watched it. A root still missing has none: the root checks report it. */
    void reopenRoots_(std::vector<RawEvent> & out) {
      std::vector<WatchDir *> opened;
      this->rewatchRoots_(&opened);
      std::vector<std::string> dirs;
      for (WatchDir * wd : opened) {
        if (!wd->file.empty()) {
          this->classifyFile_(wd->report.empty() ? wd->file : wd->report, out);  // a file root
        } else {
          dirs.push_back(wd->path);
        }
      }
      if (dirs.empty()) {
        return;
      }
      std::sort(dirs.begin(), dirs.end());
      std::vector<std::string> added;
      if (!this->followsLinks_()) {
        this->rescanSubtreesAndDiff_(dirs, out);
      } else if (this->rescanFollowing_(dirs, out, added)) {
        this->followTargets_(added, out);
      }
      if (this->members_) {
        this->refreshMemberLinks_(dirs, out);
      }
    }

    /** Each root handle's index set to its root's place in roots_ now, the handles of roots gone closed, and each root
     *  with none opened: a root nested in a re-walked unit (its unit's handle, armed before the walk, covered it
     *  meanwhile), or an added one: into `opened` when given. */
    void rewatchRoots_(std::vector<WatchDir *> * opened = nullptr) {
      const std::vector<std::string> & roots = *this->roots_;
      std::vector<char> open(roots.size(), 0);
      const std::vector<WatchDir *> dirs = this->dirs_;  // retire_ erases from dirs_
      for (WatchDir * wd : dirs) {
        if (!wd->target.empty() || wd->dir == INVALID_HANDLE_VALUE) {
          continue;
        }
        const auto it = std::lower_bound(roots.begin(), roots.end(), rootOf_(wd));
        if (it == roots.end() || *it != rootOf_(wd)) {
          this->retire_(wd);  // a root dropped; one in a re-walked unit is closed already
          continue;
        }
        wd->root = static_cast<size_t>(it - roots.begin());
        open[wd->root] = 1;
      }
      for (size_t i = 0; i < roots.size(); ++i) {
        if (!open[i]) {
          const size_t n = this->dirs_.size();
          this->openRoot_(i);
          if (opened && this->dirs_.size() > n) {
            opened->push_back(this->dirs_.back());  // openDir_ appends the one it opened, a root's kept
          }
        }
      }
    }

    /** The root handles under the walk units that changed, closed: rediffUnits_ then watches what the new roots see
     *  there (watchScan_, rewatchRoots_). */
    void unwatchUnder_(const std::vector<std::string> & outer) override {
      const std::vector<WatchDir *> dirs = this->dirs_;
      for (WatchDir * wd : dirs) {
        if (wd->target.empty() && unit_covering_(outer, rootOf_(wd))) {
          this->retire_(wd);
        }
      }
    }

    /** A root's handle opened and armed before its walk reads what it covers; a folder another root's walk reaches
     *  is covered by that root's handle. */
    void watchScan_(const std::string & path, std::unordered_map<std::string, FileMeta> & fresh) override {
      const std::vector<std::string> & roots = *this->roots_;
      const auto it = std::lower_bound(roots.begin(), roots.end(), path);
      if (
        it != roots.end() && *it == path &&
        std::none_of(this->dirs_.begin(), this->dirs_.end(), [&path](const WatchDir * wd) {
          return wd->target.empty() && wd->dir != INVALID_HANDLE_VALUE && rootOf_(wd) == path;
        })
      ) {
        this->openRoot_(static_cast<size_t>(it - roots.begin()));
      }
      SnapshotBackendBase::watchScan_(path, fresh);
    }

    /** Close `wd`'s handle; freed now when no request of its own is pending, else by opDone_ once they drained. */
    void retire_(WatchDir * wd) {
      this->closeDir_(wd);
      if (wd->ops == 0) {
        this->free_(wd);
      }
    }

    void free_(WatchDir * wd) {
      this->regrants_.erase(std::remove(this->regrants_.begin(), this->regrants_.end(), wd), this->regrants_.end());
      {
        std::lock_guard<std::mutex> lk(this->armMu_);
        this->dirs_.erase(std::remove(this->dirs_.begin(), this->dirs_.end(), wd), this->dirs_.end());
      }
      delete wd;
    }

    /** Open and arm a handle on `dirPath` (watcher thread, or before it runs). A followed target's that cannot be armed
     *  is closed, its links read again at the next check. */
    void openDir_(const std::string & dirPath, std::string file, std::string report, size_t root, std::string target) {
      const std::wstring wdir = poll_widen_(dirPath);
      HANDLE h = wdir.empty() ? INVALID_HANDLE_VALUE
                              : CreateFileW(
                                  wdir.c_str(),
                                  FILE_LIST_DIRECTORY,
                                  FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                  nullptr,
                                  OPEN_EXISTING,
                                  FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                                  nullptr
                                );
      if (h == INVALID_HANDLE_VALUE) {
        return;
      }
      auto * wd = new WatchDir();
      wd->dir = h;
      wd->path = dirPath;
      wd->file = std::move(file);
      wd->report = std::move(report);
      wd->target = std::move(target);
      wd->root = root;
      CreateIoCompletionPort(h, this->iocp_, reinterpret_cast<ULONG_PTR>(wd), 0);
      bool armed = false;
      {
        std::lock_guard<std::mutex> lk(this->armMu_);  // a stop cancels every handle in dirs_, this one too, or forbids
        this->dirs_.push_back(wd);
        armed = !this->stop_.load(std::memory_order_relaxed) && this->armRead_(wd);
      }
      const DWORD err = armed ? 0 : GetLastError();
      if (armed) {
        ++this->outstanding_;
        ++wd->ops;
        if (!this->requestOplock_(wd)) {
          this->scheduleRegrant_(wd, WATCH_PRESENCE_INTERVAL_MS);
        }
      } else if (this->stop_.load(std::memory_order_relaxed)) {
        return;
      } else if (!wd->target.empty()) {
        this->dropTarget_(wd);
      } else if (err != ERROR_INVALID_FUNCTION && err != ERROR_NOT_SUPPORTED) {
        // The folder going away meanwhile, say: opened again at the next check. TODO(T85): an error that persists
        // retires the root at every check, never watched, never reported; report it once and poll that root.
        this->retire_(wd);
      } else {
        if (!this->failureReported_) {
          this->failureReported_ = true;
          this->w_->reportError(
            "fast-fs-hash: ReadDirectoryChangesW " + dirPath + ": error " + std::to_string(err) + ", polling takes over"
          );
        }
        this->w_->requestFallback();  // the file system has no change notification: nothing can watch this root here
      }
    }

    /** A followed target's handle that cannot read or whose folder moved: closed, freed once idle (by opDone_ while a
     *  packet of its own is being handled), its links read again at the next check. */
    void dropTarget_(WatchDir * wd) {
      this->relinkUnder_(wd->target);
      this->retire_(wd);
    }

    /** A handle for a followed target no root covers: a folder's, recursive; a file's folder, filtered to it. */
    void openTarget_(const std::string & target) {
      FileMeta fm;
      if (!poll_stat_(target.c_str(), false, fm)) {
        return;  // gone: its links dangle, followed once they resolve
      }
      if (fm.isDir) {
        this->openDir_(target, {}, {}, NO_ROOT, target);
      } else if (const size_t folder = watch_parent_folder_len(target)) {
        this->openDir_(target.substr(0, folder), target, {}, NO_ROOT, target);
      }
    }

    /** Close `wd`'s handle (watcher thread): its requests' packets still come. */
    void closeDir_(WatchDir * wd) {
      std::lock_guard<std::mutex> lk(this->armMu_);
      if (wd->dir != INVALID_HANDLE_VALUE) {
        CancelIoEx(wd->dir, nullptr);
        CloseHandle(wd->dir);
        wd->dir = INVALID_HANDLE_VALUE;
      }
    }

    /** One of `wd`'s requests drained: a closed handle with none left is freed. */
    void opDone_(WatchDir * wd) {
      --this->outstanding_;
      if (--wd->ops == 0 && wd->dir == INVALID_HANDLE_VALUE) {
        this->free_(wd);
      }
    }

    /** The followed targets beyond the roots get a handle each, those no longer wanted closed (watcher thread). */
    bool watchExtra_() override {
      if (!this->iocp_) {
        return false;
      }
      this->resolveRootRealIfNeeded_();
      std::vector<std::string> want = this->wantedExtra_();
      std::vector<WatchDir *> open;
      for (WatchDir * wd : this->dirs_) {  // only this thread changes dirs_ once launched
        if (!wd->target.empty() && wd->dir != INVALID_HANDLE_VALUE) {
          open.push_back(wd);
        }
      }
      for (WatchDir * wd : open) {
        if (!std::binary_search(want.begin(), want.end(), wd->target)) {
          this->closeDir_(wd);  // freed once its packets drained
        }
      }
      for (const std::string & target : want) {
        if (std::none_of(open.begin(), open.end(), [&](const WatchDir * wd) {
              return wd->target == target && wd->dir != INVALID_HANDLE_VALUE;
            })) {
          this->openTarget_(target);
        }
      }
      this->watchedExtra_ = std::move(want);
      return true;
    }

    /** A tree root's handle watches its whole tree; a listed file's folder's, which is no tree root, only the folder
     *  and its own entries: enough for a listed link (its target's own entry), never for a link a tree's walk follows
     *  (its target's subtree). */
    bool rootWatchCovers_(size_t i, const std::string & link, const std::string & real) const override {
      if (!SnapshotBackendBase::rootWatchCovers_(i, link, real)) {
        return false;
      }
      const std::vector<std::string> & tree = *this->treeRoots_;
      if (std::binary_search(tree.begin(), tree.end(), (*this->roots_)[i])) {
        return true;
      }
      return !watch_targets_cover(this->treeRoots_, nullptr, link) &&
        (real.size() == this->rootReal_[i].size() || watch_parent_folder_len(real) == this->rootReal_[i].size());
    }

    /** rootReal_ and the cuts, once a followed link or a delta of trees not following links (rediffUnits_ keys units
     *  by them) needs them: one realpath per root. */
    void resolveRootRealIfNeeded_() {
      const bool needed = !this->followed_.empty() || (!this->members_ && !this->follow_);
      if (needed && this->roots_ && this->rootReal_.size() != this->roots_->size()) {
        this->resolveRootReal_();
        this->deriveCuts_();
      }
    }

    /** The baseline, and with links followed the followed set from its walks and the member links (run_ watches
     *  their targets). */
    void baselineFollowing_() {
      this->rootReal_.clear();
      this->setFollowed_({});
      this->dangling_.clear();
      this->relink_.clear();
      this->watchedExtra_.clear();
      const bool walks = this->followsLinks_();
      WalkLinks links;
      this->baselineKnown_(walks ? &links : nullptr);
      std::vector<std::string> added;
      if (walks) {
        this->refollow_(nullptr, links, added);
      }
      if (this->members_) {
        this->takeMemberLinks_(added, [](const std::string &) {
          return true;
        });
      }
      this->resolveRootRealIfNeeded_();
    }

    /** The members re-baselined, the added ones' links read (a kept member's re-point is its own record) and their
     *  targets watched (when the thread runs). */
    void rebaselineMembersFollowing_(std::vector<RawEvent> & out) {
      const std::shared_ptr<const std::unordered_set<std::string>> before = this->members_;
      this->rebaselineMembers_(out);
      std::vector<std::string> added;
      if (this->members_ && this->takeMemberLinks_(added, [&before](const std::string & m) {
            return !before || !before->count(m);
          })) {
        this->followTargets_(added, out);
      }
    }

    /** The links whose target's handle a rename above closed, or whose records overflowed: watched again, then
     *  rescanned (a tree's) or read again (a member's) into `out` (watcher thread). */
    void relinkTargets_(std::vector<RawEvent> & out) {
      if (this->relink_.empty()) {
        return;
      }
      std::sort(this->relink_.begin(), this->relink_.end());
      this->relink_.erase(std::unique(this->relink_.begin(), this->relink_.end()), this->relink_.end());
      std::vector<std::string> tree;
      std::vector<std::string> listed;
      for (std::string & link : this->relink_) {
        (this->isListedMember_(link) ? listed : tree).push_back(std::move(link));
      }
      this->relink_.clear();
      this->watchExtra_();
      std::vector<std::string> added;
      if (!tree.empty() && this->followsLinks_() && this->rescanFollowing_(tree, out, added)) {
        this->followTargets_(added, out);
      }
      if (!listed.empty()) {
        this->refreshMemberLinks_(listed, out);
        for (const std::string & member : listed) {
          this->classifyFile_(member, out);
        }
      }
    }

    /** The followed links whose target is `target` or under it, to relink_. */
    void relinkUnder_(const std::string & target) {
      for (const auto & f : this->followed_) {
        if (watch_root_covers(target, f.second)) {
          this->relink_.push_back(f.first);
        }
      }
    }

    void stopInternal_() {
      if (!this->iocp_ && this->thread_ == 0) {
        return;  // already stopped
      }
      // Set stop and cancel every pending read under the same lock the thread
      // takes to re-arm — so it can't post a fresh (uncancelled) read after this,
      // which would leave `outstanding_` stuck above 0 and hang the join.
      {
        std::lock_guard<std::mutex> lk(this->armMu_);
        this->stop_.store(true, std::memory_order_relaxed);
        if (this->iocp_) {
          for (auto * wd : this->dirs_) {
            if (wd->dir != INVALID_HANDLE_VALUE) {
              CancelIoEx(wd->dir, nullptr);  // the read and the oplock's requests
            }
          }
        }
      }
      if (this->iocp_) {
        PostQueuedCompletionStatus(this->iocp_, 0, 0, nullptr);  // wake a parked GQCS
      }
      if (this->thread_ != 0) {
        WaitForSingleObject(reinterpret_cast<HANDLE>(this->thread_), INFINITE);
        CloseHandle(reinterpret_cast<HANDLE>(this->thread_));
        this->thread_ = 0;
      }
      for (auto * wd : this->dirs_) {
        if (wd->dir != INVALID_HANDLE_VALUE) {
          CloseHandle(wd->dir);
        }
        delete wd;
      }
      this->dirs_.clear();
      this->regrants_.clear();
      if (this->iocp_) {
        CloseHandle(this->iocp_);
        this->iocp_ = nullptr;
      }
      this->outstanding_ = 0;
    }

    /** Ask for a read-handle oplock on `wd`'s handle (watcher thread, or before it runs): false when a conflicting
     *  open refuses it now (ask again later). Refused by the file system (FAT, some network shares): none, as a
     *  watcher without one. */
    bool requestOplock_(WatchDir * wd) {
      REQUEST_OPLOCK_INPUT_BUFFER in{};
      in.StructureVersion = REQUEST_OPLOCK_CURRENT_VERSION;
      in.StructureLength = sizeof(in);
      in.RequestedOplockLevel = OPLOCK_LEVEL_CACHE_READ | OPLOCK_LEVEL_CACHE_HANDLE;
      in.Flags = REQUEST_OPLOCK_INPUT_FLAG_REQUEST;
      std::lock_guard<std::mutex> lk(this->armMu_);
      if (this->stop_.load(std::memory_order_relaxed) || wd->dir == INVALID_HANDLE_VALUE) {
        return true;
      }
      return this->issueOplockIo_(wd, in, wd->oplockOv, wd->oplockOut) != ERROR_OPLOCK_NOT_GRANTED;
    }

    /** One FSCTL_REQUEST_OPLOCK on `wd` (armMu_ held): every call that queues a completion counts as outstanding.
     *  Returns 0 when one is queued, else the error. */
    DWORD issueOplockIo_(
      WatchDir * wd, REQUEST_OPLOCK_INPUT_BUFFER & in, OVERLAPPED & ov, REQUEST_OPLOCK_OUTPUT_BUFFER & out
    ) {
      ZeroMemory(&ov, sizeof(OVERLAPPED));
      out = REQUEST_OPLOCK_OUTPUT_BUFFER{};
      out.StructureVersion = REQUEST_OPLOCK_CURRENT_VERSION;
      out.StructureLength = sizeof(out);
      const BOOL ok = DeviceIoControl(wd->dir, FSCTL_REQUEST_OPLOCK, &in, sizeof(in), &out, sizeof(out), nullptr, &ov);
      const DWORD err = ok ? 0 : GetLastError();
      if (err == 0 || err == ERROR_IO_PENDING) {
        ++this->outstanding_;  // a completion packet comes either way (no FILE_SKIP_COMPLETION_PORT_ON_SUCCESS)
        ++wd->ops;
        return 0;
      }
      return err;
    }

    void scheduleRegrant_(WatchDir * wd, ULONGLONG delayMs) {
      if (wd->regrantAt == 0) {
        this->regrants_.push_back(wd);
      }
      wd->regrantAt = GetTickCount64() + delayMs;
    }

    /** The oplock broke. Its folder or one above is being renamed or deleted (handle caching lost, read kept): the
     *  renamer waits until the handle closes, the root opened again at the next check. A change inside (broken to
     *  none): acknowledged, asked for again later, the read going on. */
    void onOplockBreak_(WatchDir * wd) {
      const DWORD level = wd->oplockOut.NewOplockLevel;
      if (!(level & OPLOCK_LEVEL_CACHE_HANDLE) && (level & OPLOCK_LEVEL_CACHE_READ)) {
        if (!wd->target.empty()) {
          this->dropTarget_(wd);  // a followed target moved: its links dangle or reach another, read at the next check
          return;
        }
        this->retire_(wd);
        return;
      }
      if (wd->oplockOut.Flags & REQUEST_OPLOCK_OUTPUT_FLAG_ACK_REQUIRED) {
        REQUEST_OPLOCK_INPUT_BUFFER ack{};
        ack.StructureVersion = REQUEST_OPLOCK_CURRENT_VERSION;
        ack.StructureLength = sizeof(ack);
        ack.RequestedOplockLevel = level;
        ack.Flags = REQUEST_OPLOCK_INPUT_FLAG_ACK;
        std::lock_guard<std::mutex> lk(this->armMu_);
        if (this->stop_.load(std::memory_order_relaxed) || wd->dir == INVALID_HANDLE_VALUE) {
          return;
        }
        this->issueOplockIo_(wd, ack, wd->ackOv, wd->ackOut);
      }
      if (level == 0) {
        this->scheduleRegrant_(wd, OPLOCK_REGRANT_MS);
      }
    }

    /** Ask again for every oplock due by now; returns the wait until the next one (INFINITE: none due). */
    DWORD regrantDue_() {
      if (this->regrants_.empty()) {
        return INFINITE;
      }
      const ULONGLONG now = GetTickCount64();
      ULONGLONG next = 0;
      size_t kept = 0;
      for (WatchDir * wd : this->regrants_) {
        if (wd->regrantAt <= now) {
          wd->regrantAt = this->requestOplock_(wd) ? 0 : now + WATCH_PRESENCE_INTERVAL_MS;  // refused: no busy retry
        }
        if (wd->regrantAt != 0) {
          this->regrants_[kept++] = wd;
          next = next == 0 || wd->regrantAt < next ? wd->regrantAt : next;
        }
      }
      this->regrants_.resize(kept);
      return kept == 0 ? INFINITE : static_cast<DWORD>(next > now ? next - now : 0);
    }

    /** Every barrier asked up to `asked` met, each oplock due held again first: folders above can be renamed. */
    void metBarrier_(uint64_t asked) {
      for (WatchDir * due : this->regrants_) {
        due->regrantAt = 1;
      }
      this->regrantDue_();
      this->w_->barrierMet(asked);
    }

    static unsigned __stdcall threadEntry_(void * arg) {
      static_cast<Win32Backend *>(arg)->threadMain_();
      return 0;
    }

    void threadMain_() {
      // Run until a stop is requested AND every posted read and oplock request has drained from the IOCP: only then
      // is the kernel done writing each OVERLAPPED and output buffer, so the loop owner can free the WatchDirs.
      while (!this->stop_.load(std::memory_order_relaxed) || this->outstanding_ > 0) {
        DWORD bytes = 0;
        ULONG_PTR key = 0;
        LPOVERLAPPED ov = nullptr;
        const DWORD wait = this->stop_.load(std::memory_order_relaxed) ? INFINITE : this->regrantDue_();
        const BOOL ok = GetQueuedCompletionStatus(this->iocp_, &bytes, &key, &ov, wait);
        if (key == 0) {
          continue;  // stop wake packet, or a regrant's timeout → re-evaluate the loop condition
        }
        if (key == BARRIER_KEY) {
          // Every handle is armed now, so a change made before the barrier was asked but still held by the kernel
          // (its handle was not armed then) has its packet queued ahead of the one posted here.
          const uint64_t asked = this->w_->barrierAsked();
          if (!PostQueuedCompletionStatus(
                this->iocp_, 0, BARRIER_MET_KEY, reinterpret_cast<LPOVERLAPPED>(static_cast<uintptr_t>(asked))
              )) {
            std::vector<RawEvent> out;
            this->rescanAllFollowing_(out);
            this->pushEvents_(out);
            this->metBarrier_(asked);
          }
          continue;
        }
        if (key == BARRIER_MET_KEY) {
          this->metBarrier_(static_cast<uint64_t>(reinterpret_cast<uintptr_t>(ov)));
          continue;
        }
        if (key == MEMBERS_KEY || key == TARGETS_KEY) {
          std::vector<RawEvent> out;
          if (key == TARGETS_KEY) {
            this->retargetDelta_(out);
          } else {
            this->rebaselineMembersFollowing_(out);
          }
          this->pushEvents_(out);
          SetEvent(reinterpret_cast<HANDLE>(ov));
          continue;
        }
        if (key == RESOLUTIONS_KEY) {
          std::vector<RawEvent> out;
          this->reopenRoots_(out);
          this->relinkTargets_(out);
          this->resolveDangling_(out);
          this->checkRuleFiles_();
          this->pushEvents_(out);
          continue;
        }
        auto * wd = reinterpret_cast<WatchDir *>(key);
        if (ov != &wd->ov) {
          if (ok && ov == &wd->oplockOv) {
            this->onOplockBreak_(wd);  // an oplock request broke, or its acknowledgement is done
          }
          this->opDone_(wd);
          continue;
        }
        if (!ok || wd->dir == INVALID_HANDLE_VALUE) {
          // Cancelled (by a close or a stop), or read before its handle closed: what it watched is rescanned or no
          // longer watched. Failed on an open handle (a network session dropped): closed, reopened at the next check.
          if (!ok && wd->dir != INVALID_HANDLE_VALUE && !this->stop_.load(std::memory_order_relaxed)) {
            wd->target.empty() ? this->retire_(wd) : this->dropTarget_(wd);
          }
          this->opDone_(wd);
          continue;
        }
        std::vector<RawEvent> out;
        if (bytes == 0) {
          this->rescanRoot_(wd, out);  // a zero-byte completion: the kernel dropped notifications
        } else {
          this->parseNotifications_(wd, out);
        }
        this->pushEvents_(out);
        // Re-arm under the lock so a concurrent stopInternal_ either cancels the
        // read we post here, or forbids it outright (stop_ already set).
        bool rearmed = false;
        {
          std::lock_guard<std::mutex> lk(this->armMu_);
          if (!this->stop_.load(std::memory_order_relaxed) && wd->dir != INVALID_HANDLE_VALUE) {
            rearmed = this->armRead_(wd);
          }
        }
        if (!rearmed && wd->dir != INVALID_HANDLE_VALUE && !this->stop_.load(std::memory_order_relaxed)) {
          // The read failed: a followed target's links read again, a root opened again, at the next check.
          wd->target.empty() ? this->retire_(wd) : this->dropTarget_(wd);
        }
        if (!rearmed) {
          this->opDone_(wd);  // stopping, closed, or re-arm failed → this read is done
        }
      }
    }

    bool armRead_(WatchDir * wd) {
      ZeroMemory(&wd->ov, sizeof(OVERLAPPED));
      // A file root watches only the direct children of its parent (no subtree). Single-file roots never need the
      // subtree; nor does a member's folder that is no tree root: the members lie directly in it, so a recursive
      // subscription would only deliver events we immediately filter out.
      const bool treeRoot = std::binary_search(this->treeRoots_->begin(), this->treeRoots_->end(), wd->path);
      const BOOL subtree = (wd->file.empty() && (treeRoot || !wd->target.empty())) ? TRUE : FALSE;
      return ReadDirectoryChangesW(
               wd->dir, wd->buf, sizeof(wd->buf), subtree, NOTIFY_FILTER, nullptr, &wd->ov, nullptr
             ) != 0;
    }

    /** Ordinal case-insensitive path compare (NTFS is case-insensitive). */
    static bool pathEquals_(const std::string & a, const std::string & b) {
      if (a == b) {
        return true;  // fast path: exact byte match
      }
      const std::wstring wa = poll_widen_(a);
      const std::wstring wb = poll_widen_(b);
      return CompareStringOrdinal(
               wa.c_str(), static_cast<int>(wa.size()), wb.c_str(), static_cast<int>(wb.size()), TRUE
             ) == CSTR_EQUAL;
    }

    /** As poll_stat_ reads it (a link not followed is a file by its own attributes), from the folder's listing, which
     *  also gives the leaf's spelling on disk: true only when `path` is there as spelled (`spelled` false: the volume
     *  matched it in another case). */
    static bool statSpelled_(const std::string & path, bool follow, FileMeta & meta, bool & spelled, bool * link) {
      const std::wstring w = poll_widen_(path);
      WIN32_FIND_DATAW fd;
      const HANDLE h = w.empty() ? INVALID_HANDLE_VALUE : ::FindFirstFileW(w.c_str(), &fd);
      if (h == INVALID_HANDLE_VALUE) {
        return false;
      }
      ::FindClose(h);
      spelled = path.compare(
                  path.rfind('/') + 1,
                  std::string::npos,
                  poll_narrow_(fd.cFileName, static_cast<int>(std::wcslen(fd.cFileName)))
                ) == 0;
      if (!spelled) {
        return false;
      }
      const bool reparse =
        (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && watch_win_link_tag(fd.dwReserved0);
      if (reparse) [[unlikely]] {
        *link = true;
        if (follow) {
          return poll_stat_target_(w, meta, nullptr);
        }
      }
      FileMeta m;
      m.isDir = !reparse && (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;  // a link not followed: a file
      m.link = reparse;
      m.mtime_ns = poll_filetime_ns_(fd.ftLastWriteTime);
      m.size = m.isDir ? 0 : (static_cast<uint64_t>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
      meta = m;
      return true;
    }

    /** Whether `path` is a link the backend follows or waits on (followed_ or dangling_). */
    bool knownLink_(const std::string & path) const {
      const auto f =
        std::lower_bound(this->followed_.begin(), this->followed_.end(), std::pair<std::string, std::string>{path, {}});
      return (f != this->followed_.end() && f->first == path) || this->dangling_.count(path) != 0;
    }

    /** One record in a tree, decided by one read: a folder or followed link added, removed or renamed queued in
     *  `structural` (its subtree rescanned; a listed link in `memberLinks`, read again), a file classified; `gone`:
     *  paths this buffer added already gone. An old name the disk spells in another case is gone (NTFS ignores case).
     */
    void handleRecord_(
      const std::string & path,
      DWORD action,
      std::vector<RawEvent> & out,
      std::vector<std::string> & structural,
      std::vector<std::string> & gone,
      std::vector<std::string> & memberLinks
    ) {
      if (this->isRoot_(path) || (this->members_ && !this->members_->count(path) && !this->treeLists_(path))) {
        // A root, whose content is its own handle's and the root checks'; where no tree lists it only members, which
        // lie directly in their folders.
        this->classify_(path, out);
        return;
      }
      const bool listed = this->isListedMember_(path);
      const bool follows = this->follow_ || listed;
      const bool removed = action == FILE_ACTION_REMOVED || action == FILE_ACTION_RENAMED_OLD_NAME;
      if (follows && removed && this->knownLink_(path)) {
        if (listed) {
          memberLinks.push_back(path);
          this->classify_(path, out);
        } else {
          structural.push_back(path);  // a followed link gone: what it reached, and its target's handle
        }
        return;
      }
      const auto known = this->known_.find(path);
      const bool knownFile = known != this->known_.end() && !known->second.isDir;
      if (action == FILE_ACTION_REMOVED) {
        if (knownFile) {
          this->classify_(path, out);
        } else if (std::find(gone.begin(), gone.end(), path) == gone.end()) {
          structural.push_back(path);
        }
        return;
      }
      FileMeta fm;
      bool spelled = true;
      bool link = false;
      const bool present = action == FILE_ACTION_RENAMED_OLD_NAME
        ? statSpelled_(path, follows, fm, spelled, &link)
        : poll_stat_(path.c_str(), follows, fm, nullptr, &link);
      // A followed link made, re-pointed, or completed: Windows makes a folder link as a plain folder, then sets its
      // reparse point (a MODIFIED record), so the added record may read a plain folder.
      const bool newLink = link && follows && (action != FILE_ACTION_MODIFIED || !this->knownLink_(path));
      if (newLink && !listed) {
        structural.push_back(path);
        return;
      }
      if (newLink) {
        memberLinks.push_back(path);  // a listed link: its target watched, its own meta classified below
      } else if (present && fm.isDir && action != FILE_ACTION_MODIFIED) {
        structural.push_back(path);  // added, or an old name another folder now holds
        return;
      }
      if (present || knownFile || action == FILE_ACTION_MODIFIED) {
        this->classifyRead_(path, present, fm, listed, out);
      } else if (!spelled) {
        this->forgetSpelling_(path, out);  // a folder renamed only in case: what its old spelling held
      } else if (action != FILE_ACTION_RENAMED_OLD_NAME) {
        gone.push_back(path);
      } else if (std::find(gone.begin(), gone.end(), path) == gone.end()) {
        structural.push_back(path);  // a folder renamed away
      }
    }

    /** classify_ from a read already made: `present` with its meta `fm` (a folder's only with directories), else gone.
     */
    void classifyRead_(
      const std::string & path, bool present, FileMeta & fm, bool listed, std::vector<RawEvent> & out
    ) {
      fm.listedOnly = listed;
      if (!present) {
        const auto known = this->known_.find(path);
        if (known == this->known_.end() || this->eventRootGone_(path, known->second.isDir)) {
          return;  // nothing to delete, or the root check's: its root does not resolve
        }
      }
      if (!this->directories_) {
        watch_classify_meta(this->known_, path, present && !fm.isDir, fm, out);
      } else if (present) {
        (fm.isDir ? watch_classify_dir_meta : watch_classify_meta)(this->known_, path, true, fm, out);
      } else if (const auto it = this->known_.find(path); it != this->known_.end()) {
        const bool wasDir = it->second.isDir;
        this->known_.erase(it);
        out.push_back(RawEvent{path, WatchEventType::Delete, wasDir});
      }
    }

    /** A record's path, `skip`ped where the rules ignore it, else handleRecord_'s. */
    void handlePath_(
      const std::string & path,
      DWORD action,
      std::vector<RawEvent> & out,
      std::vector<std::string> & structural,
      std::vector<std::string> & gone,
      std::vector<std::string> & memberLinks
    ) {
      this->gitEntryEvent_(path);
      const int ignoredAnyKind = this->isListedMember_(path) ? 0 : this->ignoredAnyKind_(path);
      bool skip = ignoredAnyKind > 0;
      if (ignoredAnyKind < 0) [[unlikely]] {
        const auto known = this->known_.find(path);  // a folder-only pattern decides by the kind
        FileMeta fm;
        skip = this->ignored_(
          path, known != this->known_.end() ? known->second.isDir : poll_stat_dir(path.c_str(), fm, this->follow_)
        );
      }
      if (!skip) {
        this->handleRecord_(path, action, out, structural, gone, memberLinks);
      }
    }

    void parseNotifications_(WatchDir * wd, std::vector<RawEvent> & out) {
      std::vector<std::string> structural;
      std::vector<std::string> gone;
      std::vector<std::string> memberLinks;
      // With links followed, a record is also handled under each followed link reaching its real path: a root's
      // handle names it under the root, whose realpath leads; a followed target's handle under the target itself.
      const bool spells = !this->followed_.empty() &&
        (!wd->target.empty() ||
         (wd->root != NO_ROOT && wd->root < this->rootReal_.size() && !this->rootReal_[wd->root].empty()));
      const std::string & realBase = wd->target.empty() && spells ? this->rootReal_[wd->root] : wd->path;
      std::string real;
      std::string scratch;
      bool lost = false;
      DWORD offset = 0;
      for (;;) {
        auto * fni = reinterpret_cast<FILE_NOTIFY_INFORMATION *>(wd->buf + offset);
        const int wlen = static_cast<int>(fni->FileNameLength / sizeof(WCHAR));
        std::string name = poll_narrow_(fni->FileName, wlen);
        for (auto & c : name) {
          if (c == '\\') {
            c = '/';
          }
        }
        // A record names a path as its opener did, 8.3 short names included; one no longer there is a lost record.
        const bool named = name.find('~') == std::string::npos ||
          longName_(wd->path, name, fni->Action == FILE_ACTION_REMOVED || fni->Action == FILE_ACTION_RENAMED_OLD_NAME);
        lost = lost || !named;
        std::string child = wd->path;
        child += '/';
        child += name;
        bool matched = named;  // a filtered handle's record for its file
        if (named && !wd->file.empty()) {
          matched = pathEquals_(child, wd->file);
          if (matched && wd->target.empty()) {
            this->classifyFile_(wd->report.empty() ? wd->file : wd->report, out);  // single-file root: only its file
          }
        } else if (named && wd->target.empty()) {
          this->handlePath_(child, fni->Action, out, structural, gone, memberLinks);
        }
        if (spells && matched) {
          if (!wd->file.empty()) {
            real = wd->target.empty() ? realBase : wd->file;
          } else {
            real = realBase;
            real += '/';
            real += name;
          }
          this->forEachFollowedSpelling_(real.c_str(), scratch, [&](const std::string & spelling) {
            this->handlePath_(spelling, fni->Action, out, structural, gone, memberLinks);
          });
        }
        if (fni->NextEntryOffset == 0) {
          break;
        }
        offset += fni->NextEntryOffset;
      }
      if (!structural.empty()) {
        std::sort(structural.begin(), structural.end());
        structural.erase(std::unique(structural.begin(), structural.end()), structural.end());
        std::vector<std::string> added;
        if (!this->followsLinks_()) {
          this->rescanSubtreesAndDiff_(structural, out, nullptr, true);  // one pass over known_ for the buffer
        } else if (this->rescanFollowing_(structural, out, added, true)) {
          this->followTargets_(added, out);
        }
      }
      if (!memberLinks.empty()) {
        std::sort(memberLinks.begin(), memberLinks.end());
        memberLinks.erase(std::unique(memberLinks.begin(), memberLinks.end()), memberLinks.end());
        this->refreshMemberLinks_(memberLinks, out);
      }
      if (lost) [[unlikely]] {
        this->rescanRoot_(wd, out);
      }
    }

    /** True when the name component `[b, e)` of `s` has the 8.3 short-name form (`ALONGF~1.TXT`). */
    static bool isShortName_(const std::string & s, size_t b, size_t e) {
      const size_t dot = s.find('.', b);
      const size_t baseEnd = dot < e ? dot : e;
      if (baseEnd == b || baseEnd - b > 8) {
        return false;
      }
      const size_t tilde = s.rfind('~', baseEnd - 1);
      if (tilde == std::string::npos || tilde <= b || tilde + 1 >= baseEnd) {
        return false;  // none in this component's base, first, or last
      }
      for (size_t i = tilde + 1; i < baseEnd; ++i) {
        if (s[i] < '0' || s[i] > '9') {
          return false;
        }
      }
      return baseEnd == e || (e - dot >= 2 && e - dot <= 4 && s.find('.', dot + 1) >= e);
    }

    /** `name` (below `base`, '/'-separated) with each 8.3 short component replaced by the long name on disk; false
     *  when one is no longer there to be named, or is the leaf of a `gone` record (its alias may already be another
     *  file's). `base` keeps its own spelling. */
    static bool longName_(const std::string & base, std::string & name, bool gone) {
      std::string path = base;
      bool changed = false;
      for (size_t b = 0;;) {
        const size_t slash = name.find('/', b);
        const size_t e = slash == std::string::npos ? name.size() : slash;
        path += '/';
        const size_t at = path.size();
        path.append(name, b, e - b);
        if (isShortName_(name, b, e)) {
          if (gone && e == name.size()) {
            return false;
          }
          WIN32_FIND_DATAW fd;
          const HANDLE h = ::FindFirstFileW(poll_widen_(path).c_str(), &fd);
          if (h == INVALID_HANDLE_VALUE) {
            return false;
          }
          ::FindClose(h);
          path.resize(at);
          path += poll_narrow_(fd.cFileName, static_cast<int>(std::wcslen(fd.cFileName)));
          changed = true;
        }
        if (e == name.size()) {
          break;
        }
        b = e + 1;
      }
      if (changed) {
        name.assign(path, base.size() + 1, std::string::npos);
      }
      return true;
    }

    void refilter_(const std::vector<std::string> & dirs, std::vector<RawEvent> & out) override {
      std::vector<std::string> added;
      if (!this->followsLinks_()) {
        this->rescanSubtreesAndDiff_(dirs, out);
      } else if (this->rescanFollowing_(dirs, out, added)) {
        this->followTargets_(added, out);
      }
    }

    /** Classify a changed path, dir-aware when `directories: true`. The notification
     *  carries no type, so we stat: dir → create/delete only; file → create/update/
     *  delete; gone → use the known_ record's type for the correct isDir on delete. */
    void classify_(const std::string & path, std::vector<RawEvent> & out) {
      if (!this->directories_) {
        this->classifyFile_(path, out);  // files only (default)
        return;
      }
      if (this->members_ && !this->members_->count(path) && !this->treeLists_(path)) {
        return;  // as classifyFile_: where no tree lists it only members
      }
      FileMeta fm;
      const bool listed = this->isListedMember_(path);  // a listed path's meta is listedOnly, as statWatchedFile_'s
      const bool follow = this->statFollows_(path, listed);  // as statWatchedFile_ and the walks follow
      if (poll_stat_dir(path.c_str(), fm, follow)) {
        fm.listedOnly = listed;
        watch_classify_dir_meta(this->known_, path, true, fm, out);  // reuse the stat we just did
      } else if (poll_stat_file(path.c_str(), fm, follow)) {
        fm.listedOnly = listed;
        watch_classify_meta(this->known_, path, true, fm, out);
      } else {
        auto it = this->known_.find(path);  // gone: emit the delete with the right isDir, unless the root check's
        if (it != this->known_.end() && !this->eventRootGone_(path, it->second.isDir)) {
          const bool wasDir = it->second.isDir;
          this->known_.erase(it);
          out.push_back(RawEvent{path, WatchEventType::Delete, wasDir});
        }
      }
    }

    /** Overflow recovery: rescan one root's subtree and diff against `known_`. */
    void rescanRoot_(WatchDir * wd, std::vector<RawEvent> & out) {
      if (!wd->target.empty()) {
        this->relinkUnder_(wd->target);
        this->relinkTargets_(out);
        return;
      }
      if (!wd->file.empty()) {
        this->classifyFile_(wd->report.empty() ? wd->file : wd->report, out);  // single-file root: only its file
        return;
      }
      std::vector<std::string> added;
      if (!this->followsLinks_()) {
        this->rescanSubtreesAndDiff_({wd->path}, out);  // scoped rescan+diff (shared with FSEvents)
      } else if (this->rescanFollowing_({wd->path}, out, added)) {
        this->followTargets_(added, out);
      }
    }

    /** Every target rescanned into `out` (rescanAllAndDiff_), the followed links with it. */
    void rescanAllFollowing_(std::vector<RawEvent> & out) {
      if (!this->followsLinks_()) {
        this->rescanAllAndDiff_(out);
        return;
      }
      WalkLinks links;
      this->rescanAllAndDiff_(out, &links);
      std::vector<std::string> added;
      if (this->refollow_(nullptr, links, added)) {
        this->followTargets_(added, out);
      }
    }

    HANDLE iocp_ = nullptr;
    uintptr_t thread_ = 0;
    std::atomic<bool> stop_{false};
    std::mutex armMu_;  // every I/O issued on a handle and its close vs stop+cancel (loop thread)
    int outstanding_ = 0;  // reads and oplock requests whose packet has not drained (watcher thread once launched)
    std::vector<WatchDir *> dirs_;
    std::vector<WatchDir *> regrants_;  // whose oplock is asked for again at regrantAt (watcher thread once launched)
    std::vector<std::string> relink_;  // followed links whose target's handle closed or overflowed (watcher thread)
    // `known_` lives in SnapshotBackendBase; touched only on the watcher thread once
    // launched (baseline built before launch).
  };

}  // namespace fast_fs_hash

#endif  // _WIN32

#endif
