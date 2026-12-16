#ifndef _FAST_FS_HASH_CACHE_WRITE_NEW_H
#define _FAST_FS_HASH_CACHE_WRITE_NEW_H

#include <string>

#include "file-hash-cache/cache-build.h"
#include "file-hash-cache/cache-helpers.h"
#include "file-hash-cache/ParsedPayloads.h"
#include "core/AddonWorker.h"

namespace fast_fs_hash {

  /**
   * Static write — acquires an exclusive lock, hashes all files,
   * LZ4-compresses, and writes a brand-new cache file without reading the old one.
   *
   * On-disk format: [header:80 uncompressed][uncompressed section][body, LZ4 or plain][trailer:24]
   *
   * All config (version, fingerprint, lockTimeoutMs, userValues, fileCount)
   * is read from CacheStateBuf by the binding function and copied to member fields.
   * Stat result is written back to CacheStateBuf in OnOK.
   */
  class CacheWriteNew final : public AddonWorker {
   public:
    CacheWriteNew(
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
      double userValue0,
      double userValue1,
      double userValue2,
      double userValue3,
      ParsedPayloads && compressedPayloads,
      ParsedPayloads && uncompressedPayloads,
      int timeoutMs,
      FfshFile && heldFile = {}
    ) :
      AddonWorker(env, deferred),
      state_(state),
      encodedPaths_(encodedPaths),
      encodedLen_(encodedLen),
      fileCount_(fileCount),
      version_(version),
      hasFingerprint_(fingerprint != nullptr),
      timeoutMs_(timeoutMs),
      userValue0_(userValue0),
      userValue1_(userValue1),
      userValue2_(userValue2),
      userValue3_(userValue3),
      cachePath_(cachePath),
      rootPath_(rootPath),
      rootPathLen_(rootPathLen),
      rootPathRef_(std::move(rootPathRef)),
      compressedPayloads_(std::move(compressedPayloads)),
      uncompressedPayloads_(std::move(uncompressedPayloads)),
      lockedFile_(std::move(heldFile)),
      pathsRef_(std::move(pathsRef)),
      stateRef_(std::move(stateRef)) {
      if (fingerprint != nullptr) {
        memcpy(&this->fingerprint_, fingerprint, 16);
      }
      this->cancel_.cancelByte_ = state->cancelByte();
      AddonData * addonData = this->addon;
      if (addonData != nullptr) {
        addonData->active_cancels.add(&this->cancel_);
      }
    }

    ~CacheWriteNew() override {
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
        // A held fd (lock-only promote-to-write) must be unlocked BEFORE we
        // signal JS, same as every other exit — signalAndClose_ is a no-op
        // when no fd is held (open-and-lock path hasn't run yet).
        this->signalAndClose_();
        return;
      }
      // If a held fd was passed in (lock-only promote-to-write path), reuse it
      // — no need to release and re-acquire the OS lock. Otherwise open + lock.
      if (!this->lockedFile_) {
        this->lockedFile_ = FfshFile::open_locked(this->cachePath_.c_str(), this->timeoutMs_, &this->cancel_);
        if (!this->lockedFile_) [[unlikely]] {
          this->signal();
          return;
        }
      }
      this->doWriteNew_();
    }

    void OnOK() override {
      const auto napiEnv = Napi::Env(this->env);
      if (this->writeSuccess_) {
        this->state_->cacheFileStat0 = this->resultStat_[0];
        this->state_->cacheFileStat1 = this->resultStat_[1];
      }
      this->deferred.Resolve(Napi::Number::New(napiEnv, this->writeSuccess_ ? 0 : -1));
    }

   private:
    CacheStateBuf * state_;

    const uint8_t * encodedPaths_;
    size_t encodedLen_;
    uint32_t fileCount_;
    uint32_t version_;
    bool hasFingerprint_;
    int timeoutMs_;
    Hash128 fingerprint_{};
    double userValue0_;
    double userValue1_;
    double userValue2_;
    double userValue3_;

    const std::string cachePath_;  // owned: the path no longer lives in stateBuf
    const char * rootPath_;  // Null-terminated, points into the rootPath buffer (pinned by rootPathRef_)
    size_t rootPathLen_;
    Napi::ObjectReference rootPathRef_;

    ParsedPayloads compressedPayloads_;
    ParsedPayloads uncompressedPayloads_;

    FfshFile::LockCancel cancel_;
    FfshFile lockedFile_;
    /** Taken when the call is made: every stat this write records comes after it (the trailer's racily-clean bound). */
    uint64_t statsSinceNs_ = cacheNowNs();

