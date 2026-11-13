/**
 * DirStatsWorker: async worker that counts entries (broken into files/dirs/
 * others) and sums regular-file sizes under a directory (or directories) on a
 * pool thread. Resolves with { count, files, dirs, others, bytes: bigint }.
 */

#ifndef _FAST_FS_HASH_DIR_STATS_WORKER_H
#define _FAST_FS_HASH_DIR_STATS_WORKER_H

#include "../count-files-core.h"
#include "../core/AddonWorker.h"

namespace fast_fs_hash {

  /** Build the `{ count, files, dirs, others, bytes }` result object (bytes is a BigInt). */
  inline Napi::Object dir_stats_object(Napi::Env env, const DirStatsResult & result) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("count", Napi::Number::New(env, static_cast<double>(result.count)));
    obj.Set("files", Napi::Number::New(env, static_cast<double>(result.files)));
    obj.Set("dirs", Napi::Number::New(env, static_cast<double>(result.dirs)));
    obj.Set("others", Napi::Number::New(env, static_cast<double>(result.others)));
    obj.Set("bytes", Napi::BigInt::New(env, result.bytes));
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
      bool skipHidden
    ) :
      AddonWorker(env, deferred),
      dirs_(std::move(dirs)),
      globs_(std::move(globs)),
      exts_(std::move(exts)),
      excludeGlobs_(std::move(excludeGlobs)),
      max_(max),
      recursive_(recursive),
      onlyFiles_(onlyFiles),
      skipHidden_(skipHidden) {}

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
      };
      dir_stats_run(dirs_, opts, result_);
      this->signal();
    }

    void OnOK() override { this->deferred.Resolve(dir_stats_object(Napi::Env(this->env), this->result_)); }

   private:
    std::vector<std::string> dirs_;
    std::vector<std::string> globs_;
    std::vector<std::string> exts_;
    std::vector<std::string> excludeGlobs_;
    uint64_t max_;
    bool recursive_;
    bool onlyFiles_;
    bool skipHidden_;
    DirStatsResult result_;
  };

}  // namespace fast_fs_hash

#endif
