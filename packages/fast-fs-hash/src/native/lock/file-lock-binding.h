#ifndef _FAST_FS_HASH_FILE_LOCK_BINDING_H
#define _FAST_FS_HASH_FILE_LOCK_BINDING_H

#include "core/napi-args.h"
#include "core/napi-helpers.h"
#include "lock/file-lock-core.h"

namespace fast_fs_hash {

  static FSH_FORCE_INLINE bool file_lock_key_(const Napi::CallbackInfo & info) {
    return fsh_require_string(info.Env(), info[1], "LockFile: key must be a string");
  }

  static FSH_FORCE_INLINE uint32_t file_lock_file_(const Napi::CallbackInfo & info) {
    return info[0].As<Napi::Number>().Uint32Value();
  }

  /** fileLockFile(path) → number, the file's in the calls below */
  static Napi::Value bindFileLockFile(const Napi::CallbackInfo & info) {
    return Napi::Number::New(info.Env(), FileLocks::file(info[0].As<Napi::String>().Utf8Value()));
  }

  /** fileLockTake(file, key, shared) → number: a token, 0 when another has the lock, a libuv error under 0 */
  static Napi::Value bindFileLockTake(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!file_lock_key_(info)) [[unlikely]] {
      return {env, nullptr};
    }
    const uint64_t slot = FileLocks::slot(env, info[1]);
    const int64_t result = FileLocks::take(file_lock_file_(info), slot, arg_bool_(info, 2), AddonData::get(env));
    return Napi::Number::New(env, static_cast<double>(result));
  }

  /** fileLockWait(file, key, shared, id) → Promise<number>, as fileLockTake once the lock is had or cannot be */
  static Napi::Value bindFileLockWait(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!file_lock_key_(info)) [[unlikely]] {
      return {env, nullptr};
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    const double id = info[3].As<Napi::Number>().DoubleValue();
    auto * waiter = new FileLockPromise(env, deferred, id, arg_bool_(info, 2));
    FileLocks::wait(file_lock_file_(info), FileLocks::slot(env, info[1]), waiter);
    return deferred.Promise();
  }

  /** fileLockCancel(file, key, id) → void: the wait resolves to 0, unless it was settled before */
  static Napi::Value bindFileLockCancel(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const double id = info[2].As<Napi::Number>().DoubleValue();
    FileLocks::cancel(file_lock_file_(info), FileLocks::slot(env, info[1]), AddonData::get(env), id);
    return env.Undefined();
  }

  /** fileLockBlock(file, key, shared, ms, last) → number as fileLockTake, undefined while the wait goes on */
  static Napi::Value bindFileLockBlock(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const uint64_t slot = FileLocks::slot(env, info[1]);
    const double ms = info[3].As<Napi::Number>().DoubleValue();
    const int64_t result =
      FileLocks::block(file_lock_file_(info), slot, arg_bool_(info, 2), AddonData::get(env), ms, arg_bool_(info, 4));
    return result == FileLocks::PENDING ? env.Undefined() : Napi::Number::New(env, static_cast<double>(result));
  }

  /** fileLockHolder(file, key) → number: the holder's pid, its negative when this thread is the holder, or 0 */
  static Napi::Value bindFileLockHolder(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const int64_t pid = FileLocks::holder(file_lock_file_(info), FileLocks::slot(env, info[1]), AddonData::get(env));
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
