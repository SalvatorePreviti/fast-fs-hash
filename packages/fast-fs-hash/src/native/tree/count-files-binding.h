/**
 * count-files-binding.h — napi bindings for countFiles{,Sync}.
 *
 *   countFiles(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → Promise<number>
 *   countFilesSync(...same args...) → number
 *
 * `dir` is an absolute path; `globs` are basename globs; `exts` are lowercased
 * leading-dot extensions (".ts"). Both filter arrays and all flags are prepared
 * by the JS wrapper — the native side only reads them.
 */

#ifndef _FAST_FS_HASH_COUNT_FILES_BINDING_H
#define _FAST_FS_HASH_COUNT_FILES_BINDING_H

#include "core/napi-args.h"
#include "core/napi-helpers.h"
#include "tree/CountFilesWorker.h"
#include "tree/DirStatsWorker.h"

namespace fast_fs_hash {

  static Napi::Value bindCountFilesSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "countFilesSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = arg_dirs_(info[0]);
    const std::vector<std::string> globs = count_globs_(arg_string_array_(info[1]));
    const std::vector<std::string> exts = arg_string_array_(info[2]);
    const std::vector<std::string> exclude = count_globs_(arg_string_array_(info[7]));
    const CountFilesOptions opts{
      .globs = &globs,
      .exts = &exts,
      .excludeGlobs = &exclude,
      .max = arg_max_(info[3]),
      .recursive = arg_bool_(info, 4),
      .onlyFiles = arg_bool_(info, 5),
      .skipHidden = arg_bool_(info, 6),
    };
    if (env.IsExceptionPending()) [[unlikely]] {
      return env.Undefined();  // reading an argument threw
    }
    CountFilesResult result;
    count_files_run(dirs, opts, result);
    return Napi::Number::New(env, static_cast<double>(result.count));
  }

  /** countFiles(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → Promise<number> */
  static Napi::Value bindCountFiles(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      deferred.Reject(Napi::TypeError::New(env, "countFiles: dir must be a string or an array of strings").Value());
      return deferred.Promise();
    }
    auto * worker = new CountFilesWorker(
      env,
      deferred,
      arg_dirs_(info[0]),
      count_globs_(arg_string_array_(info[1])),
      arg_string_array_(info[2]),
      count_globs_(arg_string_array_(info[7])),
      arg_max_(info[3]),
      arg_bool_(info, 4),
      arg_bool_(info, 5),
      arg_bool_(info, 6)
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** dirStatsSync(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[], bytes, diskBytes,
   * newestMtime) → dir_stats_object */
  static Napi::Value bindDirStatsSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "dirStatsSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = arg_dirs_(info[0]);
    const std::vector<std::string> globs = count_globs_(arg_string_array_(info[1]));
    const std::vector<std::string> exts = arg_string_array_(info[2]);
    const std::vector<std::string> exclude = count_globs_(arg_string_array_(info[7]));
    const CountFilesOptions opts{
      .globs = &globs,
      .exts = &exts,
      .excludeGlobs = &exclude,
      .max = arg_max_(info[3]),
      .recursive = arg_bool_(info, 4),
      .onlyFiles = arg_bool_(info, 5),
      .skipHidden = arg_bool_(info, 6),
      .bytes = arg_bool_(info, 8),
      .diskBytes = arg_bool_(info, 9),
      .newestMtime = arg_bool_(info, 10),
    };
    if (env.IsExceptionPending()) [[unlikely]] {
      return env.Undefined();  // reading an argument threw
    }
    DirStatsResult result;
    dir_stats_run(AddonData::get(env)->pool, dirs, opts, result);
    return dir_stats_object(env, result, opts.bytes, opts.newestMtime);
  }

  /** dirStats(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[], bytes, diskBytes,
   * newestMtime) → Promise<dir_stats_object> */
  static Napi::Value bindDirStats(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto deferred = Napi::Promise::Deferred::New(env);
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      deferred.Reject(Napi::TypeError::New(env, "dirStats: dir must be a string or an array of strings").Value());
      return deferred.Promise();
    }
    auto * worker = new DirStatsWorker(
      env,
      deferred,
      arg_dirs_(info[0]),
      count_globs_(arg_string_array_(info[1])),
      arg_string_array_(info[2]),
      count_globs_(arg_string_array_(info[7])),
      arg_max_(info[3]),
      arg_bool_(info, 4),
      arg_bool_(info, 5),
      arg_bool_(info, 6),
      arg_bool_(info, 8),
      arg_bool_(info, 9),
      arg_bool_(info, 10)
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
