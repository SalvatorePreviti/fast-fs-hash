/**
 * prune-files-binding.h — napi bindings for pruneFiles{,Sync}.
 *
 *   pruneFiles(dir, globs[], exts[], excludeGlobs[], groupSuffixes[], maxCount, olderThanMs, newerThanMs, keep[],
 *              leaseKey, leaseTtlNs, stampCutoffMs, stampName, maxTotalBytes, minFreeBytes, maxDeletes, minEntries,
 *              dryRun, skipHidden, removeAll, dirUnits, keepNewest, listDeleted, moveTo, listFailures)
 *     → Promise<{ scanned, deleted, deletedBytes, errors, kept, skipped?, deletedPaths?, failures? }>
 *   pruneFilesSync(...same args...) → same object
 *
 * Positional, in {@link PruneOptions}' field order (a named read per field would cost more than the calls a lease,
 * the interval marker or `minEntries` skip at once). `removeAll` drops the retention stage so every candidate is
 * evicted — the removeFiles{,Sync} entry point shares this binding. The wrapper prepares every argument (globs/exts
 * as arrays, cutoffs as absolute unix ms, so the native side stays clock-free).
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_BINDING_H
#define _FAST_FS_HASH_PRUNE_FILES_BINDING_H

#include "core/napi-args.h"
#include "tree/PruneFilesWorker.h"

namespace fast_fs_hash {

  static std::string prune_read_string_(const Napi::Value & value) {
    return value.IsString() ? value.As<Napi::String>().Utf8Value() : std::string();
  }

  /** Arguments 1-24 as {@link PruneOptions}, in its field order. */
  static PruneOptions prune_read_options_(const Napi::CallbackInfo & info) {
    return PruneOptions{
      .globs = count_globs_(arg_string_array_(info[1])),
      .exts = arg_string_array_(info[2]),
      .excludeGlobs = count_globs_(arg_string_array_(info[3])),
      .groupSuffixes = arg_string_array_(info[4]),
      .maxCount = arg_max_(info[5]),
      .olderThanMs = arg_max_(info[6]),
      .newerThanMs = arg_max_(info[7]),
      .keep = arg_string_array_(info[8]),
      .leaseKey = prune_read_string_(info[9]),
      .leaseTtlNs = arg_max_(info[10]),
      .stampCutoffMs = arg_max_(info[11]),
      .stampName = prune_read_string_(info[12]),
      .maxTotalBytes = arg_max_(info[13]),
      .minFreeBytes = arg_max_(info[14]),
      .maxDeletes = arg_max_(info[15]),
      .minEntries = arg_max_(info[16]),
      .dryRun = arg_bool_(info, 17),
      .skipHidden = arg_bool_(info, 18),
      .removeAll = arg_bool_(info, 19),
      .dirUnits = arg_bool_(info, 20),
      .keepNewest = arg_bool_(info, 21),
      .listDeleted = arg_bool_(info, 22),
      .moveTo = prune_read_string_(info[23]),
      .listFailures = arg_bool_(info, 24),
    };
  }

  static FSH_FORCE_INLINE bool prune_args_ok_(const Napi::CallbackInfo & info) {
    // A `moveTo` of another type is refused: read as absent, it would delete.
    return info.Length() >= 1 && (info[0].IsString() || info[0].IsArray()) &&
      (info[23].IsUndefined() || info[23].IsString());
  }

  /** pruneFilesSync(dir, ...options) */
  static Napi::Value bindPruneFilesSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!prune_args_ok_(info)) {
      Napi::TypeError::New(env, "pruneFilesSync: dir must be a string or an array of strings, moveTo a string")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = arg_dirs_(info[0]);
    const PruneOptions opts = prune_read_options_(info);
    if (env.IsExceptionPending()) {
      return env.Undefined();  // a list read in part would keep less than asked
    }
    PruneResult result;
    prune_files_run(dirs, opts, result);
    if (result.error != nullptr) [[unlikely]] {
      Napi::Error::New(env, result.error).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return prune_result_object(env, result, opts);
  }

  /** pruneFiles(dir, ...options) → Promise of pruneFilesSync's result object */
  static Napi::Value bindPruneFiles(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (!prune_args_ok_(info)) {
      deferred.Reject(
        Napi::TypeError::New(env, "pruneFiles: dir must be a string or an array of strings, moveTo a string").Value()
      );
      return deferred.Promise();
    }
    auto * worker = new PruneFilesWorker(env, deferred, arg_dirs_(info[0]), prune_read_options_(info));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
