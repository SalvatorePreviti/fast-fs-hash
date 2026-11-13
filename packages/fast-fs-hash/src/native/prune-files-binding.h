/**
 * prune-files-binding.h — napi bindings for pruneFiles{,Sync}.
 *
 *   pruneFiles(dir, globs[], exts[], excludeGlobs[], groupSuffixes[], maxCount, olderThanMs, newerThanMs, keep[],
 *              leaseKey, leaseTtlNs, stampCutoffMs, stampName, maxTotalBytes, minFreeBytes, maxDeletes, minEntries,
 *              dryRun, skipHidden, removeAll, dirUnits, keepNewest)
 *     → Promise<{ scanned, deleted, deletedBytes, errors, kept, skipped? }>
 *   pruneFilesSync(...same args...) → same object
 *
 * Positional, in {@link PruneOptions}' field order (a named read per field would cost more than the calls a lease,
 * the interval marker or `minEntries` skip at once). `removeAll` drops the retention stage so every candidate is
 * evicted — the removeFiles{,Sync} entry point shares this binding. The wrapper prepares every argument (globs/exts
 * as arrays, cutoffs as absolute unix ms, so the native side stays clock-free).
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_BINDING_H
#define _FAST_FS_HASH_PRUNE_FILES_BINDING_H

#include "count-files-binding.h"  // shared arg readers: count_read_dirs_ / _string_array_ / _max_ / _bool_
#include "workers/PruneFilesWorker.h"

namespace fast_fs_hash {

  static std::string prune_read_string_(const Napi::Value & v) {
    return v.IsString() ? v.As<Napi::String>().Utf8Value() : std::string();
  }

  /** Arguments 1-21 as {@link PruneOptions}, in its field order. */
  static PruneOptions prune_read_options_(const Napi::CallbackInfo & info) {
    return PruneOptions{
      count_read_string_array_(info[1]), count_read_string_array_(info[2]), count_read_string_array_(info[3]),
      count_read_string_array_(info[4]), count_read_max_(info[5]),          count_read_max_(info[6]),
      count_read_max_(info[7]),          count_read_string_array_(info[8]), prune_read_string_(info[9]),
      count_read_max_(info[10]),         count_read_max_(info[11]),         prune_read_string_(info[12]),
      count_read_max_(info[13]),         count_read_max_(info[14]),         count_read_max_(info[15]),
      count_read_max_(info[16]),         count_read_bool_(info, 17),        count_read_bool_(info, 18),
      count_read_bool_(info, 19),        count_read_bool_(info, 20),        count_read_bool_(info, 21),
    };
  }

  static FSH_FORCE_INLINE bool prune_dir_arg_ok_(const Napi::CallbackInfo & info) {
    return info.Length() >= 1 && (info[0].IsString() || info[0].IsArray());
  }

  /** pruneFilesSync(dir, ...options) */
  static Napi::Value bindPruneFilesSync(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (!prune_dir_arg_ok_(info)) {
      Napi::TypeError::New(env, "pruneFilesSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const PruneOptions o = prune_read_options_(info);
    PruneResult result;
    prune_files_run(count_read_dirs_(info[0]), o, result);
    return prune_result_object(env, result);
  }

  /** pruneFiles(dir, ...options) → Promise<{ scanned, deleted, deletedBytes, errors, kept, skipped? }> */
  static Napi::Value bindPruneFiles(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    if (!prune_dir_arg_ok_(info)) {
      deferred.Reject(Napi::TypeError::New(env, "pruneFiles: dir must be a string or an array of strings").Value());
      return deferred.Promise();
    }
    auto * worker = new PruneFilesWorker(env, deferred, count_read_dirs_(info[0]), prune_read_options_(info));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
