#ifndef _FAST_FS_HASH_FILE_CACHE_BINDING_H
#define _FAST_FS_HASH_FILE_CACHE_BINDING_H

#include "CacheOpen.h"
#include "CacheOpenLockOnly.h"
#include "CacheWriter.h"
#include "CacheWriteNew.h"
#include "CacheWaitUnlocked.h"
#include "../napi-helpers.h"

namespace fast_fs_hash {

  // - Helper: parse stateBuf from arg[0]

  inline CacheStateBuf * parseStateBuf(const Napi::CallbackInfo & info, Napi::ObjectReference & outRef) {
    if (info.Length() < 1 || !info[0].IsTypedArray()) [[unlikely]] {
      return nullptr;
    }
    auto buf = info[0].As<Napi::Uint8Array>();
    if (buf.ByteLength() < CacheStateBuf::HEADER_SIZE) [[unlikely]] {
      return nullptr;
    }
    outRef = Napi::ObjectReference::New(buf, 1);
    return stateOf(buf.Data());
  }

  /** NUL-terminated UTF-8 path from a Uint8Array arg, read zero-copy. Returns ""
   *  for a missing/empty buffer so callers never dereference null. */
  static FSH_FORCE_INLINE const char * cachePathArg(napi_env env, napi_value v) noexcept {
    size_t len = 0;
    void * data = nullptr;
    if (napi_get_typedarray_info(env, v, nullptr, &len, &data, nullptr, nullptr) != napi_ok || !data || len == 0) {
      return "";
    }
    return static_cast<const char *>(data);
  }

  /**
   * cacheOpen(stateBuf, cachePath, encodedPaths, rootPath, dirtyBuf?, dirtyCount?)
   *   → Promise<Buffer<dataBuf>>
   *
   * Reads version, fingerprint, lockTimeoutMs, fileCount, cachePath from stateBuf.
   * rootPath is a null-terminated UTF-8 byte buffer (read zero-copy, pinned by its ref).
   * Writes status, fileHandle, cacheFileStat0/1 to stateBuf on completion.
   */
  inline Napi::Value bindCacheOpen(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);

    Napi::ObjectReference stateRef;
    CacheStateBuf * state = parseStateBuf(info, stateRef);

    if (!state || info.Length() < 4 || !info[2].IsTypedArray() || !info[3].IsTypedArray()) [[unlikely]] {
      auto buf = Napi::Buffer<uint8_t>::New(env, CacheHeader::SIZE);
      memset(buf.Data(), 0, CacheHeader::SIZE);
      if (state) {
        state->status = static_cast<uint32_t>(CacheStatus::MISSING);
        state->fileHandle = FFSH_FILE_HANDLE_INVALID;
      }
      deferred.Resolve(buf);
      return deferred.Promise();
    }

    auto pathsBuf = info[2].As<Napi::Uint8Array>();
    auto rootBuf = info[3].As<Napi::Uint8Array>();

    // Read config from stateBuf (JS thread — safe).
    const uint32_t version = state->version;
    const uint8_t * fingerprint = state->hasFingerprint() ? state->fingerprint.bytes : nullptr;
    const int timeoutMs = state->lockTimeoutMs;
    const uint32_t fileCount = state->fileCount;
    const char * cachePath = cachePathArg(env, info[1]);
    // rootPath: null-terminated UTF-8 bytes, read zero-copy (pinned by rootRef).
    // Guard the empty buffer: Data() may be null at length 0 — fall back to a
    // valid empty C string so DirFd/PathResolver never dereferences null.
    const char * rootPath = rootBuf.ByteLength() > 0 ? reinterpret_cast<const char *>(rootBuf.Data()) : "";
    const size_t rootPathLen = rootBuf.ByteLength() > 0 ? rootBuf.ByteLength() - 1 : 0;
    auto root_ref = Napi::ObjectReference::New(rootBuf, 1);

