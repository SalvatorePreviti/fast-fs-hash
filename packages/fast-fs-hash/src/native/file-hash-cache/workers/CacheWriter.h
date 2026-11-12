#ifndef _FAST_FS_HASH_CACHE_WRITER_H
#define _FAST_FS_HASH_CACHE_WRITER_H

#include "../cache-build.h"
#include "../cache-helpers.h"
#include "../ParsedPayloads.h"
#include "AddonWorker.h"

namespace fast_fs_hash {

  /**
   * Async worker that hashes remaining entries + writes to locked fd.
   *
   * Flow:
   *   1. If encodedPaths differs from dataBuf → build new dataBuf, remap old entries
   *   2. Count unresolved entries (ino state bits != DONE)
   *   3. If work needed → fork hash threads on pool
   *   4. Assemble uncompressed section + body, LZ4 compress body, write directly to the locked cache fd
   *
   * On-disk format: [header:80 uncompressed][uncompressed section][LZ4(body)]
   */
  class CacheWriter final : public AddonWorker {
   public:
    CacheWriter(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      CacheStateBuf * state,
      Napi::ObjectReference && stateRef,
      uint8_t * dataBuf,
      size_t dataLen,
      Napi::ObjectReference && dataRef,
      const uint8_t * encodedPaths,
      size_t encodedLen,
      Napi::ObjectReference && pathsRef,
      uint32_t fileCount,
      const char * rootPath,
      size_t rootPathLen,
      Napi::ObjectReference && rootPathRef,
      ParsedPayloads && compressedPayloads,
      ParsedPayloads && uncompressedPayloads,
      FfshFile && lockedFile,
      bool resolveOnly = false
    ) :
      AddonWorker(env, deferred),
      resolveOnly_(resolveOnly),
      state_(state),
      dataBuf_(dataBuf),
      dataLen_(dataLen),
      encodedPaths_(encodedPaths),
      encodedLen_(encodedLen),
      fileCount_(fileCount),
      lockedFile_(std::move(lockedFile)),
      rootPath_(rootPath),
      rootPathLen_(rootPathLen),
      rootPathRef_(std::move(rootPathRef)),
      compressedPayloads_(std::move(compressedPayloads)),
      uncompressedPayloads_(std::move(uncompressedPayloads)),
      dataRef_(std::move(dataRef)),
      pathsRef_(std::move(pathsRef)),
      stateRef_(std::move(stateRef)) {
      this->cancel_.cancelByte_ = state->cancelByte();
      AddonData * d = this->addon;
      if (d) {
        d->active_cancels.add(&this->cancel_);
      }
    }

    ~CacheWriter() override {
      AddonData * d = this->addon;
      if (d) {
        d->active_cancels.remove(&this->cancel_);
      }
      this->cancel_.fire();
    }

    void Execute() override {
      AddonData * d = this->addon;
      if (this->cancel_.is_fired() || d->pool.is_shutdown()) [[unlikely]] {
        this->signalAndClose_();
        return;
      }

      uint8_t * buf = this->dataBuf_;
      size_t len = this->dataLen_;

      // dataBuf is caller-owned; validate its header against the real length before
      // any fileCount/paths-driven indexing. The JS wrapper always passes a
      // well-formed buffer, but a truncated/replaced one would otherwise read OOB.
      // (SIZE check is first so validateLimits()/totalSize() never deref past the end.)
      const CacheHeader * dhdr = headerOf(this->dataBuf_);
      if (len < CacheHeader::SIZE || !dhdr->validateLimits() || len < dhdr->totalSize()) [[unlikely]] {
        this->signalAndClose_();
        return;
      }

      if (this->encodedPaths_ && this->encodedLen_ > 0) {
        const uint32_t newFc = this->fileCount_;
        const CacheHeader * prevHdr = headerOf(this->dataBuf_);
        const uint32_t oldFc = prevHdr->fileCount;

        const bool sameFiles = pathsMatch(this->encodedPaths_, this->encodedLen_, newFc, this->dataBuf_);

        if (!sameFiles) {
          if (!this->buildRemappedBuf_(prevHdr, oldFc, newFc)) {
            return;
          }
          buf = this->newBuf_.ptr;
          len = this->newBuf_.len;
        }
      }

      this->completeAndWrite_(buf, len);
    }