    CacheEntry * runEntries_ = nullptr;
    const uint32_t * runPathEnds_ = nullptr;
    const uint8_t * runPackedPaths_ = nullptr;
    size_t runPackedPathsSize_ = 0;
    size_t workBatch_ = 0;
    uint32_t writerFc_ = 0;
    bool writeSuccess_ = false;
    double resultStat_[2] = {0, 0};
    /** Root directory fd shared by all hash workers. Opened once per
     *  CacheWriteNew run on the libuv thread, instead of once per worker
     *  thread. Saves (threadCount - 1) openat syscalls per call. */
    DirFd runDirFd_;

    OwnedBuf<> dataBuf_;

    alignas(64) mutable std::atomic<size_t> nextIndex_{0};

    struct Job : ForkJob<Job, MAX_CACHE_IO_THREADS> {
      CacheWriteNew * owner;
      void forkWork() const noexcept {
        ThreadPool::long_list(this->owner->writerFc_);
        hashProc_(this->owner);
      }
      void forkDone() const noexcept { onHashDone_(this->owner); }
    };
    Job job_;

    Napi::ObjectReference pathsRef_;
    Napi::ObjectReference stateRef_;

    static_assert(
      READ_BUFFER_SIZE + sizeof(PathResolver) <= ThreadPool::THREAD_STACK_SIZE - (64 * 1024),
      "buffers exceed pool thread usable stack"
    );

    // Unlock + close the fd BEFORE signaling JS so a fresh open()+flock probe
    // on the JS thread (e.g. FileHashCache.isLocked) sees the lock released by
    // the time the awaited promise resolves. Explicit unlock, not bare close:
    // macOS release-on-close can lag a concurrent flock() under heavy load.
    void signalAndClose_() noexcept {
      this->lockedFile_.unlock_close();
      this->signal();
    }

    void signalAndClose_(const char * error) noexcept {
      this->lockedFile_.unlock_close();
      this->signal(error);
    }

    void doWriteNew_() noexcept {
      const uint32_t fileCount = this->fileCount_;

      this->dataBuf_ = buildCacheDataBuf(this->encodedPaths_, this->encodedLen_, fileCount);
      if (!this->dataBuf_) [[unlikely]] {
        this->signalAndClose_("CacheWriteNew: failed to build dataBuf");
        return;
      }

      CacheHeader * hdr = headerOf(this->dataBuf_.ptr);
      hdr->version = this->version_;
      hdr->userValue0 = this->userValue0_;
      hdr->userValue1 = this->userValue1_;
      hdr->userValue2 = this->userValue2_;
      hdr->userValue3 = this->userValue3_;
      if (this->hasFingerprint_) {
        hdr->fingerprint = this->fingerprint_;
      }

      if (fileCount == 0) {
        this->writeFile_(this->dataBuf_.ptr, hdr, 0);
        this->signalAndClose_();
        return;
      }

      if (this->cancel_.is_fired() || this->addon->pool.is_shutdown()) [[unlikely]] {
        this->signalAndClose_();
        return;
      }

      uint8_t * buf = this->dataBuf_.ptr;
      this->writerFc_ = fileCount;
      // Fresh build: no uncompressed or compressed sections in dataBuf yet, so
      // all offsets use 0 for those counts. writeFile_ fills them at write time.
      this->runEntries_ = entriesOf(buf, 0, 0);
      this->runPathEnds_ = pathEndsOf(buf, fileCount, 0, 0, 0);
      this->runPackedPaths_ = pathsOf(buf, fileCount, 0, 0, 0);
      this->runPackedPathsSize_ = hdr->pathsLen;

      int threadCount = ThreadPool::compute_threads(0, fileCount, MAX_CACHE_IO_THREADS, 4);
      this->workBatch_ = computeBatchSize(threadCount, fileCount);
      this->nextIndex_.store(0, std::memory_order_relaxed);

      // Open the root directory fd ONCE on this thread, instead of once per
      // worker thread. processHash_ workers read from runDirFd_ instead of
      // opening their own DirFd. Saves (threadCount - 1) openat syscalls.
      this->runDirFd_ = DirFd(this->rootPath_, fileCount);

      this->job_.owner = this;
      this->addon->pool.submit(this->job_, threadCount);
    }

    static void onHashDone_(CacheWriteNew * self) {
      if (!self->cancel_.is_fired() && !self->addon->pool.is_shutdown()) [[likely]] {
        uint8_t * buf = self->dataBuf_.ptr;
        self->writeFile_(buf, headerOf(buf), self->writerFc_);
      }
      self->signalAndClose_();
    }

