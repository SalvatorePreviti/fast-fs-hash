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

#include "workers/CountFilesWorker.h"
#include "workers/DirStatsWorker.h"

namespace fast_fs_hash {

  /** Read a JS string array into a vector (non-strings skipped). */
  static std::vector<std::string> count_read_string_array_(Napi::Value v) {
    std::vector<std::string> out;
    if (!v.IsArray()) {
      return out;
    }
    auto arr = v.As<Napi::Array>();
    const uint32_t n = arr.Length();
    out.reserve(n);
    for (uint32_t i = 0; i < n; ++i) {
      Napi::Value e = arr.Get(i);
      if (e.IsString()) {
        out.push_back(e.As<Napi::String>().Utf8Value());
      }
    }
    return out;
  }

  /** Read the `dir` arg as a single string or an array of strings into a roots vector. */
  static std::vector<std::string> count_read_dirs_(Napi::Value v) {
    if (v.IsString()) {
      std::vector<std::string> out;
      out.push_back(v.As<Napi::String>().Utf8Value());
      return out;
    }
    return count_read_string_array_(v);  // array (or empty for anything else)
  }

  static FSH_FORCE_INLINE uint64_t count_read_max_(Napi::Value v) {
    if (!v.IsNumber()) {
      return 0;
    }
    const double d = v.As<Napi::Number>().DoubleValue();
    return d > 0 ? static_cast<uint64_t>(d) : 0;
  }

  static FSH_FORCE_INLINE bool count_read_bool_(const Napi::CallbackInfo & info, size_t i) {
    return info.Length() > i && info[i].ToBoolean().Value();
  }

  /** countFilesSync(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → number */
  static Napi::Value bindCountFilesSync(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "countFilesSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = count_read_dirs_(info[0]);
    const std::vector<std::string> globs = count_read_string_array_(info[1]);
    const std::vector<std::string> exts = count_read_string_array_(info[2]);
    const std::vector<std::string> exclude = count_read_string_array_(info[7]);
    const CountFilesOptions o{
      &globs,
      &exts,
      &exclude,
      count_read_max_(info[3]),
      count_read_bool_(info, 4),
      count_read_bool_(info, 5),
      count_read_bool_(info, 6)
    };
    CountFilesResult result;
    count_files_run(dirs, o, result);
    return Napi::Number::New(env, static_cast<double>(result.count));
  }

  /** countFiles(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → Promise<number> */
  static Napi::Value bindCountFiles(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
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

  /** dirStatsSync(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → { count, files, dirs,
   * others, bytes } */
  static Napi::Value bindDirStatsSync(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (info.Length() < 1 || (!info[0].IsString() && !info[0].IsArray())) {
      Napi::TypeError::New(env, "dirStatsSync: dir must be a string or an array of strings")
        .ThrowAsJavaScriptException();
      return env.Undefined();
    }
    const std::vector<std::string> dirs = count_read_dirs_(info[0]);
    const std::vector<std::string> globs = count_read_string_array_(info[1]);
    const std::vector<std::string> exts = count_read_string_array_(info[2]);
    const std::vector<std::string> exclude = count_read_string_array_(info[7]);
    const CountFilesOptions o{
      &globs,
      &exts,
      &exclude,
      count_read_max_(info[3]),
      count_read_bool_(info, 4),
      count_read_bool_(info, 5),
      count_read_bool_(info, 6)
    };
    DirStatsResult result;
    dir_stats_run(dirs, o, result);
    return dir_stats_object(env, result);
  }

  /** dirStats(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → Promise<{ count, files,
   * dirs, others, bytes }>
   */
  static Napi::Value bindDirStats(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    auto deferred = Napi::Promise::Deferred::New(env);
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
      count_read_bool_(info, 6)
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
