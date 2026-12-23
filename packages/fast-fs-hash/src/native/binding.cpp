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
#include "git/git-history-binding.h"
#include "git/git-lines-binding.h"
#include "git/git-repository-binding.h"
#include "io/normalize-paths-binding.h"
#include "tree/prune-files-binding.h"
#include "hash/InstanceHashWorker_impl.h"  // IWYU pragma: keep
#include "file-hash-cache/file-cache-binding.h"
#include "watch/watch-binding.h"
#include "lease/lease-binding.h"
#include "lock/file-lock-binding.h"
#include "AddonData_impl.h"  // IWYU pragma: keep

#include "fsh_build_id.h"  // IWYU pragma: keep (FSH_BUILD_ID, written by scripts/build-native.js)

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
    exports.Set("filesEqualSync", Napi::Function::New(env, fast_fs_hash::bindFilesEqualSync));
    exports.Set("writeFileAtomic", Napi::Function::New(env, fast_fs_hash::bindWriteFileAtomic));
    exports.Set("writeFileAtomicSync", Napi::Function::New(env, fast_fs_hash::bindWriteFileAtomicSync));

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

    // A git repository read without a git process
    fast_fs_hash::git_repository_exports(exports);
    fast_fs_hash::git_history_exports(exports);
    exports.Set("gitLines", Napi::Function::New(env, fast_fs_hash::bindGitLines));
    exports.Set("gitMergeText", Napi::Function::New(env, fast_fs_hash::bindGitMergeText));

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
    exports.Set("watchDropsForTests", Napi::Function::New(env, fast_fs_hash::bindWatchDropsForTests));
    exports.Set("watchWriteSnapshot", Napi::Function::New(env, fast_fs_hash::bindWatchWriteSnapshot));
    exports.Set("watchEventsSince", Napi::Function::New(env, fast_fs_hash::bindWatchEventsSince));
    exports.Set("ignoreCreate", Napi::Function::New(env, fast_fs_hash::bindIgnoreCreate));
    exports.Set("ignoreTest", Napi::Function::New(env, fast_fs_hash::bindIgnoreTest));

    // Process-global lease registry (shared across worker_threads)
    exports.Set("leaseClaim", Napi::Function::New(env, fast_fs_hash::bindLeaseClaim));
    exports.Set("leaseRelease", Napi::Function::New(env, fast_fs_hash::bindLeaseRelease));
    exports.Set("leaseSize", Napi::Function::New(env, fast_fs_hash::bindLeaseSize));
    exports.Set("leaseClear", Napi::Function::New(env, fast_fs_hash::bindLeaseClear));

    // Locks named by a key, in a kept lock file (one table for the process)
    exports.Set("fileLockPath", Napi::Function::New(env, fast_fs_hash::bindFileLockPath));
    exports.Set("fileLockTake", Napi::Function::New(env, fast_fs_hash::bindFileLockTake));
    exports.Set("fileLockWaitId", Napi::Function::New(env, fast_fs_hash::bindFileLockWaitId));
    exports.Set("fileLockWait", Napi::Function::New(env, fast_fs_hash::bindFileLockWait));
    exports.Set("fileLockCancel", Napi::Function::New(env, fast_fs_hash::bindFileLockCancel));
    exports.Set("fileLockBlock", Napi::Function::New(env, fast_fs_hash::bindFileLockBlock));
    exports.Set("fileLockSlot", Napi::Function::New(env, fast_fs_hash::bindFileLockSlot));
    exports.Set("fileLockHolder", Napi::Function::New(env, fast_fs_hash::bindFileLockHolder));
    exports.Set("fileLockRelease", Napi::Function::New(env, fast_fs_hash::bindFileLockRelease));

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