    void OnOK() override {
      auto e = Napi::Env(this->env);
      if (this->resolveOnly_) {
        // Resolve-only: entries are resolved in dataBuf, no disk write. Always succeeds.
        this->deferred.Resolve(Napi::Number::New(e, 0));
        return;
      }
      if (this->writeSuccess_) {
        this->state_->cacheFileStat0 = this->resultStat_[0];
        this->state_->cacheFileStat1 = this->resultStat_[1];
      }
      this->deferred.Resolve(Napi::Number::New(e, this->writeSuccess_ ? 0 : -1));
    }

   private:
    bool resolveOnly_;
    CacheStateBuf * state_;

    uint8_t * dataBuf_;
    size_t dataLen_;
    const uint8_t * encodedPaths_;
    size_t encodedLen_;
    uint32_t fileCount_;

    FfshFile lockedFile_;

    const char * rootPath_;  // Null-terminated, points into the rootPath buffer (pinned by rootPathRef_)
    size_t rootPathLen_;
    Napi::ObjectReference rootPathRef_;

    ParsedPayloads compressedPayloads_;
    ParsedPayloads uncompressedPayloads_;

    FfshFile::LockCancel cancel_;

    CacheEntry * runEntries_ = nullptr;
    const uint32_t * runPathEnds_ = nullptr;
    const uint8_t * runPackedPaths_ = nullptr;
    size_t runPackedPathsSize_ = 0;
    size_t workBatch_ = 0;
    uint32_t writerFc_ = 0;
    bool writeSuccess_ = false;
    double resultStat_[2] = {0, 0};
    /** Root directory fd shared by all hash workers. Opened once per CacheWriter
     *  run on the libuv thread, instead of once per worker thread (saves
     *  (threadCount - 1) openat syscalls per call). Lifetime: from
     *  completeAndWrite_ until ~CacheWriter. */
    DirFd runDirFd_{};

    OwnedBuf<> newBuf_;

    alignas(64) mutable std::atomic<size_t> nextIndex_{0};

    struct Job : ForkJob<Job, MAX_CACHE_IO_THREADS> {
      CacheWriter * owner;
      void forkWork() noexcept { hashProc_(this->owner); }
      void forkDone() noexcept { onHashDone_(this->owner); }
    };
    Job job_;

    Napi::ObjectReference dataRef_;
    Napi::ObjectReference pathsRef_;
    Napi::ObjectReference stateRef_;

