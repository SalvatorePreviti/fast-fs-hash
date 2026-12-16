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

#include "napi-helpers.h"
#include "workers/CountFilesWorker.h"
#include "workers/DirStatsWorker.h"

namespace fast_fs_hash {

  /** Read a JS string array into a vector (non-strings skipped). */
  static std::vector<std::string> count_read_string_array_(Napi::Value value) {
    std::vector<std::string> out;
    if (!value.IsArray()) {
      return out;
    }
    const auto arr = value.As<Napi::Array>();
    const uint32_t n = arr.Length();
    out.reserve(n);
    for (uint32_t i = 0; i < n; ++i) {
      const Napi::Value item = arr.Get(i);
      if (item.IsString()) {
        out.push_back(item.As<Napi::String>().Utf8Value());
      }
    }
    return out;
  }

  /** Read the `dir` arg as a single string or an array of strings into a roots vector. */
  static std::vector<std::string> count_read_dirs_(Napi::Value value) {
    if (value.IsString()) {
      std::vector<std::string> out;
      out.push_back(value.As<Napi::String>().Utf8Value());
      return out;
    }
    return count_read_string_array_(value);  // array (or empty for anything else)
  }

  static FSH_FORCE_INLINE uint64_t count_read_max_(Napi::Value value) {
    return value.IsNumber() ? fsh_u64_saturating(value.As<Napi::Number>().DoubleValue()) : 0;
  }

  static FSH_FORCE_INLINE bool count_read_bool_(const Napi::CallbackInfo & info, size_t i) {
    return info.Length() > i && info[i].ToBoolean().Value();
  }

  /** countFilesSync(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → number */
  static Napi::Value bindCountFilesSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "countFilesSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = count_read_dirs_(info[0]);
    const std::vector<std::string> globs = count_read_string_array_(info[1]);
    const std::vector<std::string> exts = count_read_string_array_(info[2]);
    const std::vector<std::string> exclude = count_read_string_array_(info[7]);
    const CountFilesOptions opts{
      .globs = &globs,
      .exts = &exts,
      .excludeGlobs = &exclude,
      .max = count_read_max_(info[3]),
      .recursive = count_read_bool_(info, 4),
      .onlyFiles = count_read_bool_(info, 5),
      .skipHidden = count_read_bool_(info, 6),
    };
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
      count_read_dirs_(info[0]),
      count_read_string_array_(info[1]),
      count_read_string_array_(info[2]),
      count_read_string_array_(info[7]),
      count_read_max_(info[3]),
      count_read_bool_(info, 4),
      count_read_bool_(info, 5),
      count_read_bool_(info, 6)
    );
    worker->Queue();
    return deferred.Promise();
  }

  /** dirStatsSync(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[], bytes, diskBytes) →
   *  dir_stats_object */
  static Napi::Value bindDirStatsSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "dirStatsSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = count_read_dirs_(info[0]);
    const std::vector<std::string> globs = count_read_string_array_(info[1]);
    const std::vector<std::string> exts = count_read_string_array_(info[2]);
    const std::vector<std::string> exclude = count_read_string_array_(info[7]);
    const CountFilesOptions opts{
      .globs = &globs,
      .exts = &exts,
      .excludeGlobs = &exclude,
      .max = count_read_max_(info[3]),
      .recursive = count_read_bool_(info, 4),
      .onlyFiles = count_read_bool_(info, 5),
      .skipHidden = count_read_bool_(info, 6),
      .bytes = count_read_bool_(info, 8),
      .diskBytes = count_read_bool_(info, 9),
    };
    DirStatsResult result;
    dir_stats_run(AddonData::get(env)->pool, dirs, opts, result);
    return dir_stats_object(env, result, opts.bytes);
  }

  /** dirStats(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[], bytes, diskBytes) →
   *  Promise<dir_stats_object> */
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
      count_read_dirs_(info[0]),
      count_read_string_array_(info[1]),
      count_read_string_array_(info[2]),
      count_read_string_array_(info[7]),
      count_read_max_(info[3]),
      count_read_bool_(info, 4),
      count_read_bool_(info, 5),
      count_read_bool_(info, 6),
      count_read_bool_(info, 8),
      count_read_bool_(info, 9)
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
