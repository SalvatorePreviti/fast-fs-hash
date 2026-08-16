/**
 * PruneFilesWorker: async worker that prunes surplus files from a directory (or
 * directories) on a pool thread. All inputs are copied to owned members on the
 * JS thread before queueing; Execute() runs the pure-C++ core, which enumerates,
 * groups, orders newest-first, and unlinks the surplus. Resolves with
 * { scanned, deleted, deletedBytes: bigint, errors, kept }.
 */

#ifndef _FAST_FS_HASH_PRUNE_FILES_WORKER_H
#define _FAST_FS_HASH_PRUNE_FILES_WORKER_H

#include "../core/AddonWorker.h"
#include "../prune-files-core.h"

namespace fast_fs_hash {

  /** Build the `{ scanned, deleted, deletedBytes, errors, kept }` result object (deletedBytes is a BigInt). */
  inline Napi::Object prune_result_object(Napi::Env env, const PruneResult & r) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("scanned", Napi::Number::New(env, static_cast<double>(r.scanned)));
    obj.Set("deleted", Napi::Number::New(env, static_cast<double>(r.deleted)));
    obj.Set("deletedBytes", Napi::BigInt::New(env, r.deletedBytes));
    obj.Set("errors", Napi::Number::New(env, static_cast<double>(r.errors)));
    obj.Set("kept", Napi::Number::New(env, static_cast<double>(r.kept)));
    if (r.skipped) {
      obj.Set("skipped", Napi::Boolean::New(env, true));
    }
    return obj;
  }

  class PruneFilesWorker final : public AddonWorker {
   public:
    PruneFilesWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::vector<std::string> dirs,
      std::vector<std::string> globs,
      std::vector<std::string> exts,
      std::vector<std::string> excludeGlobs,
      std::vector<std::string> groupSuffixes,
      uint64_t maxCount,
      uint64_t olderThanMs,
      uint64_t newerThanMs,
      uint64_t maxTotalBytes,
      uint64_t minFreeBytes,
      uint64_t maxDeletes,
      uint64_t minEntries,
      bool dryRun,
      bool skipHidden,
      bool removeAll,
      std::vector<std::string> keep,
      std::string leaseKey,
      uint64_t leaseTtlNs,
      uint64_t stampCutoffMs,
      std::string stampName,
      bool dirUnits,
      bool keepNewest
    ) :
      AddonWorker(env, deferred),
      dirs_(std::move(dirs)),
      globs_(std::move(globs)),
      exts_(std::move(exts)),
      excludeGlobs_(std::move(excludeGlobs)),
      groupSuffixes_(std::move(groupSuffixes)),
      maxCount_(maxCount),
      olderThanMs_(olderThanMs),
      newerThanMs_(newerThanMs),
      maxTotalBytes_(maxTotalBytes),
      minFreeBytes_(minFreeBytes),
      maxDeletes_(maxDeletes),
      minEntries_(minEntries),
      dryRun_(dryRun),
      skipHidden_(skipHidden),
      removeAll_(removeAll),
      keep_(std::move(keep)),
      leaseKey_(std::move(leaseKey)),
      leaseTtlNs_(leaseTtlNs),
      stampCutoffMs_(stampCutoffMs),
      stampName_(std::move(stampName)),
      dirUnits_(dirUnits),
      keepNewest_(keepNewest) {}

    void Execute() override {
      const PruneOptions o{&globs_,        &exts_,        &excludeGlobs_, &groupSuffixes_, maxCount_,      olderThanMs_,
                           newerThanMs_,   &keep_,        &leaseKey_,     leaseTtlNs_,     stampCutoffMs_, &stampName_,
                           maxTotalBytes_, minFreeBytes_, maxDeletes_,    minEntries_,     dryRun_,        skipHidden_,
                           removeAll_,     dirUnits_,     keepNewest_};
      prune_files_run(dirs_, o, result_);
      this->signal();
    }

    void OnOK() override { this->deferred.Resolve(prune_result_object(Napi::Env(this->env), this->result_)); }

   private:
    std::vector<std::string> dirs_;
    std::vector<std::string> globs_;
    std::vector<std::string> exts_;
    std::vector<std::string> excludeGlobs_;
    std::vector<std::string> groupSuffixes_;
    uint64_t maxCount_;
    uint64_t olderThanMs_;
    uint64_t newerThanMs_;
    uint64_t maxTotalBytes_;
    uint64_t minFreeBytes_;
    uint64_t maxDeletes_;
    uint64_t minEntries_;
    bool dryRun_;
    bool skipHidden_;
    bool removeAll_;
    std::vector<std::string> keep_;
    std::string leaseKey_;
    uint64_t leaseTtlNs_;
    uint64_t stampCutoffMs_;
    std::string stampName_;
    bool dirUnits_;
    bool keepNewest_;
    PruneResult result_;
  };

}  // namespace fast_fs_hash

#endif
