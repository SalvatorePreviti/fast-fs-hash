#include <napi.h>

#include "core/AddonData.h"
#include "hash/digest-functions.h"
#include "file-hash-cache/file-hash-cache-format.h"
#include "hash/stream-functions.h"
#include "lz4/lz4-functions.h"
#include "hash/files-equal-binding.h"
#include "io/write-file-atomic-binding.h"
#include "project/find-project-root-binding.h"
#include "project/find-nearest-file-binding.h"
#include "project/find-nearest-project-files-binding.h"
#include "tree/count-files-binding.h"
#include "tree/clone-tree-binding.h"
#include "git/git-attribute-binding.h"
#include "git/git-config-binding.h"
#include "git/git-diff-binding.h"
#include "git/git-history-binding.h"
#include "git/git-list-binding.h"
#include "git/git-refs-binding.h"
#include "git/git-status-binding.h"
#include "io/normalize-paths-binding.h"
#include "tree/prune-files-binding.h"
#include "hash/InstanceHashWorker_impl.h"  // IWYU pragma: keep
#include "file-hash-cache/file-cache-binding.h"
#include "watch/watch-binding.h"
#include "lease/lease-binding.h"
#include "AddonData_impl.h"  // IWYU pragma: keep

#if __has_include("fsh_build_id.h")
#  include "fsh_build_id.h"  // IWYU pragma: keep (FSH_BUILD_ID)
#else
#  define FSH_BUILD_ID ""  // built without scripts/build-native.js: no id to check
#endif

#if defined(__x86_64__) || defined(_M_X64)
#  include "core/cpu-isa.h"
#endif

namespace {

  Napi::Value poolTrim(const Napi::CallbackInfo & info) {
    auto * addon = fast_fs_hash::AddonData::get(info.Env());
    if (addon != nullptr) [[likely]] {
      addon->pool.trim();
    }
    return info.Env().Undefined();
  }

  /** Which optimized builds this CPU and OS can run: `avx2` the x86-64-v3 one, `avx512` the v4 one. */
  Napi::Value getCpuFeatures(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto obj = Napi::Object::New(env);
#if defined(__x86_64__) || defined(_M_X64)
    const int level = fast_fs_hash::fsh_x86_level(fast_fs_hash::fsh_read_cpuid());
#else
    const int level = 0;
#endif
    obj.Set("avx2", Napi::Boolean::New(env, level >= 3));
    obj.Set("avx512", Napi::Boolean::New(env, level >= 4));
    return obj;
  }

