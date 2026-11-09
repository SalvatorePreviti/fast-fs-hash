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
 * (lock-guarded inbox + the core's uv_async). A zero-byte completion means the
 * kernel dropped notifications → we rescan that root.
 *
 * Teardown sets a stop flag, cancels pending reads, posts a wake packet, joins
 * the thread, then closes the handles — fully synchronous, so no completion can
 * be delivered after stop.
 */

#ifdef _WIN32

#  include "SnapshotBackendBase.h"  // known_ + classifyFile_ (base); poll_* / watch_scan_roots via PollBackend

#  include <process.h>

#  include <atomic>
#  include <mutex>
#  include <unordered_map>
#  include <vector>

namespace fast_fs_hash {

  class Win32Backend final : public SnapshotBackendBase {
   public:
    explicit Win32Backend(Watcher * w) noexcept : SnapshotBackendBase(w) {}

    ~Win32Backend() override { this->stopInternal_(); }

    void start() override {
      this->refreshConfig_();
      this->baselineKnown_();
      this->launch_();
    }

    /** The new handles open after the baseline; what changed before it, unread by the
     *  old handles, comes from the diff over the paths both sets watch. */
    void onTargetsChanged() override {
      this->stopInternal_();
      WatchBaseline old = this->takeBaseline();
      this->refreshConfig_();
      this->baselineKnown_();
      std::vector<RawEvent> out;
      this->diffKept_(old, out);
      if (!out.empty()) {
        this->w_->pushEventsFromBackendThread(std::move(out));  // before the new handles' events
      }
      this->launch_();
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

    /** Run on the watcher thread, which reads `known_` and the members; the loop waits. */
    void onMembersChanged() override {
      if (this->thread_ == 0) {
        SnapshotBackendBase::onMembersChanged();  // no watcher thread to race
        return;
      }
      HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      if (done && PostQueuedCompletionStatus(this->iocp_, 0, MEMBERS_KEY, reinterpret_cast<LPOVERLAPPED>(done))) {
        WaitForSingleObject(done, INFINITE);
      } else {
        this->stopInternal_();
        SnapshotBackendBase::onMembersChanged();
        this->launch_();
        if (const uint64_t seq = this->w_->barrierOutstanding()) {
          this->requestBarrier(seq);  // its packet went with the old port
        }
      }
      if (done) {
        CloseHandle(done);
      }
    }

    /** A packet on the completion port, answered on the watcher thread by a rescan
     *  of the roots: exact, as no ordering of completions against it is proven. */
    void requestBarrier(uint64_t seq) override {
      if (this->thread_ == 0) {
        this->w_->barrierMet(seq);  // no watcher thread: nothing is watched
      } else if (!PostQueuedCompletionStatus(this->iocp_, 0, BARRIER_KEY, nullptr)) {
        this->stopInternal_();
        std::vector<RawEvent> out;
        this->rescanAllAndDiff_(out);
        if (!out.empty()) {
          this->w_->pushEventsFromBackendThread(std::move(out));
        }
        this->launch_();
        this->w_->barrierMet(seq);
      }
    }

   private:
    struct WatchDir {
      HANDLE dir = INVALID_HANDLE_VALUE;
      OVERLAPPED ov{};
      std::string path;  // absolute, forward-slash — the watched directory
      std::string file;  // non-empty = single-file root: only this abs path is reported
      alignas(DWORD) char buf[64 * 1024];
    };

    static constexpr ULONG_PTR BARRIER_KEY = 1;  // never a WatchDir address
    static constexpr ULONG_PTR MEMBERS_KEY = 2;

    static constexpr DWORD NOTIFY_FILTER = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
      FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_CREATION | FILE_NOTIFY_CHANGE_ATTRIBUTES;

    /** Open the handles and the watcher thread for the targets and baseline in place. */
    void launch_() {
      this->stop_.store(false, std::memory_order_relaxed);

      this->iocp_ = CreateIoCompletionPort(INVALID_HANDLE_VALUE, nullptr, 0, 0);
      if (!this->iocp_) {
        this->w_->reportError("fast-fs-hash: CreateIoCompletionPort failed");
        this->w_->requestFallback();  // nothing watched: polling takes over from the baseline
        return;
      }

      if (this->roots_) {
        for (const auto & root : *this->roots_) {
          const DWORD attr = GetFileAttributesW(poll_widen_(root).c_str());
          if (attr == INVALID_FILE_ATTRIBUTES) {
            continue;  // missing root: poll re-picks it up; nothing to open here
          }

          // ReadDirectoryChangesW needs a *directory* handle. A single-file root
          // watches its parent directory and filters notifications to just that file.
          std::string dirPath = root;
          std::string fileFilter;
          if (!(attr & FILE_ATTRIBUTE_DIRECTORY)) {
            const size_t slash = root.rfind('/');
            if (slash == std::string::npos || slash == 0) {
              continue;  // no parent to watch (e.g. a bare drive-root file)
            }
            dirPath = root.substr(0, slash);
            fileFilter = root;
          }

          const std::wstring wdir = poll_widen_(dirPath);
          if (wdir.empty()) {
            continue;
          }
          HANDLE h = CreateFileW(
            wdir.c_str(),
            FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
            nullptr
          );
          if (h == INVALID_HANDLE_VALUE) {
            continue;
          }
          auto * wd = new WatchDir();
          wd->dir = h;
          wd->path = dirPath;
          wd->file = fileFilter;
          this->dirs_.push_back(wd);
          CreateIoCompletionPort(h, this->iocp_, reinterpret_cast<ULONG_PTR>(wd), 0);
          if (this->armRead_(wd)) {
            ++this->outstanding_;
          }
        }
      }

      unsigned tid = 0;
      this->thread_ = _beginthreadex(nullptr, 64 * 1024, threadEntry_, this, 0, &tid);
      if (this->thread_ == 0) {
        // No servicing thread → armed reads would never drain. Surface it instead
        // of silently delivering nothing; stopInternal_ cleans up the handles.
        this->w_->reportError("fast-fs-hash: failed to start the Win32 watcher thread");
        this->w_->requestFallback();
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
              CancelIoEx(wd->dir, &wd->ov);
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
      if (this->iocp_) {
        CloseHandle(this->iocp_);
        this->iocp_ = nullptr;
      }
      this->outstanding_ = 0;
    }

    static unsigned __stdcall threadEntry_(void * arg) {
      static_cast<Win32Backend *>(arg)->threadMain_();
      return 0;
    }

    void threadMain_() {
      // Run until a stop is requested AND every posted read has drained from the
      // IOCP — only then is the kernel done writing each OVERLAPPED, so the loop
      // owner can safely free the WatchDir buffers after joining.
      while (!this->stop_.load(std::memory_order_relaxed) || this->outstanding_ > 0) {
        DWORD bytes = 0;
        ULONG_PTR key = 0;
        LPOVERLAPPED ov = nullptr;
        const BOOL ok = GetQueuedCompletionStatus(this->iocp_, &bytes, &key, &ov, INFINITE);
        if (key == 0) {
          continue;  // stop wake packet → re-evaluate the loop condition
        }
        if (key == BARRIER_KEY) {
          // Meets every barrier asked before the rescan started: their changes are on disk by then.
          const uint64_t asked = this->w_->barrierAsked();
          std::vector<RawEvent> out;
          this->rescanAllAndDiff_(out);
          if (!out.empty()) {
            this->w_->pushEventsFromBackendThread(std::move(out));
          }
          this->w_->barrierMet(asked);
          continue;
        }
        if (key == MEMBERS_KEY) {
          SnapshotBackendBase::onMembersChanged();
          SetEvent(reinterpret_cast<HANDLE>(ov));
          continue;
        }
        auto * wd = reinterpret_cast<WatchDir *>(key);
        if (!ok) {
          --this->outstanding_;  // read cancelled/failed → this posted read is done
          continue;
        }
        std::vector<RawEvent> out;
        if (bytes == 0) {
          this->rescanRoot_(wd, out);  // a zero-byte completion: the kernel dropped notifications
        } else {
          this->parseNotifications_(wd, out);
        }
        if (!out.empty()) {
          this->w_->pushEventsFromBackendThread(std::move(out));
        }
        // Re-arm under the lock so a concurrent stopInternal_ either cancels the
        // read we post here, or forbids it outright (stop_ already set).
        bool rearmed = false;
        {
          std::lock_guard<std::mutex> lk(this->armMu_);
          if (!this->stop_.load(std::memory_order_relaxed)) {
            rearmed = this->armRead_(wd);
          }
        }
        if (!rearmed) {
          --this->outstanding_;  // stopping, or re-arm failed → this read is done
        }
      }
    }

    bool armRead_(WatchDir * wd) {
      ZeroMemory(&wd->ov, sizeof(OVERLAPPED));
      // A file root watches only the direct children of its parent (no subtree).
      // Single-file roots never need the subtree; files-set mode doesn't either —
      // the members' own parent dirs are watched, so a recursive subscription would
      // only deliver events we immediately filter out.
      const BOOL subtree = (wd->file.empty() && !this->shallow_) ? TRUE : FALSE;
      return ReadDirectoryChangesW(wd->dir, wd->buf, sizeof(wd->buf), subtree, NOTIFY_FILTER, nullptr, &wd->ov, nullptr) !=
        0;
    }

    /** Ordinal case-insensitive path compare (NTFS is case-insensitive). */
    static bool pathEquals_(const std::string & a, const std::string & b) {
      if (a == b) {
        return true;  // fast path: exact byte match
      }
      const std::wstring wa = poll_widen_(a);
      const std::wstring wb = poll_widen_(b);
      return CompareStringOrdinal(wa.c_str(), static_cast<int>(wa.size()), wb.c_str(), static_cast<int>(wb.size()), TRUE) ==
        CSTR_EQUAL;
    }

    void parseNotifications_(WatchDir * wd, std::vector<RawEvent> & out) {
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
        std::string child = wd->path + "/" + name;
        if (!wd->file.empty()) {
          if (pathEquals_(child, wd->file)) {
            this->classifyFile_(wd->file, out);  // single-file root: only the target file
          }
        } else {
          const int ignoredAnyKind = this->ignoredAnyKind_(child);
          bool skip = ignoredAnyKind > 0;
          if (ignoredAnyKind < 0) [[unlikely]] {
            const auto known = this->known_.find(child);  // a folder-only pattern decides by the kind
            FileMeta fm;
            skip = this->ignored_(
              child, known != this->known_.end() ? known->second.isDir : poll_stat_dir(child.c_str(), fm, this->follow_)
            );
          }
          if (!skip) {
            this->classify_(child, out);
          }
        }
        if (fni->NextEntryOffset == 0) {
          break;
        }
        offset += fni->NextEntryOffset;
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
      if (this->members_ && !this->members_->count(path)) {
        return;  // as classifyFile_: only members in files mode
      }
      FileMeta fm;
      if (poll_stat_dir(path.c_str(), fm, this->follow_)) {
        watch_classify_dir_meta(this->known_, path, true, fm, out);  // reuse the stat we just did
      } else if (poll_stat_file(path.c_str(), fm, this->follow_)) {
        watch_classify_meta(this->known_, path, true, fm, out);
      } else {
        auto it = this->known_.find(path);  // gone: emit the delete with the right isDir
        if (it != this->known_.end()) {
          const bool wasDir = it->second.isDir;
          this->known_.erase(it);
          out.push_back(RawEvent{path, WatchEventType::Delete, wasDir});
        }
      }
    }

    /** Overflow recovery: rescan one root's subtree and diff against `known_`. */
    void rescanRoot_(WatchDir * wd, std::vector<RawEvent> & out) {
      if (!wd->file.empty()) {
        this->classifyFile_(wd->file, out);  // single-file root: only re-check the file
        return;
      }
      this->rescanSubtreeAndDiff_(wd->path, out);  // scoped rescan+diff (shared with FSEvents)
    }

    HANDLE iocp_ = nullptr;
    uintptr_t thread_ = 0;
    std::atomic<bool> stop_{false};
    std::mutex armMu_;  // serializes re-arm (thread) vs stop+cancel (loop thread)
    int outstanding_ = 0;  // posted reads not yet drained (watcher-thread-only once launched)
    std::vector<WatchDir *> dirs_;
    // `known_` lives in SnapshotBackendBase; touched only on the watcher thread once
    // launched (baseline built before launch).
  };

}  // namespace fast_fs_hash

#endif  // _WIN32

#endif
