/**
 * PruneFilesWorker: async worker that prunes surplus files from a directory (or
 * directories) on a pool thread. All inputs are copied to owned members on the
 * JS thread before queueing; Execute() runs the pure-C++ core, which enumerates,
 * groups, orders newest-first, and unlinks or moves the surplus. Resolves with
 * { scanned, deleted, deletedBytes: bigint, errors, kept }.
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_WORKER_H
#define _FAST_FS_HASH_PRUNE_FILES_WORKER_H

#include "../core/AddonWorker.h"
#include "../prune-files-core.h"

namespace fast_fs_hash {

  /** Build the `{ scanned, deleted, deletedBytes, errors, kept }` result object (deletedBytes is a BigInt), with
   *  `deletedPaths` when `listDeleted`. */
  inline Napi::Object prune_result_object(Napi::Env env, const PruneResult & result, bool listDeleted) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("scanned", Napi::Number::New(env, static_cast<double>(result.scanned)));
    obj.Set("deleted", Napi::Number::New(env, static_cast<double>(result.deleted)));
    obj.Set("deletedBytes", Napi::BigInt::New(env, result.deletedBytes));
    obj.Set("errors", Napi::Number::New(env, static_cast<double>(result.errors)));
    obj.Set("kept", Napi::Number::New(env, static_cast<double>(result.kept)));
    if (result.skipped) {
      obj.Set("skipped", Napi::Boolean::New(env, true));
    }
    if (listDeleted) [[unlikely]] {
      const size_t n = result.deletedPaths.size();
      const Napi::Array paths = Napi::Array::New(env, n);
      for (size_t i = 0; i < n; ++i) {
        paths.Set(static_cast<uint32_t>(i), Napi::String::New(env, result.deletedPaths[i]));
      }
      obj.Set("deletedPaths", paths);
    }
    return obj;
  }

  class PruneFilesWorker final : public AddonWorker {
   public:
    PruneFilesWorker(
      Napi::Env env, Napi::Promise::Deferred deferred, std::vector<std::string> dirs, PruneOptions options
    ) :
      AddonWorker(env, deferred), dirs_(std::move(dirs)), options_(std::move(options)) {}

   protected:
    void Execute() override {
      ThreadPool::long_walk();
      prune_files_run(this->dirs_, this->options_, this->result_);
      if (this->result_.error != nullptr) [[unlikely]] {
        this->signal(this->result_.error);
        return;
      }
      this->signal();
    }

    void OnOK() override {
      this->deferred.Resolve(prune_result_object(Napi::Env(this->env), this->result_, this->options_.listDeleted));
    }

   private:
    std::vector<std::string> dirs_;
    PruneOptions options_;
    PruneResult result_;
  };

}  // namespace fast_fs_hash

#endif