  Napi::Object Init(Napi::Env env, Napi::Object exports) {
    fast_fs_hash::AddonData::init(env);

    // CPU feature detection (used by init-native.ts to pick the right ISA variant)
    exports.Set("getCpuFeatures", Napi::Function::New(env, getCpuFeatures));

    // Digest functions (seed=0, optional outOffset)
    exports.Set("digestBufferTo", Napi::Function::New(env, digest_functions::digestBufferTo));
    exports.Set("digestBufferRangeTo", Napi::Function::New(env, digest_functions::digestBufferRangeTo));
    exports.Set("digestStringTo", Napi::Function::New(env, digest_functions::digestStringTo));

    // File-hashing functions (standalone)
    exports.Set(
      "encodedPathsDigestFilesParallelTo", Napi::Function::New(env, digest_functions::encodedPathsDigestFilesParallelTo)
    );
    exports.Set(
      "encodedPathsDigestFilesSequentialTo",
      Napi::Function::New(env, digest_functions::encodedPathsDigestFilesSequentialTo)
    );
    exports.Set("digestFileTo", Napi::Function::New(env, digest_functions::digestFileTo));

    // Stream functions (state-buffer based, no ObjectWrap)
    exports.Set("streamAllocState", Napi::Function::New(env, stream_functions::streamAllocState));
    exports.Set("streamReset", Napi::Function::New(env, stream_functions::streamReset));
    exports.Set("streamAddBuffer", Napi::Function::New(env, stream_functions::streamAddBuffer));
    exports.Set("streamAddString", Napi::Function::New(env, stream_functions::streamAddString));
    exports.Set("streamDigestTo", Napi::Function::New(env, stream_functions::streamDigestTo));
    exports.Set("streamAddFile", Napi::Function::New(env, stream_functions::streamAddFile));
    exports.Set("streamAddFilesParallel", Napi::Function::New(env, stream_functions::streamAddFilesParallel));
    exports.Set("streamAddFilesSequential", Napi::Function::New(env, stream_functions::streamAddFilesSequential));
    exports.Set("streamIsBusy", Napi::Function::New(env, stream_functions::streamIsBusy));
    exports.Set("streamClone", Napi::Function::New(env, stream_functions::streamClone));

    // Cache functions (always-locking: open acquires lock, write uses locked fd)
    exports.Set("cacheOpen", Napi::Function::New(env, fast_fs_hash::bindCacheOpen));
    exports.Set("cacheOpenLockOnly", Napi::Function::New(env, fast_fs_hash::bindCacheOpenLockOnly));
    exports.Set("cacheWrite", Napi::Function::New(env, fast_fs_hash::bindCacheWrite));
    exports.Set("cacheWriteNew", Napi::Function::New(env, fast_fs_hash::bindCacheWriteNew));

    // ABI guard — JS asserts these against its own constants at load, so a stale
    // native binary paired with newer JS fails loudly instead of misreading fields.
    exports.Set("cacheAbiVersion", Napi::Number::New(env, static_cast<double>(fast_fs_hash::CACHE_ABI_VERSION)));
    exports.Set("buildId", Napi::String::New(env, FSH_BUILD_ID));
    exports.Set(
      "cacheAbiStateHeaderSize", Napi::Number::New(env, static_cast<double>(fast_fs_hash::CacheStateBuf::HEADER_SIZE))
    );
    exports.Set("cacheAbiHeaderSize", Napi::Number::New(env, static_cast<double>(fast_fs_hash::CacheHeader::SIZE)));

    // Cache close / query / cancel
    exports.Set("cacheClose", Napi::Function::New(env, fast_fs_hash::bindCacheClose));
    exports.Set("cacheIsLocked", Napi::Function::New(env, fast_fs_hash::bindCacheIsLocked));
    exports.Set("cacheWaitUnlocked", Napi::Function::New(env, fast_fs_hash::bindCacheWaitUnlocked));
    exports.Set("cacheFireCancel", Napi::Function::New(env, fast_fs_hash::bindCacheFireCancel));
    exports.Set("cacheStatHash", Napi::Function::New(env, fast_fs_hash::bindCacheStatHash));

    // File comparison
    exports.Set("filesEqual", Napi::Function::New(env, fast_fs_hash::bindFilesEqual));
    exports.Set("writeFileAtomic", Napi::Function::New(env, fast_fs_hash::bindWriteFileAtomic));
    exports.Set("writeFileAtomicIfChanged", Napi::Function::New(env, fast_fs_hash::bindWriteFileAtomicIfChanged));

    // Path normalization (relativize + sort + dedup over the encoded buffer)
    exports.Set("normalizeEncodePaths", Napi::Function::New(env, fast_fs_hash::bindNormalizeEncodePaths));

    // Project root discovery
    exports.Set("findProjectRoot", Napi::Function::New(env, fast_fs_hash::bindFindProjectRoot));
    exports.Set("findProjectRootSync", Napi::Function::New(env, fast_fs_hash::bindFindProjectRootSync));

    // Nearest project files (faster — no gitRoot / no root* / early-exit)
    exports.Set("findNearestProjectFiles", Napi::Function::New(env, fast_fs_hash::bindFindNearestProjectFiles));
    exports.Set("findNearestProjectFilesSync", Napi::Function::New(env, fast_fs_hash::bindFindNearestProjectFilesSync));
    exports.Set("findNearestFile", Napi::Function::New(env, fast_fs_hash::bindFindNearestFile));
    exports.Set("findNearestFileSync", Napi::Function::New(env, fast_fs_hash::bindFindNearestFileSync));

    // Directory file counting (readdir/FindFirstFile with glob/extension filters + early-exit)
    exports.Set("countFiles", Napi::Function::New(env, fast_fs_hash::bindCountFiles));
    exports.Set("countFilesSync", Napi::Function::New(env, fast_fs_hash::bindCountFilesSync));

    // Directory stats: count + summed size (bigint)
    exports.Set("dirStats", Napi::Function::New(env, fast_fs_hash::bindDirStats));
    exports.Set("dirStatsSync", Napi::Function::New(env, fast_fs_hash::bindDirStatsSync));

    // Each named file's git status against its work tree's index, no git process
    exports.Set("gitStatus", Napi::Function::New(env, fast_fs_hash::bindGitStatus));
    exports.Set("gitStatusSync", Napi::Function::New(env, fast_fs_hash::bindGitStatusSync));

    // One git attribute's state for each path, no git process
    exports.Set("gitAttribute", Napi::Function::New(env, fast_fs_hash::bindGitAttribute));
    exports.Set("gitAttributeSync", Napi::Function::New(env, fast_fs_hash::bindGitAttributeSync));

    // A work tree's tracked files, and its untracked or ignored entries, as git ls-files lists them, no git process
    exports.Set("gitTracked", Napi::Function::New(env, fast_fs_hash::bindGitList<fast_fs_hash::git_tracked_options_>));
    exports.Set(
      "gitTrackedSync", Napi::Function::New(env, fast_fs_hash::bindGitListSync<fast_fs_hash::git_tracked_options_>)
    );
    exports.Set(
      "gitUntracked", Napi::Function::New(env, fast_fs_hash::bindGitList<fast_fs_hash::git_untracked_options_>)
    );
    exports.Set(
      "gitUntrackedSync", Napi::Function::New(env, fast_fs_hash::bindGitListSync<fast_fs_hash::git_untracked_options_>)
    );

    // What changed between two trees, or a tree and the index, and an object id made short, no git process
    using fast_fs_hash::GitDiffOptions;
    using fast_fs_hash::GitShortIdOptions;
    exports.Set(
      "gitDiffTrees", Napi::Function::New(env, fast_fs_hash::bindGitObjects<GitDiffOptions, fast_fs_hash::git_diff_run>)
    );
    exports.Set(
      "gitDiffTreesSync",
      Napi::Function::New(env, fast_fs_hash::bindGitObjectsSync<GitDiffOptions, fast_fs_hash::git_diff_run>)
    );
    exports.Set(
      "gitShortId",
      Napi::Function::New(env, fast_fs_hash::bindGitObjects<GitShortIdOptions, fast_fs_hash::git_short_id_run>)
    );
    exports.Set(
      "gitShortIdSync",
      Napi::Function::New(env, fast_fs_hash::bindGitObjectsSync<GitShortIdOptions, fast_fs_hash::git_short_id_run>)
    );

    // Git's config, every entry, no git process
    exports.Set("gitConfigEntries", Napi::Function::New(env, fast_fs_hash::bindGitConfigEntries));
    exports.Set("gitConfigEntriesSync", Napi::Function::New(env, fast_fs_hash::bindGitConfigEntriesSync));

    // A repository's refs and work trees, no git process
    {
      using namespace fast_fs_hash;
      exports.Set("gitRefs", Napi::Function::New(env, bindGitRefs<git_refs_call_>));
      exports.Set("gitRefsSync", Napi::Function::New(env, bindGitRefsSync<git_refs_call_>));
      exports.Set("gitRefList", Napi::Function::New(env, bindGitRefs<git_ref_list_call_>));
      exports.Set("gitRefListSync", Napi::Function::New(env, bindGitRefsSync<git_ref_list_call_>));
      exports.Set("gitWorktrees", Napi::Function::New(env, bindGitRefs<git_worktrees_call_>));
      exports.Set("gitWorktreesSync", Napi::Function::New(env, bindGitRefsSync<git_worktrees_call_>));

      // Revisions, objects, trees and history, no git process
      exports.Set("gitResolve", Napi::Function::New(env, bindGitHistory<git_resolve_call_>));
      exports.Set("gitResolveSync", Napi::Function::New(env, bindGitHistorySync<git_resolve_call_>));
      exports.Set("gitRead", Napi::Function::New(env, bindGitHistory<git_read_call_>));
      exports.Set("gitReadSync", Napi::Function::New(env, bindGitHistorySync<git_read_call_>));
      exports.Set("gitTree", Napi::Function::New(env, bindGitHistory<git_tree_call_>));
      exports.Set("gitTreeSync", Napi::Function::New(env, bindGitHistorySync<git_tree_call_>));
      exports.Set("gitMergeBases", Napi::Function::New(env, bindGitHistory<git_pair_call_<git_merge_bases_ask_>>));
      exports.Set(
        "gitMergeBasesSync", Napi::Function::New(env, bindGitHistorySync<git_pair_call_<git_merge_bases_ask_>>)
      );
      exports.Set("gitIsAncestor", Napi::Function::New(env, bindGitHistory<git_pair_call_<git_is_ancestor_ask_>>));
      exports.Set(
        "gitIsAncestorSync", Napi::Function::New(env, bindGitHistorySync<git_pair_call_<git_is_ancestor_ask_>>)
      );
      exports.Set(
        "gitAheadBehind",
        Napi::Function::New(env, bindGitHistory<git_pair_call_<git_ahead_behind_ask_, GitRevisions::Means::COMMIT>>)
      );
      exports.Set(
        "gitAheadBehindSync",
        Napi::Function::New(env, bindGitHistorySync<git_pair_call_<git_ahead_behind_ask_, GitRevisions::Means::COMMIT>>)
      );
      exports.Set("gitLog", Napi::Function::New(env, bindGitHistory<git_log_call_>));
      exports.Set("gitLogSync", Napi::Function::New(env, bindGitHistorySync<git_log_call_>));
      exports.Set("gitRefsMerged", Napi::Function::New(env, bindGitHistory<git_refs_merged_call_>));
      exports.Set("gitRefsMergedSync", Napi::Function::New(env, bindGitHistorySync<git_refs_merged_call_>));
    }

    // A file, link or folder copied whole to a new path
    exports.Set("cloneTree", Napi::Function::New(env, fast_fs_hash::bindCloneTree));
    exports.Set("cloneTreeSync", Napi::Function::New(env, fast_fs_hash::bindCloneTreeSync));

    // Directory pruning: delete surplus files by count/age/size/free-space policy
    exports.Set("pruneFiles", Napi::Function::New(env, fast_fs_hash::bindPruneFiles));
    exports.Set("pruneFilesSync", Napi::Function::New(env, fast_fs_hash::bindPruneFilesSync));

    // File watcher
    exports.Set("watchStart", Napi::Function::New(env, fast_fs_hash::bindWatchStart));
    exports.Set("watchBackends", Napi::Function::New(env, fast_fs_hash::bindWatchBackends));
    exports.Set("watchClose", Napi::Function::New(env, fast_fs_hash::bindWatchClose));
    exports.Set("watchSetTargets", Napi::Function::New(env, fast_fs_hash::bindWatchSetTargets));
    exports.Set("watchSetRef", Napi::Function::New(env, fast_fs_hash::bindWatchSetRef));
    exports.Set("watchSetHold", Napi::Function::New(env, fast_fs_hash::bindWatchSetHold));
    exports.Set("watchIsListed", Napi::Function::New(env, fast_fs_hash::bindWatchIsListed));
    exports.Set("watchBackend", Napi::Function::New(env, fast_fs_hash::bindWatchBackend));
    exports.Set("watchSnapshot", Napi::Function::New(env, fast_fs_hash::bindWatchSnapshot));
    exports.Set("watchFlush", Napi::Function::New(env, fast_fs_hash::bindWatchFlush));
    exports.Set("watchPending", Napi::Function::New(env, fast_fs_hash::bindWatchPending));
    exports.Set("watchStartTaskDone", Napi::Function::New(env, fast_fs_hash::bindWatchStartTaskDone));
    exports.Set("watchWriteSnapshot", Napi::Function::New(env, fast_fs_hash::bindWatchWriteSnapshot));
    exports.Set("watchEventsSince", Napi::Function::New(env, fast_fs_hash::bindWatchEventsSince));
    exports.Set("ignoreCreate", Napi::Function::New(env, fast_fs_hash::bindIgnoreCreate));
    exports.Set("ignoreTest", Napi::Function::New(env, fast_fs_hash::bindIgnoreTest));
    exports.Set("ignoreClear", Napi::Function::New(env, fast_fs_hash::bindIgnoreClear));

    // Process-global lease registry (shared across worker_threads)
    exports.Set("leaseClaim", Napi::Function::New(env, fast_fs_hash::bindLeaseClaim));
    exports.Set("leaseRelease", Napi::Function::New(env, fast_fs_hash::bindLeaseRelease));
    exports.Set("leaseSize", Napi::Function::New(env, fast_fs_hash::bindLeaseSize));
    exports.Set("leaseClear", Napi::Function::New(env, fast_fs_hash::bindLeaseClear));

    // Pool management
    exports.Set("poolTrim", Napi::Function::New(env, poolTrim));

    // LZ4 block compression
    exports.Set("lz4CompressBlock", Napi::Function::New(env, lz4_functions::lz4CompressBlock));
    exports.Set("lz4CompressBlockTo", Napi::Function::New(env, lz4_functions::lz4CompressBlockTo));
    exports.Set("lz4CompressBlockAsync", Napi::Function::New(env, lz4_functions::lz4CompressBlockAsync));
    exports.Set("lz4DecompressBlock", Napi::Function::New(env, lz4_functions::lz4DecompressBlock));
    exports.Set("lz4DecompressBlockTo", Napi::Function::New(env, lz4_functions::lz4DecompressBlockTo));
    exports.Set("lz4DecompressBlockAsync", Napi::Function::New(env, lz4_functions::lz4DecompressBlockAsync));
    exports.Set("lz4CompressBound", Napi::Function::New(env, lz4_functions::lz4CompressBound));
    exports.Set("lz4ReadAndCompress", Napi::Function::New(env, lz4_functions::lz4CompressFile));
    exports.Set("lz4DecompressAndWrite", Napi::Function::New(env, lz4_functions::lz4DecompressAndWrite));

    return exports;
  }

}  // namespace

#if defined(__GNUC__) || defined(__clang__)
#  pragma GCC visibility push(default)
#endif

// the macro defines the module's static entry point
// NOLINTNEXTLINE(misc-use-anonymous-namespace,misc-include-cleaner)
NODE_API_MODULE(fast_fs_hash, Init)

#if defined(__GNUC__) || defined(__clang__)
#  pragma GCC visibility pop
#endif
