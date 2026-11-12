/**
 * prune-files-binding.h — napi bindings for pruneFiles{,Sync}.
 *
 *   pruneFiles(dir, globs[], exts[], group[], maxCount, olderThanMs,
 *              maxTotalBytes, minFreeBytes, maxDeletes, minEntries, dryRun,
 *              skipHidden, removeAll, newerThanMs, keep[],
 *              leaseKey, leaseTtlNs, stampCutoffMs, stampName, dirUnits,
 *              excludeGlobs[], keepNewest)
 *     → Promise<{ scanned, deleted, deletedBytes, errors, kept }>
 *   pruneFilesSync(...same args...) → same object
 *
 * `removeAll` drops the retention stage so every candidate is evicted — the
 * removeFiles{,Sync} entry point shares this binding rather than duplicating
 * the enumerate → filter → group → unlink pipeline.
 *
 * All filter/policy arguments are prepared by the JS wrapper (globs/exts as
 * arrays, `olderThanMs` as an absolute unix-ms cutoff so the native side stays
 * clock-free) — the native side only reads them.
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_BINDING_H
#define _FAST_FS_HASH_PRUNE_FILES_BINDING_H

#include "count-files-binding.h"  // shared arg readers: count_read_dirs_ / _string_array_ / _max_ / _bool_
#include "workers/PruneFilesWorker.h"

namespace fast_fs_hash {

  /** pruneFilesSync(dir, globs[], exts[], group[], maxCount, olderThanMs, maxTotalBytes, minFreeBytes, maxDeletes,
   * minEntries, dryRun, skipHidden) */
  static Napi::Value bindPruneFilesSync(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "pruneFilesSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = count_read_dirs_(info[0]);
    const std::vector<std::string> globs = count_read_string_array_(info[1]);
    const std::vector<std::string> exts = count_read_string_array_(info[2]);
    const std::vector<std::string> group = count_read_string_array_(info[3]);
    const std::vector<std::string> exclude = count_read_string_array_(info[20]);
    const std::vector<std::string> keep = count_read_string_array_(info[14]);
    const std::string leaseKey = info[15].IsString() ? info[15].As<Napi::String>().Utf8Value() : std::string();
    const std::string stampName = info[18].IsString() ? info[18].As<Napi::String>().Utf8Value() : std::string();
    const PruneOptions o{
      &globs,
      &exts,
      &exclude,
      &group,
      count_read_max_(info[4]),  // maxCount
      count_read_max_(info[5]),  // olderThanMs
      count_read_max_(info[13]),  // newerThanMs (protection floor)
      &keep,
      &leaseKey,
      count_read_max_(info[16]),  // leaseTtlNs
      count_read_max_(info[17]),  // stampCutoffMs
      &stampName,
      count_read_max_(info[6]),  // maxTotalBytes
      count_read_max_(info[7]),  // minFreeBytes
      count_read_max_(info[8]),  // maxDeletes
      count_read_max_(info[9]),  // minEntries
      count_read_bool_(info, 10),  // dryRun
      count_read_bool_(info, 11),  // skipHidden
      count_read_bool_(info, 12),  // removeAll
      count_read_bool_(info, 19),  // dirUnits
      info.Length() <= 21 || info[21].ToBoolean().Value()  // keepNewest (default on)
    };
    PruneResult result;
    prune_files_run(dirs, o, result);
    return prune_result_object(env, result);
  }

  /** pruneFiles(...) → Promise<{ scanned, deleted, deletedBytes, errors, kept }> */
  static Napi::Value bindPruneFiles(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      deferred.Reject(Napi::TypeError::New(env, "pruneFiles: dir must be a string or an array of strings").Value());
      return deferred.Promise();
    }
    auto * worker = new PruneFilesWorker(
      env,
      deferred,
      count_read_dirs_(info[0]),
      count_read_string_array_(info[1]),
      count_read_string_array_(info[2]),
      count_read_string_array_(info[20]),  // excludeGlobs
      count_read_string_array_(info[3]),
      count_read_max_(info[4]),  // maxCount
      count_read_max_(info[5]),  // olderThanMs
      count_read_max_(info[13]),  // newerThanMs (protection floor)
      count_read_max_(info[6]),  // maxTotalBytes
      count_read_max_(info[7]),  // minFreeBytes
      count_read_max_(info[8]),  // maxDeletes
      count_read_max_(info[9]),  // minEntries
      count_read_bool_(info, 10),  // dryRun
      count_read_bool_(info, 11),  // skipHidden
      count_read_bool_(info, 12),  // removeAll
      count_read_string_array_(info[14]),  // keep
      info[15].IsString() ? info[15].As<Napi::String>().Utf8Value() : std::string(),  // leaseKey
      count_read_max_(info[16]),  // leaseTtlNs
      count_read_max_(info[17]),  // stampCutoffMs
      info[18].IsString() ? info[18].As<Napi::String>().Utf8Value() : std::string(),  // stampName
      count_read_bool_(info, 19),  // dirUnits
      info.Length() <= 21 || info[21].ToBoolean().Value()  // keepNewest (default on)
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