    static_assert(
      READ_BUFFER_SIZE + sizeof(PathResolver) <= ThreadPool::THREAD_STACK_SIZE - 64 * 1024,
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

    FSH_NO_INLINE bool buildRemappedBuf_(const CacheHeader * prevHdr, uint32_t oldFc, uint32_t newFc) noexcept {
      const uint32_t compCount = prevHdr->compressedPayloadItemCount;
      const uint32_t compLen = prevHdr->compressedPayloadsLen;
      const uint32_t uncCount = prevHdr->uncompressedPayloadItemCount;
      const uint32_t uncLen = prevHdr->uncompressedPayloadsLen;

      this->newBuf_ =
        buildCacheDataBuf(this->encodedPaths_, this->encodedLen_, newFc, compCount, compLen, uncCount, uncLen);

      if (!this->newBuf_) {
        this->signalAndClose_("cacheWrite: failed to build dataBuf");
        return false;
      }

      uint8_t * newPtr = this->newBuf_.ptr;
      CacheHeader * newHdr = headerOf(newPtr);
      newHdr->version = prevHdr->version;
      newHdr->fingerprint = prevHdr->fingerprint;
      newHdr->userValue0 = prevHdr->userValue0;
      newHdr->userValue1 = prevHdr->userValue1;
      newHdr->userValue2 = prevHdr->userValue2;
      newHdr->userValue3 = prevHdr->userValue3;

      if (oldFc > 0 && newFc > 0) {
        remapEntries_(this->dataBuf_, oldFc, newPtr, newFc);
      }

      // Copy uncompressed section (identical offset in both old and new bufs:
      // it's right after the header, same size since we rebuilt with same counts).
      if (uncCount > 0 || uncLen > 0) {
        const size_t uncSectionSize = static_cast<size_t>(uncCount) * 4 + uncLen;
        if (uncSectionSize > 0) {
          memcpy(newPtr + CacheHeader::SIZE, this->dataBuf_ + CacheHeader::SIZE, uncSectionSize);
        }
      }

      // Copy compressed payloads (dir + bytes) from old body into new body.
      if (compCount > 0) {
        memcpy(
          compressedPayloadDirOf(newPtr, newFc, uncCount, uncLen),
          compressedPayloadDirOf(this->dataBuf_, oldFc, uncCount, uncLen),
          static_cast<size_t>(compCount) * 4
        );
        if (compLen > 0) {
          memcpy(
            compressedPayloadBytesOf(newPtr, newFc, compCount, newHdr->pathsLen, uncCount, uncLen),
            compressedPayloadBytesOf(this->dataBuf_, oldFc, compCount, prevHdr->pathsLen, uncCount, uncLen),
            compLen
          );
        }
      }

      return true;
    }

    void completeAndWrite_(uint8_t * dbuf, size_t dlen) noexcept {
      if (dlen < CacheHeader::SIZE) [[unlikely]] {
        this->signalAndClose_();
        return;
      }

      CacheHeader * hdr = headerOf(dbuf);
      const uint32_t fc = hdr->fileCount;

      if (!hdr->validateLimits()) [[unlikely]] {
        this->signalAndClose_();
        return;
      }

      this->writerFc_ = fc;
      const uint32_t compCount = hdr->compressedPayloadItemCount;
      const uint32_t uncCount = hdr->uncompressedPayloadItemCount;
      const uint32_t uncLen = hdr->uncompressedPayloadsLen;

      // Count entries that still need stat/hash. workNeeded only sizes the pool,
      // and compute_threads saturates at MAX_CACHE_IO_THREADS once work reaches
      // MAX_CACHE_IO_THREADS * kMinPerThread — so stop counting there (a full
      // sweep is only needed to distinguish "0 work" for the clean-rewrite path).
      constexpr int kMinPerThread = 4;
      size_t workNeeded = 0;
      if (fc > 0) {
        const CacheEntry * ents = entriesOf(dbuf, uncCount, uncLen);
        const size_t saturate = static_cast<size_t>(MAX_CACHE_IO_THREADS) * kMinPerThread;
        for (uint32_t i = 0; i < fc; ++i) {
          if ((ents[i].ino & INO_STATE_MASK) != CACHE_S_DONE) {
            if (++workNeeded >= saturate) {
              break;
            }
          }
        }
      }

      if (workNeeded == 0) {
        if (!this->resolveOnly_) {
          this->writeFile_(dbuf, hdr, fc);
        }
        this->resolveOnly_ ? this->signal() : this->signalAndClose_();
        return;
      }

      if (this->cancel_.is_fired() || this->addon->pool.is_shutdown()) [[unlikely]] {
        this->signalAndClose_();
        return;
      }

      this->runEntries_ = entriesOf(dbuf, uncCount, uncLen);
      this->runPathEnds_ = pathEndsOf(dbuf, fc, compCount, uncCount, uncLen);
      this->runPackedPaths_ = pathsOf(dbuf, fc, compCount, uncCount, uncLen);
      this->runPackedPathsSize_ = hdr->pathsLen;
      this->dataBuf_ = dbuf;

      int threadCount = ThreadPool::compute_threads(0, workNeeded, MAX_CACHE_IO_THREADS, kMinPerThread);
      this->workBatch_ = computeBatchSize(threadCount, fc);
      this->nextIndex_.store(0, std::memory_order_relaxed);

      // Open the root directory fd ONCE on this thread, instead of once per
      // worker thread. processHash_ workers read from runDirFd_ instead of
      // opening their own DirFd. Saves (threadCount - 1) openat syscalls.
      this->runDirFd_ = DirFd(this->rootPath_, fc);

      this->job_.owner = this;
      this->addon->pool.submit(this->job_, threadCount);
    }

    static void onHashDone_(CacheWriter * self) {
      if (self->resolveOnly_) {
        self->signal();  // Resolve only — entries resolved in dataBuf, no disk write, keep fd open
        return;
      }
      if (!self->cancel_.is_fired() && !self->addon->pool.is_shutdown()) [[likely]] {
        uint8_t * buf = self->dataBuf_;
        self->writeFile_(buf, headerOf(buf), self->writerFc_);
      }
      self->signalAndClose_();
    }

    void writeFile_(uint8_t * buf, CacheHeader * hdr, uint32_t fc) noexcept {
      const uint32_t prevCompCount = hdr->compressedPayloadItemCount;
      const uint32_t prevUncCount = hdr->uncompressedPayloadItemCount;
      const uint32_t prevUncLen = hdr->uncompressedPayloadsLen;

      // Fast path (common watch-mode rewrite): with no payloads on either side the
      // dataBuf body is already in on-disk order, so we compress it in place and skip
      // assembleAndWriteCache's body-sized malloc + memcpy. Mirrors CacheWriteNew.
      if (
        prevCompCount == 0 && prevUncCount == 0 && this->compressedPayloads_.count() == 0 &&
        this->uncompressedPayloads_.count() == 0
      ) {
        hdr->compressedPayloadItemCount = 0;
        hdr->compressedPayloadsLen = 0;
        hdr->uncompressedPayloadItemCount = 0;
        hdr->uncompressedPayloadsLen = 0;
        CacheEntry * entries = entriesOf(buf, 0, 0);
        for (uint32_t i = 0; i < fc; ++i) {
          entries[i].ino &= INO_VALUE_MASK;
        }
        const uint8_t * bodyPtr = bodyOf(buf, 0, 0);
        const size_t bodyTotal =
          static_cast<size_t>(fc) * (CacheEntry::STRIDE + CacheEntry::PATH_END_SIZE) + hdr->pathsLen;
        this->writeSuccess_ =
          compressAndWriteCache(hdr, nullptr, 0, bodyPtr, bodyTotal, this->lockedFile_, this->resultStat_);
        return;
      }

      this->writeSuccess_ = assembleAndWriteCache(
        buf,
        hdr,
        fc,
        prevCompCount,
        prevUncCount,
        prevUncLen,
        this->compressedPayloads_,
        this->uncompressedPayloads_,
        this->lockedFile_,
        this->resultStat_
      );
    }

    static void remapEntries_(
      const uint8_t * FSH_RESTRICT oldData, uint32_t oldFc, uint8_t * FSH_RESTRICT newData, uint32_t newFc
    ) noexcept {
      const CacheHeader * oldHdr = headerOf(oldData);
      const uint32_t oldCompCount = oldHdr->compressedPayloadItemCount;
      const uint32_t oldUncCount = oldHdr->uncompressedPayloadItemCount;
      const uint32_t oldUncLen = oldHdr->uncompressedPayloadsLen;
      const CacheEntry * FSH_RESTRICT oldEntries = entriesOf(oldData, oldUncCount, oldUncLen);
      const uint32_t * FSH_RESTRICT oldPe = pathEndsOf(oldData, oldFc, oldCompCount, oldUncCount, oldUncLen);
      const uint8_t * FSH_RESTRICT oldPaths = pathsOf(oldData, oldFc, oldCompCount, oldUncCount, oldUncLen);
      const size_t oldPathsLen = oldHdr->pathsLen;

      const CacheHeader * newHdr = headerOf(newData);
      const uint32_t newCompCount = newHdr->compressedPayloadItemCount;
      const uint32_t newUncCount = newHdr->uncompressedPayloadItemCount;
      const uint32_t newUncLen = newHdr->uncompressedPayloadsLen;
      CacheEntry * FSH_RESTRICT newEntries = entriesOf(newData, newUncCount, newUncLen);
      const uint32_t * FSH_RESTRICT newPe = pathEndsOf(newData, newFc, newCompCount, newUncCount, newUncLen);
      const uint8_t * FSH_RESTRICT newPaths = pathsOf(newData, newFc, newCompCount, newUncCount, newUncLen);
      const size_t newPathsLen = newHdr->pathsLen;

      uint32_t oldOff = 0, newOff = 0;
      size_t oi = 0, ni = 0;

      while (oi < oldFc && ni < newFc) {
        const uint32_t oldEnd = oldPe[oi];
        const uint32_t newEnd = newPe[ni];
        if (oldEnd < oldOff || oldEnd > oldPathsLen || newEnd < newOff || newEnd > newPathsLen) [[unlikely]] {
          return;
        }

        const uint32_t oldSegLen = oldEnd - oldOff;
        const uint32_t newSegLen = newEnd - newOff;
        const uint32_t minLen = oldSegLen < newSegLen ? oldSegLen : newSegLen;

        int cmp = minLen > 0 ? memcmp(oldPaths + oldOff, newPaths + newOff, minLen) : 0;
        if (cmp == 0 && oldSegLen != newSegLen) {
          cmp = oldSegLen < newSegLen ? -1 : 1;
        }

        if (cmp == 0) {
          newEntries[ni] = oldEntries[oi];
          newEntries[ni].ino = (newEntries[ni].ino & INO_VALUE_MASK) | CACHE_S_HAS_OLD;
          oldOff = oldEnd;
          newOff = newEnd;
          ++oi;
          ++ni;
        } else if (cmp < 0) {
          oldOff = oldEnd;
          ++oi;
        } else {
          newOff = newEnd;
          ++ni;
        }
      }
    }

    static void hashProc_(CacheWriter * wr) {
      alignas(64) unsigned char rbuf[READ_BUFFER_SIZE];
      wr->processHash_(rbuf);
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
      ThreadPool & pool = this->addon->pool;

      const char * rootPath = this->rootPath_;
      const size_t rootPathLen = this->rootPathLen_;

      // Use the shared root DirFd opened in completeAndWrite_, instead of
      // opening a per-thread one. Saves (threadCount - 1) openat syscalls.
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
          const uint64_t state = entry.ino & INO_STATE_MASK;

          if (state == CACHE_S_DONE) [[likely]] {
            pathStart = pathEnd;
            continue;
          }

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

          if (state == CACHE_S_HAS_OLD) {
            const uint64_t oldIno = entry.ino & INO_VALUE_MASK;
            const uint64_t oldMtime = entry.mtimeNs;
            const uint64_t oldCtime = entry.ctimeNs;
            const uint64_t oldSize = entry.size;
            const bool statOk = resolver.stat_into(entry);
            if (
              statOk && entry.ino == oldIno && entry.mtimeNs == oldMtime && entry.ctimeNs == oldCtime &&
              entry.size == oldSize
            ) [[likely]] {
              continue;  // stat unchanged → content unchanged
            }
            if (!statOk) [[unlikely]] {
              entry.contentHash.set_zero();
              entry.ino |= INO_CHANGED_BIT;
              continue;
            }
            const Hash128 oldHash = entry.contentHash;
            resolver.hash_file(entry.contentHash, readBuf, readBufSize);
            if (entry.contentHash != oldHash) {
              entry.ino |= INO_CHANGED_BIT;
            }
            continue;
          }

          if (state == CACHE_S_STAT_DONE) {
            const Hash128 oldHash = entry.contentHash;
            if (entry.size == 0) {
              entry.contentHash.from_xxh128(XXH3_128bits(nullptr, 0));
            } else {
              resolver.hash_file(entry.contentHash, readBuf, readBufSize);
            }
            if (entry.contentHash != oldHash) {
              entry.ino |= INO_CHANGED_BIT;
            }
            continue;
          }

          // New entry (NOT_CHECKED) — always changed regardless of stat/hash success
          resolver.stat_and_hash_file(entry, entry.contentHash, readBuf, readBufSize);
          entry.ino |= INO_CHANGED_BIT;
        }
      }
    }
  };

}  // namespace fast_fs_hash

#endif
