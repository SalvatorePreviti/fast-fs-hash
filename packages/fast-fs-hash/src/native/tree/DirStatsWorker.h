/**
 * DirStatsWorker: async worker that counts entries (broken into files/dirs/
 * others) and sums regular-file sizes under a directory (or directories) on a
 * pool thread. Resolves with dir_stats_object.
 */

#ifndef _FAST_FS_HASH_DIR_STATS_WORKER_H
#define _FAST_FS_HASH_DIR_STATS_WORKER_H

#include "tree/dir-stats-walk.h"
#include "core/AddonWorker.h"

namespace fast_fs_hash {

  /** Build the `{ count, files, dirs, others, bytes }` result object (bytes, a BigInt, when asked), with `diskBytes`
   *  (a BigInt) and `unreadable` when the disk space was measured, and `newestMtimeMs` when asked. */
  inline Napi::Object dir_stats_object(Napi::Env env, const DirStatsResult & result, bool bytes, bool newestMtime) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("count", Napi::Number::New(env, static_cast<double>(result.count)));
    obj.Set("files", Napi::Number::New(env, static_cast<double>(result.files)));
    obj.Set("dirs", Napi::Number::New(env, static_cast<double>(result.dirs)));
    obj.Set("others", Napi::Number::New(env, static_cast<double>(result.others)));
    if (bytes) {
      obj.Set("bytes", Napi::BigInt::New(env, result.bytes));
    }
    if (result.measured) {
      obj.Set("diskBytes", Napi::BigInt::New(env, result.diskBytes));
      obj.Set("unreadable", Napi::Number::New(env, static_cast<double>(result.unreadable)));
    }
    if (newestMtime) {
      obj.Set("newestMtimeMs", Napi::Number::New(env, result.newestMtimeMs));
    }
    return obj;
  }

  class DirStatsWorker final : public AddonWorker {
   public:
    DirStatsWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::vector<std::string> dirs,
      std::vector<std::string> globs,
      std::vector<std::string> exts,
      std::vector<std::string> excludeGlobs,
      uint64_t max,
      bool recursive,
      bool onlyFiles,
      bool skipHidden,
      bool bytes,
      bool diskBytes,
      bool newestMtime
    ) :
      AddonWorker(env, deferred, /* pWalk */ true),
      dirs_(std::move(dirs)),
      globs_(std::move(globs)),
      exts_(std::move(exts)),
      excludeGlobs_(std::move(excludeGlobs)),
      max_(max),
      recursive_(recursive),
      onlyFiles_(onlyFiles),
      skipHidden_(skipHidden),
      bytes_(bytes),
      diskBytes_(diskBytes),
      newestMtime_(newestMtime) {}

   protected:
    void Execute() override {
      const CountFilesOptions opts{
        .globs = &globs_,
        .exts = &exts_,
        .excludeGlobs = &excludeGlobs_,
        .max = max_,
        .recursive = recursive_,
        .onlyFiles = onlyFiles_,
        .skipHidden = skipHidden_,
        .bytes = bytes_,
        .diskBytes = diskBytes_,
        .newestMtime = newestMtime_,
      };
      dir_stats_run(this->addon->pool, dirs_, opts, result_);
      this->signal();
    }

    void OnOK() override {
      this->deferred.Resolve(dir_stats_object(Napi::Env(this->env), this->result_, this->bytes_, this->newestMtime_));
    }

   private:
    std::vector<std::string> dirs_;
    std::vector<std::string> globs_;
    std::vector<std::string> exts_;
    std::vector<std::string> excludeGlobs_;
    uint64_t max_;
    bool recursive_;
    bool onlyFiles_;
    bool skipHidden_;
    bool bytes_;
    bool diskBytes_;
    bool newestMtime_;
    DirStatsResult result_;
  };

}  // namespace fast_fs_hash

#endif