    // Optional dirty paths buffer (arg 4) and dirty count (arg 5)
    const uint8_t * dirtyPaths = nullptr;
    size_t dirtyLen = 0;
    uint32_t dirtyCount = 0;
    bool hasDirtyHint = false;
    Napi::ObjectReference dirtyRef;
    if (info.Length() > 4 && !info[4].IsNull() && !info[4].IsUndefined() && info[4].IsTypedArray()) {
      auto dirtyBuf = info[4].As<Napi::Uint8Array>();
      dirtyPaths = dirtyBuf.Data();
      dirtyLen = dirtyBuf.ByteLength();
      hasDirtyHint = true;
      dirtyRef = Napi::ObjectReference::New(dirtyBuf, 1);
      if (info.Length() > 5) {
        napi_get_value_uint32(env, info[5], &dirtyCount);
      }
    }

    auto paths_ref = Napi::ObjectReference::New(pathsBuf, 1);

    auto * worker = new CacheOpen(
      env,
      deferred,
      state,
      std::move(stateRef),
      pathsBuf.Data(),
      pathsBuf.ByteLength(),
      std::move(paths_ref),
      fileCount,
      cachePath,
      rootPath,
      rootPathLen,
      std::move(root_ref),
      version,
      fingerprint,
      timeoutMs,
      dirtyPaths,
      dirtyLen,
      dirtyCount,
      hasDirtyHint,
      std::move(dirtyRef)
    );
    worker->Start();
    return deferred.Promise();
  }

  /**
   * cacheOpenLockOnly(stateBuf, cachePath) -> Promise<undefined>
   *
   * Acquire only the OS lock — no read, no body parsing, no stat loop.
   * Reads lockTimeoutMs, cachePath from stateBuf.
   * Writes status (MISSING on success — lock held, nothing read; else LOCK_FAILED) and fileHandle.
   */
  inline Napi::Value bindCacheOpenLockOnly(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);

    Napi::ObjectReference stateRef;
    CacheStateBuf * state = parseStateBuf(info, stateRef);

    if (!state) [[unlikely]] {
      deferred.Resolve(env.Undefined());
      return deferred.Promise();
    }

    const int timeoutMs = state->lockTimeoutMs;
    const char * cachePath = cachePathArg(env, info[1]);

    auto * worker = new CacheOpenLockOnly(env, deferred, state, std::move(stateRef), cachePath, timeoutMs);
    worker->Start();
    return deferred.Promise();
  }

  /**
   * cacheWrite(stateBuf, dataBuf, encodedPaths, rootPath, compressedPayloads, uncompressedPayloads)
   *   → Promise<number>
   *
   * Reads fileHandle, fileCount, cachePath from stateBuf. rootPath is a
   * null-terminated UTF-8 byte buffer (read zero-copy, pinned by its ref).
   * Writes cacheFileStat0/1 to stateBuf on success.
   */
  inline Napi::Value bindCacheWrite(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);

    Napi::ObjectReference stateRef;
    CacheStateBuf * state = parseStateBuf(info, stateRef);

    if (!state || info.Length() < 6 || !info[1].IsTypedArray() || !info[3].IsTypedArray()) [[unlikely]] {
      deferred.Resolve(Napi::Number::New(env, -1));
      return deferred.Promise();
    }

    auto dataBuf = info[1].As<Napi::Uint8Array>();
    auto data_ref = Napi::ObjectReference::New(dataBuf, 1);
    uint8_t * dataPtr = dataBuf.Data();
    const size_t dataLen = dataBuf.ByteLength();

    const uint8_t * encoded_paths = nullptr;
    size_t encoded_len = 0;
    Napi::ObjectReference paths_ref;
    if (!info[2].IsNull() && !info[2].IsUndefined() && info[2].IsTypedArray()) {
      auto pathsBuf = info[2].As<Napi::Uint8Array>();
      encoded_paths = pathsBuf.Data();
      encoded_len = pathsBuf.ByteLength();
      paths_ref = Napi::ObjectReference::New(pathsBuf, 1);
    }

    // rootPath: null-terminated UTF-8 bytes, read zero-copy (pinned by rootRef).
    auto rootBuf = info[3].As<Napi::Uint8Array>();
    // Guard the empty buffer: Data() may be null at length 0 — fall back to a
    // valid empty C string so DirFd/PathResolver never dereferences null.
    const char * rootPath = rootBuf.ByteLength() > 0 ? reinterpret_cast<const char *>(rootBuf.Data()) : "";
    const size_t rootPathLen = rootBuf.ByteLength() > 0 ? rootBuf.ByteLength() - 1 : 0;
    auto root_ref = Napi::ObjectReference::New(rootBuf, 1);

    ParsedPayloads compressedPayloads(info, 4, CACHE_MAX_COMPRESSED_PAYLOADS, "compressed");
    if (compressedPayloads.has_error) {
      return env.Undefined();
    }
    ParsedPayloads uncompressedPayloads(info, 5, CACHE_MAX_UNCOMPRESSED_PAYLOADS, "uncompressed");
    if (uncompressedPayloads.has_error) {
      return env.Undefined();
    }

    const uint32_t fileCount = state->fileCount;
    const bool resolveOnly = (state->flags & 1) != 0;

    FfshFile lockedFile;
    if (!resolveOnly) {
      // Normal write: take ownership of the locked fd from AddonData
      const int32_t fileHandle = state->fileHandle;
      state->fileHandle = FFSH_FILE_HANDLE_INVALID;
      auto * addon = AddonData::get(env);
      if (addon) [[likely]] {
        lockedFile = addon->takeHeldFile(fileHandle);
      }
    }

    auto * worker = new CacheWriter(
      env,
      deferred,
      state,
      std::move(stateRef),
      dataPtr,
      dataLen,
      std::move(data_ref),
      encoded_paths,
      encoded_len,
      std::move(paths_ref),
      fileCount,
      rootPath,
      rootPathLen,
      std::move(root_ref),
      std::move(compressedPayloads),
      std::move(uncompressedPayloads),
      std::move(lockedFile),
      resolveOnly
    );
    worker->Queue();
    return deferred.Promise();
  }

  /**
   * cacheWriteNew(stateBuf, cachePath, encodedPaths, rootPath, compressedPayloads, uncompressedPayloads, useHeldFd?)
   *   → Promise<number>
   *
   * Reads version, fingerprint, lockTimeoutMs, fileCount, userValue0-3, cachePath from stateBuf.
   * rootPath is a null-terminated UTF-8 byte buffer (read zero-copy, pinned by its ref).
   * Writes cacheFileStat0/1 to stateBuf on success.
   *
   * When `useHeldFd` is truthy, takes the locked fd registered in
   * AddonData (set by a prior cacheOpenLockOnly) instead of acquiring a new
   * lock. The held fd is consumed regardless of write outcome.
   */
  inline Napi::Value bindCacheWriteNew(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);

    Napi::ObjectReference stateRef;
    CacheStateBuf * state = parseStateBuf(info, stateRef);

    if (!state || info.Length() < 6 || !info[2].IsTypedArray() || !info[3].IsTypedArray()) [[unlikely]] {
      deferred.Resolve(Napi::Number::New(env, -1));
      return deferred.Promise();
    }

    auto pathsBuf = info[2].As<Napi::Uint8Array>();
    auto paths_ref = Napi::ObjectReference::New(pathsBuf, 1);

    // rootPath: null-terminated UTF-8 bytes, read zero-copy (pinned by rootRef).
    auto rootBuf = info[3].As<Napi::Uint8Array>();
    // Guard the empty buffer: Data() may be null at length 0 — fall back to a
    // valid empty C string so DirFd/PathResolver never dereferences null.
    const char * rootPath = rootBuf.ByteLength() > 0 ? reinterpret_cast<const char *>(rootBuf.Data()) : "";
    const size_t rootPathLen = rootBuf.ByteLength() > 0 ? rootBuf.ByteLength() - 1 : 0;
    auto root_ref = Napi::ObjectReference::New(rootBuf, 1);

    ParsedPayloads compressedPayloads(info, 4, CACHE_MAX_COMPRESSED_PAYLOADS, "compressed");
    if (compressedPayloads.has_error) {
      return env.Undefined();
    }
    ParsedPayloads uncompressedPayloads(info, 5, CACHE_MAX_UNCOMPRESSED_PAYLOADS, "uncompressed");
    if (uncompressedPayloads.has_error) {
      return env.Undefined();
    }

    // Read all config from stateBuf.
    const uint32_t fileCount = state->fileCount;
    const uint32_t version = state->version;
    const uint8_t * fingerprint = state->hasFingerprint() ? state->fingerprint.bytes : nullptr;
    const int timeoutMs = state->lockTimeoutMs;
    const char * cachePath = cachePathArg(env, info[1]);

    // Optional: take ownership of a held fd (lock-only promote-to-write).
    FfshFile heldFile;
    if (info.Length() > 6 && info[6].ToBoolean()) {
      const int32_t fileHandle = state->fileHandle;
      state->fileHandle = FFSH_FILE_HANDLE_INVALID;
      auto * addon = AddonData::get(env);
      if (addon) [[likely]] {
        heldFile = addon->takeHeldFile(fileHandle);
      }
    }

    auto * worker = new CacheWriteNew(
      env,
      deferred,
      state,
      std::move(stateRef),
      pathsBuf.Data(),
      pathsBuf.ByteLength(),
      std::move(paths_ref),
      fileCount,
      cachePath,
      rootPath,
      rootPathLen,
      std::move(root_ref),
      version,
      fingerprint,
      state->userValue0,
      state->userValue1,
      state->userValue2,
      state->userValue3,
      std::move(compressedPayloads),
      std::move(uncompressedPayloads),
      timeoutMs,
      std::move(heldFile)
    );
    worker->Start();
    return deferred.Promise();
  }

  /**
   * cacheClose(stateBuf) → boolean
   *
   * Reads fileHandle from stateBuf, writes -1, closes the fd. Returns true if closed.
   */
  inline Napi::Value bindCacheClose(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || !info[0].IsTypedArray()) [[unlikely]] {
      return Napi::Boolean::New(env, false);
    }
    auto buf = info[0].As<Napi::Uint8Array>();
    if (buf.ByteLength() < CacheStateBuf::HEADER_SIZE) [[unlikely]] {
      return Napi::Boolean::New(env, false);
    }
    auto * state = stateOf(buf.Data());
    const int32_t handle = state->fileHandle;
    if (handle == FFSH_FILE_HANDLE_INVALID) [[unlikely]] {
      return Napi::Boolean::New(env, false);
    }
    state->fileHandle = FFSH_FILE_HANDLE_INVALID;
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      addon->closeHeldFile(handle);
    }
    return Napi::Boolean::New(env, true);
  }

  /** cacheIsLocked(cachePath: string) → boolean */
  inline Napi::Value bindCacheIsLocked(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) [[unlikely]] {
      Napi::TypeError::New(env, "cacheIsLocked: expected (cachePath: string)").ThrowAsJavaScriptException();
      return env.Undefined();
    }
    char cachePath[FSH_MAX_PATH];
    size_t copied = 0;
    napi_get_value_string_utf8(env, info[0], cachePath, sizeof(cachePath), &copied);
    return Napi::Boolean::New(env, FfshFile::is_locked(cachePath));
  }

  /**
   * cacheWaitUnlocked(stateBuf, lockTimeoutMs) → Promise<boolean>
   *
   * Reads cachePath and cancelFlag from stateBuf.
   */
  inline Napi::Value bindCacheWaitUnlocked(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);

    Napi::ObjectReference stateRef;
    CacheStateBuf * state = parseStateBuf(info, stateRef);

    if (!state) [[unlikely]] {
      deferred.Resolve(Napi::Boolean::New(env, false));
      return deferred.Promise();
    }

    int timeoutMs = -1;
    if (info.Length() >= 3 && !info[2].IsNull() && !info[2].IsUndefined()) {
      napi_get_value_int32(env, info[2], &timeoutMs);
    }

    auto * worker =
      new CacheWaitUnlocked(env, deferred, cachePathArg(env, info[1]), timeoutMs, state->cancelByte(), std::move(stateRef));
    worker->Queue();
    return deferred.Promise();
  }

  /**
   * cacheStatHash(stateBuf) → boolean
   *
   * Reads cachePath from stateBuf, stats the file, hashes stat fields,
   * compares with cacheFileStat0/1 from stateBuf.
   * Returns true if different (cache file changed) or on error.
   */
  inline Napi::Value bindCacheStatHash(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || !info[0].IsTypedArray()) [[unlikely]] {
      return Napi::Boolean::New(env, true);
    }
    auto buf = info[0].As<Napi::Uint8Array>();
    if (buf.ByteLength() < CacheStateBuf::HEADER_SIZE) [[unlikely]] {
      return Napi::Boolean::New(env, true);
    }
    const auto * state = stateOf(buf.Data());

    const int fd = FfshFile::open_rd(cachePathArg(env, info[1]));
    if (fd < 0) [[unlikely]] {
      return Napi::Boolean::New(env, true);
    }

    CacheEntry tmp{};
    const bool statOk = FfshFile::fstat_into(fd, tmp);
    FfshFile::close_fd(fd);
    if (!statOk) [[unlikely]] {
      return Napi::Boolean::New(env, true);
    }

    double newStat[2];
    hashCacheFileStat(tmp, newStat);
    return Napi::Boolean::New(env, newStat[0] != state->cacheFileStat0 || newStat[1] != state->cacheFileStat1);
  }

  /**
   * cacheFileStatGet(stateBuf) → void
   *
   * Reads cachePath from stateBuf, stats the cache file, writes stat hash to stateBuf.
   * On error, writes [0, 0].
   */
  inline Napi::Value bindCacheFileStatGet(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || !info[0].IsTypedArray()) [[unlikely]] {
      return env.Undefined();
    }
    auto buf = info[0].As<Napi::Uint8Array>();
    if (buf.ByteLength() < CacheStateBuf::HEADER_SIZE) [[unlikely]] {
      return env.Undefined();
    }
    auto * state = stateOf(buf.Data());

    const int fd = FfshFile::open_rd(cachePathArg(env, info[1]));
    if (fd < 0) [[unlikely]] {
      state->cacheFileStat0 = 0;
      state->cacheFileStat1 = 0;
      return env.Undefined();
    }

    stampCacheFileStat(&state->cacheFileStat0, fd);
    FfshFile::close_fd(fd);
    return env.Undefined();
  }

  /**
   * cacheFireCancel(stateBuf) → void
   *
   * Called from JS when an AbortSignal fires. Writes 1 to cancelFlag,
   * then finds the active LockCancel whose cancelByte_ points to
   * &state->cancelFlag and calls fire() (CancelIoEx on Windows).
   */
  inline Napi::Value bindCacheFireCancel(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || !info[0].IsTypedArray()) [[unlikely]] {
      return env.Undefined();
    }
    auto buf = info[0].As<Napi::Uint8Array>();
    if (buf.ByteLength() < CacheStateBuf::HEADER_SIZE) [[unlikely]] {
      return env.Undefined();
    }
    auto * state = stateOf(buf.Data());
    state->cancelFlag = 1;
    auto * addon = AddonData::get(env);
    if (addon) [[likely]] {
      addon->active_cancels.fire_by_cancel_byte(state->cancelByte());
    }
    return env.Undefined();
  }

}  // namespace fast_fs_hash

#endif