    void writeFile_(uint8_t * buf, CacheHeader * hdr, uint32_t fileCount) noexcept {
      // Fast path (the common no-payload write): the dataBuf body is already
      // [entries][pathEnds][paths] in exact on-disk order (built with
      // compCount=0), so assembleAndWriteCache's separate body buffer + full
      // body memcpy would be pure copy. dataBuf is disposable here, so mask the
      // ino state bits in place and compress straight from it. Byte-identical
      // output, minus one body-sized malloc and memcpy.
      if (this->compressedPayloads_.count() == 0 && this->uncompressedPayloads_.count() == 0) {
        hdr->compressedPayloadItemCount = 0;
        hdr->compressedPayloadsLen = 0;
        hdr->uncompressedPayloadItemCount = 0;
        hdr->uncompressedPayloadsLen = 0;
        CacheEntry * entries = entriesOf(buf, 0, 0);
        for (uint32_t i = 0; i < fileCount; ++i) {
          entries[i].ino &= INO_VALUE_MASK;
        }
        const uint8_t * bodyPtr = bodyOf(buf, 0, 0);
        const size_t bodyTotal =
          (static_cast<size_t>(fileCount) * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE)) + hdr->pathsLen;
        this->writeSuccess_ = compressAndWriteCache(
          hdr, nullptr, 0, bodyPtr, bodyTotal, this->lockedFile_, this->resultStat_, this->statsSinceNs_
        );
        return;
      }
      // Fresh dataBuf: no existing compressed/uncompressed sections, so the
      // "previous" counts are all zero.
      this->writeSuccess_ = assembleAndWriteCache(
        buf,
        hdr,
        fileCount,
        0,
        0,
        0,
        this->compressedPayloads_,
        this->uncompressedPayloads_,
        this->lockedFile_,
        this->resultStat_,
        this->statsSinceNs_
      );
    }

    static void hashProc_(CacheWriteNew * self) {
      alignas(64) unsigned char rbuf[READ_BUFFER_SIZE];
      self->processHash_(rbuf);
    }

    void processHash_(unsigned char * readBuf) const {
      constexpr size_t readBufSize = READ_BUFFER_SIZE;
      const uint32_t fileCount = this->writerFc_;
      const size_t workBatch = this->workBatch_;
      CacheEntry * FSH_RESTRICT const entries = this->runEntries_;
      const uint32_t * FSH_RESTRICT const pathEnds = this->runPathEnds_;
      const uint8_t * FSH_RESTRICT const packedPaths = this->runPackedPaths_;
      const size_t packedPathsSize = this->runPackedPathsSize_;
      const FfshFile::LockCancel * cancel = &this->cancel_;
      const ThreadPool & pool = this->addon->pool;

      const char * rootPath = this->rootPath_;
      const size_t rootPathLen = this->rootPathLen_;

      // Use the shared root DirFd opened in doWriteNew_, instead of opening
      // a per-thread one. Saves (threadCount - 1) openat syscalls per call.
      PathResolver resolver;
      resolver.init(this->runDirFd_, rootPath, rootPathLen);
      const size_t maxSegCap = FSH_MAX_PATH > resolver.prefix_len + 1 ? FSH_MAX_PATH - resolver.prefix_len - 1 : 0;

      for (;;) {
        if (cancel->is_fired() || pool.is_shutdown()) [[unlikely]] {
          break;
        }
        const size_t baseIdx = this->nextIndex_.fetch_add(workBatch, std::memory_order_relaxed);
        if (baseIdx >= fileCount) [[unlikely]] {
          break;
        }
        const size_t batchEnd = baseIdx + workBatch < fileCount ? baseIdx + workBatch : fileCount;

        uint32_t pathStart;
        if (baseIdx == 0) {
          pathStart = 0;
        } else {
          pathStart = pathEnds[baseIdx - 1];
          if (pathStart > packedPathsSize) [[unlikely]] {
            break;
          }
        }

        for (size_t idx = baseIdx; idx < batchEnd; ++idx) {
          const uint32_t pathEnd = pathEnds[idx];
          if (pathEnd < pathStart || pathEnd > packedPathsSize) [[unlikely]] {
            break;
          }

          CacheEntry & entry = entries[idx];
          const size_t pathLen = pathEnd - pathStart;
          const uint32_t pathOffset = pathStart;
          pathStart = pathEnd;
          if (pathLen > maxSegCap) [[unlikely]] {
            continue;
          }

          if (idx + 1 < batchEnd) [[likely]] {
            FSH_PREFETCH_W(&entries[idx + 1]);
            FSH_PREFETCH(packedPaths + pathEnd);
          }

          resolver.resolve(packedPaths + pathOffset, pathLen);

          if (!resolver.stat_and_hash_file(entry, entry.contentHash, readBuf, readBufSize)) [[unlikely]] {
            continue;
          }
        }
      }
    }
  };

}  // namespace fast_fs_hash

#endif
