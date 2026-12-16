/**
 * prune-files-binding.h — napi bindings for pruneFiles{,Sync}.
 *
 *   pruneFiles(dir, globs[], exts[], excludeGlobs[], groupSuffixes[], maxCount, olderThanMs, newerThanMs, keep[],
 *              leaseKey, leaseTtlNs, stampCutoffMs, stampName, maxTotalBytes, minFreeBytes, maxDeletes, minEntries,
 *              dryRun, skipHidden, removeAll, dirUnits, keepNewest, listDeleted, moveTo)
 *     → Promise<{ scanned, deleted, deletedBytes, errors, kept, skipped?, deletedPaths? }>
 *   pruneFilesSync(...same args...) → same object
 *
 * Positional, in {@link PruneOptions}' field order (a named read per field would cost more than the calls a lease,
 * the interval marker or `minEntries` skip at once). `removeAll` drops the retention stage so every candidate is
 * evicted — the removeFiles{,Sync} entry point shares this binding. The wrapper prepares every argument (globs/exts
 * as arrays, cutoffs as absolute unix ms, so the native side stays clock-free).
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_BINDING_H
#define _FAST_FS_HASH_PRUNE_FILES_BINDING_H

#include "tree/count-files-binding.h"  // shared arg readers: count_read_dirs_ / _string_array_ / _max_ / _bool_
#include "tree/PruneFilesWorker.h"

namespace fast_fs_hash {

  static std::string prune_read_string_(const Napi::Value & value) {
    return value.IsString() ? value.As<Napi::String>().Utf8Value() : std::string();
  }

  /** Arguments 1-23 as {@link PruneOptions}, in its field order. */
  static PruneOptions prune_read_options_(const Napi::CallbackInfo & info) {
    return PruneOptions{
      .globs = count_read_string_array_(info[1]),
      .exts = count_read_string_array_(info[2]),
      .excludeGlobs = count_read_string_array_(info[3]),
      .groupSuffixes = count_read_string_array_(info[4]),
      .maxCount = count_read_max_(info[5]),
      .olderThanMs = count_read_max_(info[6]),
      .newerThanMs = count_read_max_(info[7]),
      .keep = count_read_string_array_(info[8]),
      .leaseKey = prune_read_string_(info[9]),
      .leaseTtlNs = count_read_max_(info[10]),
      .stampCutoffMs = count_read_max_(info[11]),
      .stampName = prune_read_string_(info[12]),
      .maxTotalBytes = count_read_max_(info[13]),
      .minFreeBytes = count_read_max_(info[14]),
      .maxDeletes = count_read_max_(info[15]),
      .minEntries = count_read_max_(info[16]),
      .dryRun = count_read_bool_(info, 17),
      .skipHidden = count_read_bool_(info, 18),
      .removeAll = count_read_bool_(info, 19),
      .dirUnits = count_read_bool_(info, 20),
      .keepNewest = count_read_bool_(info, 21),
      .listDeleted = count_read_bool_(info, 22),
      .moveTo = prune_read_string_(info[23]),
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
    const PruneOptions opts = prune_read_options_(info);
    PruneResult result;
    prune_files_run(count_read_dirs_(info[0]), opts, result);
    if (result.error != nullptr) [[unlikely]] {
      Napi::Error::New(env, result.error).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return prune_result_object(env, result, opts.listDeleted);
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
    auto * worker = new PruneFilesWorker(env, deferred, count_read_dirs_(info[0]), prune_read_options_(info));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
