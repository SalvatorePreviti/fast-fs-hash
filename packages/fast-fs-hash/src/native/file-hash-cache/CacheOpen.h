#ifndef _FAST_FS_HASH_CACHE_OPEN_H
#define _FAST_FS_HASH_CACHE_OPEN_H

#include <algorithm>
#include <string>

#include "file-hash-cache/cache-build.h"
#include "file-hash-cache/cache-helpers.h"
#include "file-hash-cache/file-hash-cache-format.h"
#include "core/AddonWorker.h"

#define LZ4_STATIC_LINKING_ONLY  // expose LZ4_DECOMPRESS_INPLACE_MARGIN
#include <lz4.h>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  static_assert(
    CACHE_MAX_FILE_SIZE <= static_cast<size_t>(INT_MAX), "compressedSize fits in int — required by LZ4_decompress_safe"
  );

  /**
   * Acquires an exclusive lock on the cache file, then reads,
   * validates, and stat-matches entries using the locked fd.
   *
   * Always locks. Resolves with Buffer<dataBuf>.
   * The lock handle is written to CacheStateBuf in OnOK.
   */
  class CacheOpen final : public AddonWorker {
   public:
    CacheOpen(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      CacheStateBuf * state,
      Napi::ObjectReference && stateRef,
      const uint8_t * encodedPaths,
      size_t encodedLen,
      Napi::ObjectReference && pathsRef,
      uint32_t fileCount,
      const char * cachePath,
      const char * rootPath,
      size_t rootPathLen,
      Napi::ObjectReference && rootPathRef,
      uint32_t version,
      const uint8_t * fingerprint,
      int timeoutMs,
      const uint8_t * dirtyPaths = nullptr,
      size_t dirtyLen = 0,
      uint32_t dirtyCount = 0,
      bool hasDirtyHint = false,
      Napi::ObjectReference && dirtyRef = {}
    ) :
      AddonWorker(env, deferred),
      state_(state),
      encodedPaths_(encodedPaths),
      encodedLen_(encodedLen),
      fileCount_(fileCount),
      reuseDiskList_((state->flags & CACHE_FLAG_REUSE_LIST) != 0),
      version_(version),
      hasFingerprint_(fingerprint != nullptr),
      timeoutMs_(timeoutMs),
      dirtyPaths_(dirtyPaths),
      dirtyLen_(dirtyLen),
      dirtyCount_(dirtyCount),
      hasDirtyHint_(hasDirtyHint),
      cachePath_(cachePath),
      rootPath_(rootPath),
      rootPathLen_(rootPathLen),
      rootPathRef_(std::move(rootPathRef)),
      pathsRef_(std::move(pathsRef)),
      stateRef_(std::move(stateRef)),
      dirtyRef_(std::move(dirtyRef)) {
      if (fingerprint != nullptr) {
        memcpy(&this->fingerprint_, fingerprint, 16);
      }
      this->diskVersion_ = version;
      this->cancel_.cancelByte_ = state->cancelByte();
      AddonData * addonData = this->addon;
      if (addonData != nullptr) {
        addonData->active_cancels.add(&this->cancel_);
      }
    }

    ~CacheOpen() override {
      AddonData * addonData = this->addon;
      if (addonData != nullptr) {
        addonData->active_cancels.remove(&this->cancel_);
      }
      this->cancel_.fire();
    }

    void Start() { this->Queue(); }

   protected:
    void Execute() override {
      const AddonData * addonData = this->addon;
      if (this->cancel_.is_fired() || addonData->pool.is_shutdown()) [[unlikely]] {
        this->lockFailed_ = true;
        this->signal();
        return;
      }
      this->lockedFile_ = FfshFile::open_locked(this->cachePath_.c_str(), this->timeoutMs_, &this->cancel_);
      if (!this->lockedFile_) [[unlikely]] {
        this->lockFailed_ = true;
        this->signal();
        return;
      }
      this->doOpen_();
    }

    void OnOK() override {
      const auto napiEnv = Napi::Env(this->env);
      const Napi::HandleScope scope(napiEnv);

      CacheStateBuf * state = this->state_;

      if (this->lockFailed_) [[unlikely]] {
        state->status = static_cast<uint32_t>(CacheStatus::LOCK_FAILED);
        state->fileHandle = FFSH_FILE_HANDLE_INVALID;
        state->cacheFileStat0 = 0;
        state->cacheFileStat1 = 0;
        const auto buf = Napi::Buffer<uint8_t>::New(napiEnv, CacheHeader::SIZE);
        memset(buf.Data(), 0, CacheHeader::SIZE);
        this->deferred.Resolve(buf);
        return;
      }

      // Write results to state buffer (JS thread — safe)
      state->status = this->resultStatus_;
      state->cacheFileStat0 = this->resultStat_[0];
      state->cacheFileStat1 = this->resultStat_[1];
      // Repurpose the `version` slot (normally JS→C++) to return the on-disk
      // version. JS reads it as `session.diskVersion`; the buffer is this open's own, so nothing restores it.
      state->version = this->diskVersion_;

      // Transfer lock ownership to AddonData
      const int32_t heldId = this->addon->registerHeldFile(std::move(this->lockedFile_));
      state->fileHandle = heldId;

      const auto buf = this->makeDataBuf_(napiEnv);
      this->deferred.Resolve(buf);
    }

   private:
    // - Pool-thread hot fields

    CacheStateBuf * state_;  // This open's own: the previous stat read on the pool thread, results written in OnOK

    const uint8_t * encodedPaths_;
    size_t encodedLen_;
    uint32_t fileCount_;
    /** No list of its own (JS reuse mode, nothing adopted yet): the disk's list is the session's. */
    const bool reuseDiskList_;
    uint32_t version_;
    bool hasFingerprint_;
    int timeoutMs_;
    Hash128 fingerprint_{};

    const uint8_t * dirtyPaths_;
    size_t dirtyLen_;
    uint32_t dirtyCount_;
    bool hasDirtyHint_;

    const std::string cachePath_;  // owned: the path no longer lives in stateBuf
    const char * rootPath_;  // Null-terminated, points into the rootPath buffer (pinned by rootPathRef_)
    size_t rootPathLen_;

    FfshFile::LockCancel cancel_;
    FfshFile lockedFile_;
    bool lockFailed_ = false;

    // Results (written on pool thread, read in OnOK)
    uint32_t resultStatus_ = static_cast<uint32_t>(CacheStatus::MISSING);
    uint32_t diskVersion_ = 0;  // header version from disk; defaults to version_ when no disk read happened
    double resultStat_[2] = {0, 0};

    OwnedBuf<> dataBuf_;

    CacheEntry * runEntries_ = nullptr;
    const uint32_t * runPathEnds_ = nullptr;
    const uint8_t * runPackedPaths_ = nullptr;
    size_t runPackedPathsSize_ = 0;
    size_t workBatch_ = 0;
    /** Root directory fd shared by all stat workers. Opened once per CacheOpen call
     *  on the libuv thread, instead of once per worker thread (saves ~3 openat
     *  syscalls per call). Lifetime: from doOpen_ until ~CacheOpen. */
    DirFd runDirFd_;

    /** Dir-clustered work units. Each represents one directory holding
     *  ≥ STAT_BULK_THRESHOLD tracked files; workers process them via the
     *  platform's bulk-stat API (macOS: getattrlistbulk). Empty when no
     *  directory crosses the threshold or platform lacks bulk-stat.
     *
     *  `entries` is sorted by basename (case-sensitive memcmp order) so
     *  the bulk-stat callback can locate matches via std::lower_bound —
     *  no per-job hash-map allocation. The string_view points into
     *  runPackedPaths_ which is owned by dataBuf_ for the duration. */
    struct BulkDirJob {
      struct Entry {
        std::string_view name;
        uint32_t idx;  // index into runEntries_
      };
      std::string dirPath;  // absolute path (rootPath + relative dir)
      std::vector<Entry> entries;  // sorted by Entry::name (memcmp ascending)
    };

    /** Per-entry Phase-A slot for processBulkDir_. ino == 0 marks unset;
     *  macOS getattrlistbulk on APFS/HFS+ never returns a regular-file
     *  VREG with file_id 0 (root is 2, userland files are larger). */
    struct BulkStat {
      uint64_t ino;
      uint64_t mtime_ns;
      uint64_t ctime_ns;
      uint64_t size;
    };
    std::vector<BulkDirJob> dirJobs_;
    /** Entry indices NOT covered by dirJobs_ — walked by the per-entry path.
     *  When dirJobs_ is empty this is just [0..fileCount_) for compat. */
    std::vector<uint32_t> entryQueueIdx_;
    /** Dirty entry indices collected during classification (macOS large-dirty,
     *  !directQueue). Lets buildWorkUnits_ bucket just these instead of
     *  re-scanning all fileCount_ entries. Empty when there is no dirty hint. */
    std::vector<uint32_t> dirtyIdx_;
    /** True once classification has populated dirtyIdx_ — buildWorkUnits_ then
     *  iterates it rather than all fileCount_ entries. Distinguishes the
     *  classified path from the all-HAS_OLD full scan (where dirtyIdx_ is empty). */
    bool usedDirtyIdx_ = false;

    // Each on its own cache line: the Phase-2 stat loop hammers nextIndex_ with
    // fetch_add while reading matchResult_ every batch; sharing a line makes the
    // read re-fetch after every peer's RMW. nextDirJob_ is the Phase-1 cursor.
    alignas(64) mutable std::atomic<size_t> nextDirJob_{0};
    alignas(64) mutable std::atomic<size_t> nextIndex_{0};
    alignas(64) mutable std::atomic<MatchResult> matchResult_{MatchResult::OK};

    /** Raise matchResult_ to `level`, never lowering it — fork workers race and a
     *  CHANGED must not be masked by a peer's later STAT_DIRTY. Returns true only
     *  for the call that raised it from below, so expand() fires exactly once. */
    FSH_FORCE_INLINE bool escalateMatch_(MatchResult level) const noexcept {
      MatchResult cur = this->matchResult_.load(std::memory_order_relaxed);
      while (cur < level) {
        if (this->matchResult_.compare_exchange_weak(cur, level, std::memory_order_relaxed)) {
          return true;
        }
      }
      return false;
    }

    struct Job : ForkJob<Job, MAX_CACHE_IO_THREADS> {
      CacheOpen * owner;
      void forkWork() const noexcept {
        ThreadPool::long_list(this->owner->dirJobs_.size() + this->owner->entryQueueIdx_.size());
        this->owner->processStat_();
      }
      void forkDone() const noexcept { onStatDone_(this->owner); }
    };
    mutable Job job_;

    // - JS-thread-only fields

    Napi::ObjectReference rootPathRef_;  // pins the rootPath byte buffer
    Napi::ObjectReference pathsRef_;
    Napi::ObjectReference stateRef_;
    Napi::ObjectReference dirtyRef_;

    static_assert(
      READ_BUFFER_SIZE + sizeof(PathResolver) <= ThreadPool::THREAD_STACK_SIZE - (64 * 1024),
      "buffers exceed pool thread usable stack"
    );

    Napi::Buffer<uint8_t> makeDataBuf_(Napi::Env napiEnv) {
      const size_t len = this->dataBuf_.len;
      uint8_t * ptr = this->dataBuf_.release();
      if (ptr != nullptr) [[likely]] {
        return Napi::Buffer<uint8_t>::New(napiEnv, ptr, len, [](Napi::Env, uint8_t * bytes) {
          free(bytes);
        });
      }
      auto buf = Napi::Buffer<uint8_t>::New(napiEnv, CacheHeader::SIZE);
      memset(buf.Data(), 0, CacheHeader::SIZE);
      return buf;
    }

    /** Stamp final header fields + store results for OnOK. */
    void finalize_(CacheStatus st) noexcept {
      CacheHeader * hdr = headerOf(this->dataBuf_.ptr);
      // In-memory placeholder; the writer chooses the actual on-disk
      // BodyFormat when it serializes.
      hdr->magic = CacheHeader::makeMagic(BodyFormat::LZ4);
      hdr->version = this->version_;
      if (this->hasFingerprint_) {
        hdr->fingerprint = this->fingerprint_;
      }

      this->resultStatus_ = static_cast<uint32_t>(st);
      // resultStat_ stamped by readOldCache_; left zero on lockFailed / never-read paths.
    }

    FSH_COLD void finish_(CacheStatus st) noexcept {
      if (!this->dataBuf_) [[unlikely]] {
        if (this->encodedLen_ > 0 && this->fileCount_ > 0) {
          this->dataBuf_ = buildCacheDataBuf(this->encodedPaths_, this->encodedLen_, this->fileCount_);
        }
        if (!this->dataBuf_) {
          this->dataBuf_ = OwnedBuf<>::calloc(CacheHeader::SIZE);
          this->fileCount_ = 0;
        }
      }
      this->finalize_(st);
      this->signal();
    }

    void doOpen_() noexcept {
      const CacheHeader * oldHdr = nullptr;
      uint32_t oldFc = 0;
      size_t oldBodyLen = 0;
      OwnedBuf<> oldBuf;
      const CacheStatus loadStatus = this->readOldCache_(oldBuf, oldHdr, oldFc, oldBodyLen);

      if (loadStatus == CacheStatus::MISSING) [[unlikely]] {
        this->finish_(CacheStatus::MISSING);
        return;
      }

      const bool reuse = this->reuseDiskList_;
      if (reuse) {
        this->fileCount_ = oldFc;
      }
      const uint32_t fileCount = this->fileCount_;
      const bool stale = loadStatus == CacheStatus::STALE || loadStatus == CacheStatus::STALE_VERSION;
      const bool sameFiles = reuse ||
        (fileCount == 0 ? oldFc == 0 : pathsMatch(this->encodedPaths_, this->encodedLen_, fileCount, oldBuf.ptr));

      if (!sameFiles) [[unlikely]] {
        // Another list than the disk's: the session's buffer describes its own list, with the disk's header
        // values and payloads and the entries both lists hold (finish_ synthesizes one if this fails).
        this->dataBuf_ = buildRemappedDataBuf(oldBuf.ptr, oldFc, this->encodedPaths_, this->encodedLen_, fileCount);
        this->finish_(stale ? loadStatus : CacheStatus::CHANGED);
        return;
      }

      this->dataBuf_ = std::move(oldBuf);
      if (stale || fileCount == 0) {
        this->finish_(stale ? loadStatus : CacheStatus::UP_TO_DATE);
        return;
      }

      if (this->cancel_.is_fired() || this->addon->pool.is_shutdown()) [[unlikely]] {
        this->finish_(CacheStatus::MISSING);
        return;
      }

      uint8_t * buf = this->dataBuf_.ptr;
      const CacheHeader * hdr = headerOf(buf);
      const uint32_t compCount = hdr->compressedPayloadItemCount;
      const uint32_t uncCount = hdr->uncompressedPayloadItemCount;
      const uint32_t uncLen = hdr->uncompressedPayloadsLen;

      CacheEntry * entries = entriesOf(buf, uncCount, uncLen);

      // Set when the dirty set is small enough that entryQueueIdx_ is filled
      // directly with the dirty entries (skipping buildWorkUnits_).
      bool directQueue = false;

      // Disk entries have the high 3 bits cleared (CacheWriter strips
      // INO_STATE_MASK | INO_CHANGED_BIT before writing). We can OR-in the
      // initial state without masking — the load-OR-store fuses to a single
      // RMW on the entry's ino byte.
      if (this->hasDirtyHint_ && this->dirtyCount_ == 0 && this->dirtyLen_ == 0) {
        // Empty dirty hint: all entries trusted, no stat needed.
        // Skips pool submission, fork-join overhead, and the entire stat loop.
        for (uint32_t i = 0; i < fileCount; ++i) {
          entries[i].ino |= CACHE_S_DONE;
        }
        this->finish_(CacheStatus::UP_TO_DATE);
        return;
      }
      if (this->hasDirtyHint_ && (this->dirtyPaths_ != nullptr) && this->dirtyCount_ > 0) {
        // Sorted-vector membership test: one contiguous allocation instead
        // of std::unordered_set's per-node mallocs. lower_bound binary search
        // is comparable to (or faster than) the hashmap probe at the n we
        // see in practice (tens to low thousands of dirty paths).
        std::vector<std::string_view> dirtyList;
        dirtyList.reserve(this->dirtyCount_);
        const uint8_t * dirty = this->dirtyPaths_;
        const uint8_t * dpEnd = dirty + this->dirtyLen_;
        const uint8_t * segStart = dirty;
        for (const uint8_t * cursor = dirty; cursor <= dpEnd; ++cursor) {
          if (cursor == dpEnd || *cursor == 0) {
            if (cursor > segStart) {
              dirtyList.emplace_back(reinterpret_cast<const char *>(segStart), cursor - segStart);
            }
            segStart = cursor + 1;
          }
        }
        std::ranges::sort(dirtyList);

        // With fewer dirty paths than the bulk-stat promotion threshold, no
        // directory can reach it, so dir-clustering can't help. Collect the
        // dirty indices as we classify and skip buildWorkUnits_ + the full
        // entry scan in processStat_ — O(dirty) instead of O(fileCount).
        // Non-Apple has no bulk path at all, so it always goes direct.
#ifdef __APPLE__
        directQueue = this->dirtyCount_ < statBulkThreshold_();
#else
        directQueue = true;
#endif
        if (directQueue) {
          this->entryQueueIdx_.reserve(this->dirtyCount_);
        } else {
          this->dirtyIdx_.reserve(this->dirtyCount_);
          this->usedDirtyIdx_ = true;
        }

        const uint32_t * pathEnds = pathEndsOf(buf, fileCount, compCount, uncCount, uncLen);
        const uint8_t * packedPaths = pathsOf(buf, fileCount, compCount, uncCount, uncLen);
        uint32_t prevEnd = 0;
        for (uint32_t i = 0; i < fileCount; ++i) {
          const uint32_t pEnd = pathEnds[i];
          const uint32_t pLen = pEnd - prevEnd;
          const std::string_view path(reinterpret_cast<const char *>(packedPaths + prevEnd), pLen);
          prevEnd = pEnd;
          const bool isDirty = std::ranges::binary_search(dirtyList, path);
          entries[i].ino |= isDirty ? CACHE_S_HAS_OLD : CACHE_S_DONE;
          // Record dirty indices so buildWorkUnits_ (!directQueue) buckets just
          // these; directQueue instead uses entryQueueIdx_ as its final queue.
          if (isDirty) {
            (directQueue ? this->entryQueueIdx_ : this->dirtyIdx_).push_back(i);
          }
        }
      } else {
        for (uint32_t i = 0; i < fileCount; ++i) {
          entries[i].ino |= CACHE_S_HAS_OLD;
        }
      }

      this->runEntries_ = entries;
      this->runPathEnds_ = pathEndsOf(buf, fileCount, compCount, uncCount, uncLen);
      this->runPackedPaths_ = pathsOf(buf, fileCount, compCount, uncCount, uncLen);
      this->runPackedPathsSize_ = hdr->pathsLen;

      if (directQueue) {
        // entryQueueIdx_ already holds exactly the dirty entries; no dir-jobs.
        if (this->entryQueueIdx_.empty()) {
          // Dirty hint matched no tracked file → nothing to re-stat.
          this->finish_(CacheStatus::UP_TO_DATE);
          return;
        }
      } else {
        // Build work units. By default each entry is a per-file job. On
        // macOS, entries whose parent directory holds many siblings are
        // grouped into a BulkDirJob so workers can stat the whole dir in one
        // getattrlistbulk syscall.
        this->buildWorkUnits_();
      }

      // Size the pool to the actual parallel work units, not the file count:
      // each BulkDirJob is one claimable unit (however many entries it absorbed)
      // plus the leftover per-file entries. Files clustered into a few big dirs
      // would otherwise over-provision threads that find nothing to steal.
      const size_t workCount =
        directQueue ? this->entryQueueIdx_.size() : this->dirJobs_.size() + this->entryQueueIdx_.size();
      int threadCount = ThreadPool::compute_threads(0, workCount, MAX_OPEN_THREADS, 64);
      this->workBatch_ = computeBatchSize(threadCount, workCount);
      this->nextDirJob_.store(0, std::memory_order_relaxed);
      this->nextIndex_.store(0, std::memory_order_relaxed);
      this->matchResult_.store(MatchResult::OK, std::memory_order_relaxed);

      // Open the root directory fd ONCE on this thread, instead of once per
      // worker thread. processStat_ workers read from runDirFd_ instead of
      // opening their own DirFd. Saves (threadCount - 1) openat syscalls.
      this->runDirFd_ = DirFd(this->rootPath_, fileCount);

      this->job_.owner = this;
      this->addon->pool.submit(this->job_, threadCount);
    }

    static void onStatDone_(CacheOpen * self) {
      const MatchResult match = self->matchResult_.load(std::memory_order_relaxed);

      CacheStatus st;
      if (match >= MatchResult::CHANGED) {
        st = CacheStatus::CHANGED;
      } else if (match >= MatchResult::STAT_DIRTY) {
        st = CacheStatus::STATS_DIRTY;
      } else {
        st = CacheStatus::UP_TO_DATE;
      }

      self->finalize_(st);
      self->signal();
    }

    /** The trailer read right after the last section (`body`, else the prefix): verified unless `trusted` (the
     *  instance's own unchanged file), its stat window kept in the state buffer for the open's and the write's stat
     *  matches. False when its checksum does not hold. */
    bool takeTrailer_(
      const uint8_t * prefix, size_t prefixLen, const uint8_t * body, size_t bodyLen, bool trusted
    ) noexcept {
      CacheTrailer trailer;
      memcpy(&trailer, (body != nullptr) ? body + bodyLen : prefix + prefixLen, CACHE_TRAILER_SIZE);
      if (!trusted) {
        XXH3_state_t state;
        XXH3_64bits_reset(&state);
        XXH3_64bits_update(&state, prefix, prefixLen);
        XXH3_64bits_update(&state, body, bodyLen);
        XXH3_64bits_update(&state, &trailer, offsetof(CacheTrailer, checksum));
        if (XXH3_64bits_digest(&state) != trailer.checksum) [[unlikely]] {
          return false;
        }
      }
      this->state_->racySinceNs = trailer.statsSinceNs;
      this->state_->racyWrittenNs = trailer.writtenAtNs;
      return true;
    }

    /**
     * Load the on-disk cache and report status.
     *
     *   - {@link CacheStatus::MISSING} — file missing/truncated, bad
     *     magic, bad header limits, a checksum mismatch (a torn or
     *     edited file), LZ4 body decompress failure, or packed-paths
     *     corruption. `oldBuf` is empty.
     *   - {@link CacheStatus::STALE_VERSION} — well-formed but disk
     *     `version` differs from the caller's. `oldBuf` is populated.
     *   - {@link CacheStatus::STALE} — well-formed at the right version
     *     but fingerprint doesn't match. `oldBuf` is populated.
     *   - {@link CacheStatus::UP_TO_DATE} — passed every load-time
     *     check; may still be downgraded to CHANGED by the caller's
     *     subsequent path-match step.
     */
    CacheStatus readOldCache_(
      OwnedBuf<> & oldBuf, const CacheHeader *& hdr, uint32_t & fileCount, size_t & bodyLen
    ) noexcept {
      const int lockFd = this->lockedFile_.fd;
      if (lockFd < 0) [[unlikely]] {
        return CacheStatus::MISSING;
      }

      // One fstat covers size + stat hash. Stamp resultStat_ now so finalize_
      // doesn't need a second fstat; compare against the previous value when
      // we have a baseline to detect a byte-identical re-open.
      CacheEntry statEntry{};
      if (!FfshFile::fstat_into(lockFd, statEntry)) [[unlikely]] {
        return CacheStatus::MISSING;
      }
      const auto fileSize = static_cast<int64_t>(statEntry.size);
      if (
        std::cmp_less(fileSize, CacheHeader::SIZE + CACHE_TRAILER_SIZE) ||
        std::cmp_greater(fileSize, CACHE_MAX_FILE_SIZE)
      ) [[unlikely]] {
        return CacheStatus::MISSING;
      }
      const size_t diskSize = static_cast<size_t>(fileSize) - CACHE_TRAILER_SIZE;  // the bytes the checksum covers

      // Cache-file unchanged fast path: the flock window guarantees nobody
      // else has touched the file between our writes, and stat-hash equality
      // ⇒ bit-identical contents ⇒ in-memory validation is redundant.
      bool cacheFileUnchanged = false;
      {
        const double prev0 = this->state_->cacheFileStat0;
        const double prev1 = this->state_->cacheFileStat1;
        hashCacheFileStat(statEntry, this->resultStat_);
        if (prev0 != 0.0 || prev1 != 0.0) {
          cacheFileUnchanged = (this->resultStat_[0] == prev0) && (this->resultStat_[1] == prev1);
        }
      }

      // Peek the header so we can size the final buffer correctly. Positional
      // read — leaves the fd's seek position untouched so the disk-side reads
      // below can be issued in any order via pread_at_most.
      CacheHeader peekHdr;
      const int64_t headerRead = this->lockedFile_.pread_at_most(&peekHdr, CacheHeader::SIZE, 0);
      if (headerRead < 0 || std::cmp_less(headerRead, CacheHeader::SIZE)) [[unlikely]] {
        return CacheStatus::MISSING;
      }
      if (!peekHdr.validateLimits()) [[unlikely]] {
        return CacheStatus::MISSING;
      }

      fileCount = peekHdr.fileCount;
      const size_t uncSectionSize = peekHdr.uncompressedSectionSize();
      const size_t uncompBodySize = peekHdr.bodySize();

      const size_t diskPrefix = CacheHeader::SIZE + uncSectionSize;
      if (diskPrefix + uncompBodySize > CACHE_MAX_BODY_SIZE) [[unlikely]] {
        return CacheStatus::MISSING;
      }
      // In-memory dataBuf layout mirrors disk, the body decompressed and aligned and no trailer:
      //   [header][uncompressed section][padding][decompressed body]
      const size_t bodyAt =
        CacheHeader::bodyOffset(peekHdr.uncompressedPayloadItemCount, peekHdr.uncompressedPayloadsLen);
      bodyLen = bodyAt + uncompBodySize;

      if (diskSize < diskPrefix) [[unlikely]] {
        return CacheStatus::MISSING;
      }
      const size_t onDiskBodyLen = diskSize - diskPrefix;
      if (uncompBodySize > 0 && onDiskBodyLen == 0) [[unlikely]] {
        return CacheStatus::MISSING;
      }
      const auto bodyFormat = static_cast<BodyFormat>(peekHdr.bodyFormatByte());
      if (bodyFormat == BodyFormat::PLAIN && onDiskBodyLen != uncompBodySize) [[unlikely]] {
        // PLAIN body has no compression — disk size must match the logical
        // body length exactly. Mismatch ⇒ corruption.
        return CacheStatus::MISSING;
      }

      this->diskVersion_ = peekHdr.version;
      CacheStatus staleStatus = CacheStatus::UP_TO_DATE;
      if (peekHdr.version != this->version_) {
        staleStatus = CacheStatus::STALE_VERSION;
      } else if (!this->hasFingerprint_) {
        if (!peekHdr.fingerprint.is_zero()) {
          staleStatus = CacheStatus::STALE;
        }
      } else if (peekHdr.fingerprint != this->fingerprint_) {
        staleStatus = CacheStatus::STALE;
      }

      // Allocation size depends on body encoding:
      //   PLAIN — body fits 1:1 into final position; just bodyLen.
      //   LZ4   — needs extra tail room so the compressed source can sit at
      //           the end of the alloc while in-place decompression writes
      //           forward into the body region. Capacity required is
      //           bodyAt + max(onDiskBodyLen, uncompBodySize) +
      //           LZ4_DECOMPRESS_INPLACE_MARGIN(onDiskBodyLen) — handles
      //           the incompressible-body edge where the LZ4 frame is
      //           larger than its expanded contents.
      // The checksum is read with the last section, into CACHE_TRAILER_SIZE spare bytes after it.
      size_t allocLen = bodyLen + CACHE_TRAILER_SIZE;
      if (onDiskBodyLen > 0 && bodyFormat == BodyFormat::LZ4) {
        const size_t maxBody = onDiskBodyLen > uncompBodySize ? onDiskBodyLen : uncompBodySize;
        const size_t bodyCap = maxBody + LZ4_DECOMPRESS_INPLACE_MARGIN(onDiskBodyLen);
        const size_t needed = bodyAt + bodyCap + CACHE_TRAILER_SIZE;
        allocLen = std::max(needed, allocLen);
      }
      oldBuf = OwnedBuf<>::alloc(allocLen);
      if (!oldBuf) [[unlikely]] {
        return CacheStatus::MISSING;
      }

      memcpy(oldBuf.ptr, &peekHdr, CacheHeader::SIZE);
      memset(oldBuf.ptr + diskPrefix, 0, bodyAt - diskPrefix);  // JS reaches the padding through a payload's buffer

      // Each section is read straight to its final position, the checksum with the last one; an empty body leaves
      // the uncompressed section last.
      const bool bodyOnDisk = onDiskBodyLen > 0;
      if (uncSectionSize > 0 || !bodyOnDisk) {
        const size_t want = uncSectionSize + (bodyOnDisk ? 0 : CACHE_TRAILER_SIZE);
        const int64_t uncompRead =
          this->lockedFile_.pread_at_most(oldBuf.ptr + CacheHeader::SIZE, want, CacheHeader::SIZE);
        if (uncompRead < 0 || std::cmp_less(uncompRead, want)) [[unlikely]] {
          oldBuf.reset();
          return CacheStatus::MISSING;
        }
      }

      if (bodyOnDisk) {
        // PLAIN: the body read into its final position. LZ4: the compressed body at the alloc's tail, decompressed
        // forward in place below, once the checksum holds.
        uint8_t * const bodyDst = bodyFormat == BodyFormat::PLAIN
          ? oldBuf.ptr + bodyAt
          : oldBuf.ptr + allocLen - onDiskBodyLen - CACHE_TRAILER_SIZE;
        const size_t want = onDiskBodyLen + CACHE_TRAILER_SIZE;
        const int64_t bodyRead = this->lockedFile_.pread_at_most(bodyDst, want, diskPrefix);
        if (bodyRead < 0 || std::cmp_less(bodyRead, want)) [[unlikely]] {
          oldBuf.reset();
          return CacheStatus::MISSING;
        }
        if (!this->takeTrailer_(oldBuf.ptr, diskPrefix, bodyDst, onDiskBodyLen, cacheFileUnchanged)) [[unlikely]] {
          oldBuf.reset();
          return CacheStatus::MISSING;
        }
        if (bodyFormat == BodyFormat::LZ4) {
          const int decompressed = LZ4_decompress_safe(
            reinterpret_cast<const char *>(bodyDst),
            reinterpret_cast<char *>(oldBuf.ptr + bodyAt),
            static_cast<int>(onDiskBodyLen),
            static_cast<int>(uncompBodySize)
          );
          if (decompressed < 0 || std::cmp_not_equal(decompressed, uncompBodySize)) [[unlikely]] {
            oldBuf.reset();
            return CacheStatus::MISSING;
          }
        }
      }

      if (!bodyOnDisk && !this->takeTrailer_(oldBuf.ptr, diskPrefix, nullptr, 0, cacheFileUnchanged)) [[unlikely]] {
        oldBuf.reset();
        return CacheStatus::MISSING;
      }

      oldBuf.truncate(bodyLen);

      hdr = headerOf(oldBuf.ptr);

      if (!cacheFileUnchanged && !hdr->packedPathsValid(oldBuf.ptr)) [[unlikely]] {
        oldBuf.reset();
        return CacheStatus::MISSING;
      }

      return staleStatus;
    }

    FSH_FORCE_INLINE static bool statMatchHashFile_(
      PathResolver & resolver, CacheEntry & entry, const Hash128 & oldContentHash, unsigned char * readBuf
    ) {
      // entry.size is the fresh stat size (== oldSize here), so read exactly it.
      resolver.hash_file(entry.contentHash, readBuf, READ_BUFFER_SIZE, entry.size);
      return entry.contentHash == oldContentHash;
    }

    /** Per-directory threshold for promoting a directory to a BulkDirJob
     *  via getattrlistbulk. Env-tunable via FAST_FS_HASH_BULK_STAT_MIN. */
    static FSH_FORCE_INLINE size_t statBulkThreshold_() noexcept {
      static const size_t threshold = [] {
        const char * env = std::getenv("FAST_FS_HASH_BULK_STAT_MIN");
        if (env && env[0] != '\0') {
          const long val = std::strtol(env, nullptr, 10);
          if (val > 0 && val <= 65536) {
            return static_cast<size_t>(val);
          }
        }
        return STAT_BULK_PER_DIR_MIN;
      }();
      return threshold;
    }

    /** Return the byte offset of the last '/' in `[p, p+n)`, or `n` when
     *  there is no slash. Used to split each packed path into (dir, basename).
     *  Apple-only helper for now; Linux walks the same packed paths but
     *  doesn't currently need basename extraction. */
    static FSH_FORCE_INLINE size_t lastSlash_(const uint8_t * path, size_t n) noexcept {
      for (size_t i = n; i > 0; --i) {
        if (path[i - 1] == '/') {
          return i - 1;
        }
      }
      return n;
    }

    /** Group entries by their parent-directory prefix.
     *
     *  Inputs: runPathEnds_, runPackedPaths_, runEntries_, fileCount_.
     *  Outputs: this->dirJobs_, this->entryQueueIdx_.
     *
     *  Decision is PER directory: each bucket independently crosses or
     *  doesn't cross STAT_BULK_PER_DIR_MIN. A small project with one
     *  big subdirectory and many scattered files still benefits — the big
     *  directory becomes a bulk job; the scattered files stay on fstatat.
     *
     *  On non-macOS (and when no directory holds enough files), the result is
     *  empty dirJobs_ and entryQueueIdx_ = [0..fileCount), preserving today's
     *  per-entry work-stealing. */
    void buildWorkUnits_() noexcept {
      const uint32_t fileCount = this->fileCount_;
      this->dirJobs_.clear();
      this->entryQueueIdx_.clear();
      this->entryQueueIdx_.reserve(fileCount);

#ifdef __APPLE__
      const size_t threshold = statBulkThreshold_();

      // fileCount < threshold: no directory can hold enough files to be promoted, so
      // the whole bucketing pass is wasted work — send every entry to the
      // per-file queue. (A dirty hint implies fileCount >= threshold, since a smaller
      // dirty set takes the directQueue path, so this only fires on the
      // non-dirty full scan where every entry is HAS_OLD.)
      if (this->cancel_.is_fired() || fileCount < threshold) [[unlikely]] {
        for (uint32_t i = 0; i < fileCount; ++i) {
          this->entryQueueIdx_.push_back(i);
        }
        return;
      }

      // With a dirty hint, cluster only entries that still need a stat (the
      // dirty/HAS_OLD set); the clean majority is never enumerated, so a
      // directory is promoted to a bulk job only when its DIRTY count crosses
      // the threshold. A sparse dirty set in a big dir then stays on cheap
      // per-file fstatat instead of a whole-directory getattrlistbulk scan.
      const bool useDirtyIdx = this->usedDirtyIdx_;

      // Per-prefix bucket. unordered_map wins over sort-then-scan here in
      // the typical case: many files share few parent dirs, so hashmap is
      // O(fileCount) with cheap string_view hashes vs sort's O(fileCount log fileCount) with a
      // memcmp comparator that doesn't get amortized away.
      struct Bucket {
        const uint8_t * prefixPtr = nullptr;
        size_t prefixLen = 0;
        std::vector<BulkDirJob::Entry> entries;
      };
      std::unordered_map<std::string_view, Bucket> buckets;
      buckets.reserve(fileCount / 4);

      const auto bucketEntry = [&](uint32_t i, const uint8_t * pathStart, size_t pathLen) {
        const size_t slashPos = lastSlash_(pathStart, pathLen);
        const size_t prefixLen = (slashPos == pathLen) ? 0 : slashPos;
        const size_t baseStart = (slashPos == pathLen) ? 0 : slashPos + 1;
        const size_t baseLen = pathLen - baseStart;

        const std::string_view prefixView(reinterpret_cast<const char *>(pathStart), prefixLen);
        Bucket & bucket = buckets[prefixView];
        if (bucket.entries.empty()) {
          bucket.prefixPtr = pathStart;
          bucket.prefixLen = prefixLen;
        }
        bucket.entries.push_back({
          .name = std::string_view(reinterpret_cast<const char *>(pathStart + baseStart), baseLen),
          .idx = i,
        });
      };

      const uint32_t * const pathEnds = this->runPathEnds_;
      const uint8_t * const packedPaths = this->runPackedPaths_;
      if (useDirtyIdx) {
        // Classification already collected the dirty (HAS_OLD) entries; bucket
        // just those — O(dirty) — deriving each path's bounds by random access
        // into pathEnds instead of re-walking and skip-testing all fileCount.
        for (const uint32_t i : this->dirtyIdx_) {
          const uint32_t start = i == 0 ? 0 : pathEnds[i - 1];
          const uint32_t end = pathEnds[i];
          bucketEntry(i, packedPaths + start, static_cast<size_t>(end - start));
        }
      } else {
        uint32_t prevEnd = 0;
        for (uint32_t i = 0; i < fileCount; ++i) {
          const uint32_t end = pathEnds[i];
          const uint8_t * pathStart = packedPaths + prevEnd;
          const auto pathLen = static_cast<size_t>(end - prevEnd);
          prevEnd = end;
          bucketEntry(i, pathStart, pathLen);
        }
      }

      const size_t rootLen = this->rootPathLen_;
      const bool rootHasTrailingSlash = rootLen > 0 && this->rootPath_[rootLen - 1] == '/';

      for (auto & kv : buckets) {
        Bucket & bucket = kv.second;
        const size_t bucketSize = bucket.entries.size();
        if (bucketSize < threshold) {
          for (const auto & entry : bucket.entries) {
            this->entryQueueIdx_.push_back(entry.idx);
          }
          continue;
        }
        // Build the absolute directory path for the BulkDirJob. The dir-bloat
        // guard now runs inside bulk_stat_dir on the opened fd (opt: one fewer
        // path resolution — no separate probe here).
        std::string dirPath;
        dirPath.reserve(rootLen + 1 + bucket.prefixLen);
        dirPath.assign(this->rootPath_, rootLen);
        if (bucket.prefixLen > 0) {
          if (!rootHasTrailingSlash) {
            dirPath.push_back('/');
          }
          dirPath.append(reinterpret_cast<const char *>(bucket.prefixPtr), bucket.prefixLen);
        }

        // Promote: sort by basename so the bulk callback can use lower_bound.
        BulkDirJob job;
        job.dirPath = std::move(dirPath);
        job.entries = std::move(bucket.entries);
        std::ranges::sort(job.entries, [](const BulkDirJob::Entry & lhs, const BulkDirJob::Entry & rhs) {
          return lhs.name < rhs.name;
        });
        this->dirJobs_.push_back(std::move(job));
      }
#else
      // Non-Apple: no bulk-stat path yet. All entries go to the per-entry queue.
      for (uint32_t i = 0; i < fileCount; ++i) {
        this->entryQueueIdx_.push_back(i);
      }
#endif
    }

    /** Outcome of comparing fresh stat data against the cached values. */
    enum class ReconcileAction : uint8_t {
      CONTINUE,  // entry handled; caller should move on
      ABORT_BATCH,  // matchResult became CHANGED; caller should bail out of its batch
    };

    /**
     * Compare fresh stat data (already in `entry.ino/mtime/ctime/size`) against
     * the captured `old*` values. On match: mark DONE. On size diff: mark
     * STAT_DONE + CHANGED. On metadata-only diff: queue a hash check. On hash
     * mismatch: mark CHANGED.
     *
     * `statOk` must be true if the stat call succeeded. When false, the entry
     * is treated as missing (CHANGED).
     *
     * `resolver` is only consulted when re-hashing is needed. Pass a fully
     * initialized resolver that can `open_file()` the current entry's path.
     */
    FSH_FORCE_INLINE ReconcileAction reconcileStat_(
      CacheEntry & entry,
      uint64_t oldIno,
      uint64_t oldMtime,
      uint64_t oldCtime,
      uint64_t oldSize,
      bool statOk,
      PathResolver & resolver,
      unsigned char * readBuf
    ) const noexcept {
      if (!statOk) [[unlikely]] {
        entry.contentHash.set_zero();  // final: a file that cannot be read has no content to hash later
        entry.ino |= CACHE_S_DONE | INO_CHANGED_BIT;
        this->escalateMatch_(MatchResult::CHANGED);
        return ReconcileAction::ABORT_BATCH;
      }

      if (
        entry.ino == oldIno && entry.mtimeNs == oldMtime && entry.ctimeNs == oldCtime && entry.size == oldSize &&
        !this->state_->racy(oldMtime, oldCtime)
      ) [[likely]] {
        entry.ino |= CACHE_S_DONE;
        return ReconcileAction::CONTINUE;
      }

      if (this->escalateMatch_(MatchResult::STAT_DIRTY)) {
        this->addon->pool.expand(this->job_, 1);
      }

      if (entry.size != oldSize) {
        entry.ino |= CACHE_S_STAT_DONE;
        this->escalateMatch_(MatchResult::CHANGED);
        return ReconcileAction::ABORT_BATCH;
      }

      const Hash128 oldContentHash = entry.contentHash;
      if (entry.size == 0) {
        entry.contentHash.from_xxh128_canonical(XXH3_128bits(nullptr, 0));
        if (entry.contentHash == oldContentHash) {
          entry.ino |= CACHE_S_DONE;
          return ReconcileAction::CONTINUE;
        }
        entry.ino |= CACHE_S_DONE | INO_CHANGED_BIT;
        this->escalateMatch_(MatchResult::CHANGED);
        return ReconcileAction::ABORT_BATCH;
      }
      if (statMatchHashFile_(resolver, entry, oldContentHash, readBuf)) {
        entry.ino |= CACHE_S_DONE;
        return ReconcileAction::CONTINUE;
      }
      entry.ino |= CACHE_S_DONE | INO_CHANGED_BIT;
      this->escalateMatch_(MatchResult::CHANGED);
      return ReconcileAction::ABORT_BATCH;
    }

    /** Phase-1 loop: claim and process dir-jobs (bulk-stat per directory).
     *  Returns CONTINUE on normal exhaustion of the queue, ABORT_BATCH when
     *  the worker should bail (matchResult became CHANGED, cancel fired, or
     *  pool shutdown). Empty dirJobs_ → instant CONTINUE. */
    FSH_FORCE_INLINE ReconcileAction processStatDirJobs_(
      PathResolver & resolver, size_t maxSegCap, unsigned char * readBuf, std::vector<BulkStat> & bulkData
    ) const noexcept {
      const size_t dirJobCount = this->dirJobs_.size();
      if (dirJobCount == 0) {
        return ReconcileAction::CONTINUE;
      }
      const FfshFile::LockCancel * cancel = &this->cancel_;
      const ThreadPool & pool = this->addon->pool;
      for (;;) {
        if (this->matchResult_.load(std::memory_order_relaxed) >= MatchResult::CHANGED) [[unlikely]] {
          return ReconcileAction::ABORT_BATCH;
        }
        if (cancel->is_fired() || pool.is_shutdown()) [[unlikely]] {
          return ReconcileAction::ABORT_BATCH;
        }
        const size_t didx = this->nextDirJob_.fetch_add(1, std::memory_order_relaxed);
        if (didx >= dirJobCount) {
          return ReconcileAction::CONTINUE;
        }
        this->processBulkDir_(this->dirJobs_[didx], resolver, maxSegCap, readBuf, bulkData);
      }
    }

    void processStat_() const {
      const size_t workBatch = this->workBatch_;
      CacheEntry * FSH_RESTRICT const entries = this->runEntries_;
      const uint32_t * FSH_RESTRICT const pathEnds = this->runPathEnds_;
      const uint8_t * FSH_RESTRICT const packedPaths = this->runPackedPaths_;
      const size_t packedPathsSize = this->runPackedPathsSize_;
      const uint32_t * FSH_RESTRICT const entryQueue = this->entryQueueIdx_.data();
      const size_t entryQueueSize = this->entryQueueIdx_.size();
      const FfshFile::LockCancel * cancel = &this->cancel_;
      const ThreadPool & pool = this->addon->pool;

      const char * rootPath = this->rootPath_;
      const size_t rootPathLen = this->rootPathLen_;
      // Use the shared root DirFd opened in doOpen_, instead of opening
      // a per-thread one. Saves (threadCount - 1) openat syscalls per call.
      PathResolver resolver;
      resolver.init(this->runDirFd_, rootPath, rootPathLen);
      const size_t maxSegCap = FSH_MAX_PATH > resolver.prefix_len + 1 ? FSH_MAX_PATH - resolver.prefix_len - 1 : 0;

      // Worker-owned scratch for the whole call. Hash readBuf for
      // statMatchHashFile_; the first 32 KiB is also donated to
      // processBulkDir_'s getattrlistbulk iteration. Bulk Phase A and
      // hash Phase B are serialized, so reusing the region is safe.
      alignas(64) unsigned char readBuf[READ_BUFFER_SIZE];

      // Per-worker bulkData vector, reused across all dir-jobs this worker
      // claims — grows monotonically to the largest dir size then stays put.
      // Eliminates the per-dir-job malloc on the validate hot path.
      std::vector<BulkStat> bulkData;

      // Phase 1: dir-clustered work (large directories via platform bulk-stat).
      // Returns early if matchResult / cancel / shutdown aborts the worker.
      if (this->processStatDirJobs_(resolver, maxSegCap, readBuf, bulkData) == ReconcileAction::ABORT_BATCH)
        [[unlikely]] {
        // one exit to the cleanup every phase shares, at done:
        // NOLINTNEXTLINE(cppcoreguidelines-avoid-goto)
        goto done;
      }

      // Phase 2: per-entry batches over the leftover entries (small dirs +
      // unclustered files). Indexes into entryQueueIdx_ — a possibly-sparse
      // subset of [0..fileCount) when dir-jobs absorbed the large clusters.
      for (;;) {
        if (this->matchResult_.load(std::memory_order_relaxed) >= MatchResult::CHANGED) [[unlikely]] {
          break;
        }
        if (cancel->is_fired() || pool.is_shutdown()) [[unlikely]] {
          break;
        }

        const size_t baseIdx = this->nextIndex_.fetch_add(workBatch, std::memory_order_relaxed);
        if (baseIdx >= entryQueueSize) [[unlikely]] {
          break;
        }
        const size_t batchEnd = baseIdx + workBatch < entryQueueSize ? baseIdx + workBatch : entryQueueSize;

        for (size_t i = baseIdx; i < batchEnd; ++i) {
          const uint32_t idx = entryQueue[i];
          const uint32_t pathEnd = pathEnds[idx];
          const uint32_t pathStart = idx == 0 ? 0U : pathEnds[idx - 1];

          if (pathEnd < pathStart || pathEnd > packedPathsSize) [[unlikely]] {
            this->matchResult_.store(MatchResult::CHANGED, std::memory_order_relaxed);
            goto done;
          }

          CacheEntry & entry = entries[idx];
          const uint64_t inoWithState = entry.ino;
          const uint64_t state = inoWithState & INO_STATE_MASK;

          if (state == CACHE_S_DONE) [[likely]] {
            continue;
          }

          const size_t pathLen = pathEnd - pathStart;
          const uint32_t pathOffset = pathStart;

          if (i + 1 < batchEnd) [[likely]] {
            FSH_PREFETCH_W(&entries[entryQueue[i + 1]]);
            FSH_PREFETCH(packedPaths + pathEnd);
          }

          if (state == CACHE_S_HAS_OLD) [[likely]] {
            if (pathLen > maxSegCap) [[unlikely]] {
              this->matchResult_.store(MatchResult::CHANGED, std::memory_order_relaxed);
              goto done;
            }

            resolver.resolve(packedPaths + pathOffset, pathLen);

            const uint64_t oldIno = inoWithState & INO_VALUE_MASK;
            const uint64_t oldMtime = entry.mtimeNs;
            const uint64_t oldCtime = entry.ctimeNs;
            const uint64_t oldSize = entry.size;

            const bool statOk = resolver.stat_into(entry);
            const ReconcileAction act =
              this->reconcileStat_(entry, oldIno, oldMtime, oldCtime, oldSize, statOk, resolver, readBuf);
            if (act == ReconcileAction::ABORT_BATCH) [[unlikely]] {
              goto done;
            }
            continue;
          }

          this->matchResult_.store(MatchResult::CHANGED, std::memory_order_relaxed);
          goto done;
        }
      }
    done:;
    }

#ifdef __APPLE__
    /** Bulk-stat one directory in two phases. Phase A collects stat data
     *  via getattrlistbulk into per-entry slots; Phase B walks the slots
     *  and reconciles (with fstatat fallback for slots Phase A missed:
     *  file gone, name skipped, listing truncated, dir-open failed).
     *
     *  `bulkData` is reused across calls — caller-owned scratch grows
     *  monotonically to fit the largest dir, eliminating per-call malloc. */
    FSH_NO_INLINE void processBulkDir_(
      const BulkDirJob & job,
      PathResolver & resolver,
      size_t maxSegCap,
      unsigned char * readBuf,
      std::vector<BulkStat> & bulkData
    ) const noexcept {
      CacheEntry * FSH_RESTRICT const entries = this->runEntries_;
      const uint32_t * FSH_RESTRICT const pathEnds = this->runPathEnds_;
      const uint8_t * FSH_RESTRICT const packedPaths = this->runPackedPaths_;

      const size_t n = job.entries.size();
      bulkData.assign(n, {.ino = 0, .mtime_ns = 0, .ctime_ns = 0, .size = 0});

      // Defensive cap: dir-bloat probe already filtered bloated dirs in
      // buildWorkUnits_, but if entries appear between the probe and now
      // (concurrent writer) the bulk enumeration could explode. Cap at
      // bloat × n + 64 so worst-case wasted work matches the probe guard.
      const size_t maxRecords = (n * STAT_BULK_MAX_DIR_BLOAT) + 64;

      constexpr size_t BULK_BUF_SIZE = 32 * 1024;
      static_assert(BULK_BUF_SIZE >= FfshFile::BULK_BUF_MIN_SIZE, "bulk iter buf below documented minimum");
      static_assert(BULK_BUF_SIZE <= READ_BUFFER_SIZE, "bulk iter buf must fit inside the shared readBuf");
      // Bloat guard runs on the already-open dir fd inside bulk_stat_dir (one
      // fewer path resolution than a separate probe): reject the dir when it
      // holds more than bloat × n total entries — bulk would enumerate mostly
      // untracked siblings, so fstatat wins (got < 0 → fallback below).
      const size_t bloatLimit = n * STAT_BULK_MAX_DIR_BLOAT;
      const int got = FfshFile::bulk_stat_dir(
        job.dirPath.c_str(),
        readBuf,
        BULK_BUF_SIZE,
        maxRecords,
        bloatLimit,
        [&](const char * name, size_t name_len, uint64_t ino, uint64_t mtime_ns, uint64_t ctime_ns, uint64_t size) {
          const std::string_view key(name, name_len);
          // a one-way comparator over two types: the ranges form needs it both ways
          // NOLINTNEXTLINE(modernize-use-ranges)
          const auto it = std::lower_bound(
            job.entries.begin(), job.entries.end(), key, [](const BulkDirJob::Entry & entry, std::string_view k) {
              return entry.name < k;
            }
          );
          if (it == job.entries.end() || it->name != key) {
            return;
          }
          const size_t local = static_cast<size_t>(it - job.entries.begin());
          bulkData[local] = {.ino = ino, .mtime_ns = mtime_ns, .ctime_ns = ctime_ns, .size = size};
        }
      );

      const bool bulkAborted = (got < 0);

      for (size_t k = 0; k < n; ++k) {
        const uint32_t entryIdx = job.entries[k].idx;
        CacheEntry & entry = entries[entryIdx];
        const uint64_t inoWithState = entry.ino;
        const uint64_t state = inoWithState & INO_STATE_MASK;
        if (state != CACHE_S_HAS_OLD) {
          continue;
        }

        const uint64_t oldIno = inoWithState & INO_VALUE_MASK;
        const uint64_t oldMtime = entry.mtimeNs;
        const uint64_t oldCtime = entry.ctimeNs;
        const uint64_t oldSize = entry.size;

        const uint32_t pathEnd = pathEnds[entryIdx];
        const uint32_t pathStart = entryIdx == 0 ? 0U : pathEnds[entryIdx - 1];
        const size_t pathLen = pathEnd - pathStart;
        if (pathLen > maxSegCap) [[unlikely]] {  // left HAS_OLD, as the per-file path leaves it
          this->matchResult_.store(MatchResult::CHANGED, std::memory_order_relaxed);
          continue;
        }
        resolver.resolve(packedPaths + pathStart, pathLen);

        const BulkStat & stat = bulkData[k];
        bool statOk;
        if (stat.ino != 0 && !bulkAborted) {
          entry.writeStat(stat.ino & INO_VALUE_MASK, stat.mtime_ns, stat.ctime_ns, stat.size);
          statOk = true;
        } else {
          statOk = resolver.stat_into(entry);
        }
        (void)this->reconcileStat_(entry, oldIno, oldMtime, oldCtime, oldSize, statOk, resolver, readBuf);
      }
    }
#else
    // Stub for non-Apple — never called (dirJobs_ is always empty).
    FSH_FORCE_INLINE void processBulkDir_(
      const BulkDirJob &, PathResolver &, size_t, unsigned char *, std::vector<BulkStat> &
    ) const noexcept {}
#endif
  };

}  // namespace fast_fs_hash

#endif
