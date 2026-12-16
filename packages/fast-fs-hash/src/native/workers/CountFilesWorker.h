/**
 * CountFilesWorker: async worker that counts files under a directory on a pool
 * thread. All inputs are copied to owned members on the JS thread before
 * queueing; Execute() runs the pure-C++ core and resolves with the count.
 */

#ifndef _FAST_FS_HASH_COUNT_FILES_WORKER_H
#define _FAST_FS_HASH_COUNT_FILES_WORKER_H

#include "../count-files-core.h"
#include "../core/AddonWorker.h"

namespace fast_fs_hash {

  class CountFilesWorker final : public AddonWorker {
   public:
    CountFilesWorker(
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
      ThreadPool::long_walk();
      const CountFilesOptions opts{
        .globs = &globs_,
        .exts = &exts_,
        .excludeGlobs = &excludeGlobs_,
        .max = max_,
        .recursive = recursive_,
        .onlyFiles = onlyFiles_,
        .skipHidden = skipHidden_,
      };
      count_files_run(dirs_, opts, result_);
      this->signal();
    }

    void OnOK() override {
      this->deferred.Resolve(Napi::Number::New(Napi::Env(this->env), static_cast<double>(this->result_.count)));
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
    CountFilesResult result_;
  };

}  // namespace fast_fs_hash

#endif
