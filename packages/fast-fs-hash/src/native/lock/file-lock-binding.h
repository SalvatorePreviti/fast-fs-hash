#ifndef _FAST_FS_HASH_FILE_LOCK_BINDING_H
#define _FAST_FS_HASH_FILE_LOCK_BINDING_H

#include "core/napi-args.h"
#include "core/napi-helpers.h"
#include "lock/file-lock-core.h"

namespace fast_fs_hash {

  static FSH_FORCE_INLINE bool file_lock_key_(const Napi::CallbackInfo & info) {
    return fsh_require_string(info.Env(), info[1], "LockFile: key must be a string");
  }

  static FSH_FORCE_INLINE uint32_t file_lock_path_(const Napi::CallbackInfo & info) {
    return info[0].As<Napi::Number>().Uint32Value();
  }

  /** fileLockPath(path) → number, the path's in the calls below */
  static Napi::Value bindFileLockPath(const Napi::CallbackInfo & info) {
    return Napi::Number::New(info.Env(), FileLocks::path(info[0].As<Napi::String>().Utf8Value()));
  }

  /** fileLockTake(path, key, shared) → number: a token, 0 when another has the lock, a libuv error under 0 */
  static Napi::Value bindFileLockTake(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!file_lock_key_(info)) [[unlikely]] {
      return {env, nullptr};
    }
    const uint64_t slot = FileLocks::slot(env, info[1]);
    const int64_t result = FileLocks::take(file_lock_path_(info), slot, arg_bool_(info, 2), AddonData::get(env));
    return Napi::Number::New(env, static_cast<double>(result));
  }

  /** fileLockWaitId() → number, for the next fileLockWait */
  static Napi::Value bindFileLockWaitId(const Napi::CallbackInfo & info) {
    return Napi::Number::New(info.Env(), static_cast<double>(FileLocks::waitId()));
  }

  /** fileLockWait(path, key, shared, id) → Promise<number>, as fileLockTake once the lock is had or cannot be */
  static Napi::Value bindFileLockWait(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!file_lock_key_(info)) [[unlikely]] {
      return {env, nullptr};
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    const uint64_t id = fsh_u64_saturating(info[3].As<Napi::Number>().DoubleValue());
    auto * waiter = new FileLockPromise(env, deferred, file_lock_path_(info), id, arg_bool_(info, 2));
    FileLocks::wait(FileLocks::slot(env, info[1]), waiter);
    return deferred.Promise();
  }

  /** fileLockCancel(key, id) → void: the wait resolves to 0, unless it was settled before */
  static Napi::Value bindFileLockCancel(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    FileLocks::cancel(FileLocks::slot(env, info[0]), fsh_u64_saturating(info[1].As<Napi::Number>().DoubleValue()));
    return env.Undefined();
  }

  /** fileLockBlock(path, key, shared, ms, nothing, mark) → number as fileLockTake. `nothing` is a function that does
   *  nothing: its call fails once JavaScript is cut, which no other call of N-API tells. `mark`: a key held, shared,
   *  while it blocks, freed here as code that is cut runs no more. */
  static Napi::Value bindFileLockBlock(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const uint64_t slot = FileLocks::slot(env, info[1]);
    const double ms = info[3].As<Napi::Number>().DoubleValue();
    const napi_value nothing = info[4];
    const auto goesOn = [env, nothing] {
      const Napi::HandleScope scope(env);
      napi_value returned;
      return napi_call_function(env, env.Undefined(), nothing, 0, nullptr, &returned) == napi_ok;
    };
    AddonData * const addonData = AddonData::get(env);
    const uint32_t path = file_lock_path_(info);
    const int64_t mark =
      info[5].IsString() ? FileLocks::take(path, FileLocks::slot(env, info[5]), true, addonData) : int64_t{0};
    const int64_t result = FileLocks::block(path, slot, arg_bool_(info, 2), addonData, ms, goesOn);
    if (mark > 0) {
      FileLocks::release(static_cast<uint64_t>(mark));
    }
    return Napi::Number::New(env, static_cast<double>(result));
  }

  /** fileLockHolder(path, key, anew) → number: the holder's pid, its negative when this thread is the holder, or 0 */
  static Napi::Value bindFileLockHolder(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!file_lock_key_(info)) [[unlikely]] {
      return {env, nullptr};
    }
    const uint64_t slot = FileLocks::slot(env, info[1]);
    const int64_t pid = FileLocks::holder(file_lock_path_(info), slot, AddonData::get(env), arg_bool_(info, 2));
    return Napi::Number::New(env, static_cast<double>(pid));
  }

  /** fileLockSlot(key) → number: two keys of one slot are one lock */
  static Napi::Value bindFileLockSlot(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "LockFile: key must be a string")) [[unlikely]] {
      return {env, nullptr};
    }
    return Napi::Number::New(env, static_cast<double>(FileLocks::slot(env, info[0])));
  }

  /** fileLockRelease(token) → void */
  static Napi::Value bindFileLockRelease(const Napi::CallbackInfo & info) {
    FileLocks::release(fsh_u64_saturating(info[0].As<Napi::Number>().DoubleValue()));
    return info.Env().Undefined();
  }

}  // namespace fast_fs_hash

#endif
