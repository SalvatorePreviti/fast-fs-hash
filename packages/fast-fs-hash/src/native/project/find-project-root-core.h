/**
 * find-project-root-core.h — pure C++ project-root walker (no napi).
 *
 * Walks the parent chain of a start path recording, in a single pass:
 *   - gitRoot:             innermost directory containing .git (dir OR file).
 *                          Matches `git rev-parse --show-toplevel` semantics —
 *                          a .git file (submodule / worktree pointer) is a
 *                          valid boundary.
 *   - gitSuperRoot:        outermost directory containing a .git *directory*
 *                          (never a file). null when equal to gitRoot (i.e.
 *                          when not inside a submodule / nested worktree).
 *   - nearestPackageJson:  first package.json encountered walking up.
 *   - rootPackageJson:     last package.json encountered walking up, bounded
 *                          by the enclosing gitRoot (does not cross into the
 *                          superproject).
 *   - nearestTsconfigJson: first tsconfig.json encountered walking up.
 *   - rootTsconfigJson:    last tsconfig.json encountered, bounded by gitRoot.
 *   - nearestNodeModules:  first `node_modules/` directory encountered.
 *   - rootNodeModules:     last `node_modules/` encountered, bounded by gitRoot.
 *
 * Stop conditions (walk ends at any of these, outer-inclusive):
 *   - filesystem root ("/" POSIX; drive root "X:\" Win32)
 *   - user home directory OR any ancestor of it
 *   - depth cap (MAX_DEPTH = 128) — symlink-loop defense
 *
 * Error handling: any stat/realpath failure returns with the result populated
 * only up to the last successful step. The start path itself must resolve or
 * we report ERROR_START_PATH.
 *
 * Performance: uses a single in-place path buffer for the walk; no heap alloc
 * inside the loop. Results are snapshotted to std::string only at detection
 * points (at most 6 allocations total for a real repo).
 */

#ifndef _FAST_FS_HASH_FIND_PROJECT_ROOT_CORE_H
#define _FAST_FS_HASH_FIND_PROJECT_ROOT_CORE_H

#include "core/includes.h"
#include "io/path-resolve.h"

#include <mutex>
#include <string>
#include <utility>

namespace fast_fs_hash {

  struct ProjectRootResult {
    std::string gitRoot;
    std::string gitSuperRoot;
    std::string nearestPackageJson;
    std::string rootPackageJson;
    std::string nearestTsconfigJson;
    std::string rootTsconfigJson;
    std::string nearestNodeModules;
    std::string rootNodeModules;
    /** Canonical lockfile next to rootPackageJson, picked by mtime among
     *  pnpm-lock.yaml / yarn.lock / package-lock.json. Empty when no
     *  lockfile exists or rootPackageJson itself is empty. */
    std::string rootLockfile;

    /** Non-null error message if the walk failed before producing anything useful.
     *  The most common case is "start path does not exist". */
    const char * error = nullptr;
  };

  namespace find_project_root_detail {

    using namespace path_resolve;

    /** Maximum parent-chain depth we walk. Guards against symlink loops. */
    static constexpr int MAX_DEPTH = 128;

    /** Length of the three interest probes. */
    static constexpr size_t GIT_LEN = 4;  // "/.git"  (5 with slash)
    static constexpr size_t PKG_LEN = 12;  // "/package.json"
    static constexpr size_t TSCFG_LEN = 13;  // "/tsconfig.json"

    /** Probe suffixes — the leading separator is platform-native so emitted
     *  paths match what Node's `path.join` produces (backslash on Win32). */
#ifdef _WIN32
    static constexpr const char * SUFFIX_GIT = "\\.git";
    static constexpr const char * SUFFIX_PACKAGE_JSON = "\\package.json";
    static constexpr const char * SUFFIX_TSCONFIG_JSON = "\\tsconfig.json";
    static constexpr const char * SUFFIX_NODE_MODULES = "\\node_modules";
#else
    static constexpr const char * SUFFIX_GIT = "/.git";
    static constexpr const char * SUFFIX_PACKAGE_JSON = "/package.json";
    static constexpr const char * SUFFIX_TSCONFIG_JSON = "/tsconfig.json";
    static constexpr const char * SUFFIX_NODE_MODULES = "/node_modules";
#endif

    /** Memoized boundaries. `homePath` is byte-identical on every call and
     *  `stopPath` nearly always is, yet canonicalizing one costs as much as
     *  several levels of the walk it bounds. Entries never expire: a home
     *  directory that moves mid-process is not worth a syscall per call.
     *  Only absolute paths that existed are cached, so a boundary created
     *  later is still picked up, and a relative one follows the cwd. */
    static constexpr size_t BOUNDARY_CACHE_SIZE = 4;

    struct BoundaryCache {
      std::mutex mutex;
      size_t in_len[BOUNDARY_CACHE_SIZE] = {};
      size_t out_len[BOUNDARY_CACHE_SIZE] = {};
      size_t next = 0;
      char in[BOUNDARY_CACHE_SIZE][FSH_MAX_PATH];
      char out[BOUNDARY_CACHE_SIZE][FSH_MAX_PATH];
    };

    inline BoundaryCache & boundary_cache() noexcept {
      static BoundaryCache cache;
      return cache;
    }

    /** resolve_tolerant for a walk boundary, served from the cache above.
     *  Returns 0 for an empty boundary ("no boundary"). */
    inline size_t resolve_boundary(const char * input, char * out) noexcept {
      if ((input == nullptr) || ((*input) == 0)) {
        return 0;
      }
      bool is_dir = true;
      const size_t in_len = strnlen(input, FSH_MAX_PATH);
      if (in_len >= FSH_MAX_PATH || !is_absolute_input(input)) {
        return resolve_tolerant(input, out, is_dir);  // a relative one names another folder after a chdir
      }

      BoundaryCache & cache = boundary_cache();
      {
        const std::scoped_lock lock(cache.mutex);
        for (size_t i = 0; i < BOUNDARY_CACHE_SIZE; ++i) {
          if (cache.in_len[i] == in_len && memcmp(cache.in[i], input, in_len) == 0) {
            memcpy(out, cache.out[i], cache.out_len[i] + 1);
            return cache.out_len[i];
          }
        }
      }

      const size_t n = canonicalize_existing(input, out, is_dir);
      if (n == 0) {
        return resolve_tolerant(input, out, is_dir);  // missing boundary: never cached
      }
      {
        const std::scoped_lock lock(cache.mutex);
        const size_t slot = cache.next++ % BOUNDARY_CACHE_SIZE;
        memcpy(cache.in[slot], input, in_len + 1);
        memcpy(cache.out[slot], out, n + 1);
        cache.in_len[slot] = in_len;
        cache.out_len[slot] = n;
      }
      return n;
    }

    /** True when the last path segment of `dir` equals `"node_modules"` (exact,
     *  case-sensitivity follows the platform FS rule). Used to detect that the
     *  walker is currently *inside* a node_modules tree, in which case the
     *  directory itself already qualifies as a node_modules hit — no probe
     *  syscall needed.
     *
     *  `dir` must be an absolute path with no trailing separator (canonicalized
     *  form). On success the length of the `node_modules` segment is 12. */
    inline bool dir_ends_in_node_modules(const char * dir, size_t dir_len) noexcept {
      constexpr size_t NM_LEN = 12;  // strlen("node_modules")
      if (dir_len < NM_LEN + 1) {
        return false;  // needs at least "/node_modules"
      }
      const char sep = dir[dir_len - NM_LEN - 1];
      if (sep != '/' && sep != '\\') {
        return false;
      }
      return path_equal(dir + dir_len - NM_LEN, NM_LEN, "node_modules", NM_LEN);
    }

    /** Append a fixed suffix to `buf` (length `len`). Returns new length.
     *  Assumes `buf` has enough room (FSH_MAX_PATH). */
    inline size_t append_suffix(char * buf, size_t len, const char * suffix, size_t slen) noexcept {
      if (len + slen + 1 > FSH_MAX_PATH) {
        return len;  // refuse to overflow; caller treats as "not found".
      }
      memcpy(buf + len, suffix, slen);
      buf[len + slen] = '\0';
      return len + slen;
    }

    /** Lockfile candidates probed next to the project's rootPackageJson.
     *  Priority order pnpm > yarn > npm — used as the tie-breaker when two
     *  lockfiles share an mtime (rare, e.g. a fresh checkout). Bun's
     *  `bun.lockb` is intentionally not included. */
    struct LockfileSuffix {
      const char * suffix;
      size_t len;
    };
#ifdef _WIN32
#  define FSH_LOCK(s) {"\\" s, sizeof("\\" s) - 1}
#else
#  define FSH_LOCK(s) {"/" s, sizeof("/" s) - 1}
#endif
    static constexpr LockfileSuffix LOCKFILE_SUFFIXES[3] = {
      FSH_LOCK("pnpm-lock.yaml"),
      FSH_LOCK("yarn.lock"),
      FSH_LOCK("package-lock.json"),
    };
#undef FSH_LOCK

    /** Return `true` and write the file's mtime in nanoseconds-since-epoch
     *  to `*mtime_ns_out` if `path` is a regular file. Otherwise return
     *  `false` (missing / not-a-regular-file). Used by the lockfile picker
     *  to compare ages without reading content. */
    inline bool stat_regular_mtime_ns(const char * path, uint64_t * mtime_ns_out) noexcept {
#ifdef _WIN32
      wchar_t w[FSH_MAX_PATH];
      WIN32_FILE_ATTRIBUTE_DATA fad;
      if (!win_file_wide(path, w) || !win_stat_followed(w, fad)) {
        return false;
      }
      if (fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
        return false;
      }
      // FILETIME = 100ns ticks since 1601-01-01. Convert to ns since 1970.
      // 11644473600 seconds between the two epochs.
      const uint64_t ticks = (static_cast<uint64_t>(fad.ftLastWriteTime.dwHighDateTime) << 32) |
        static_cast<uint64_t>(fad.ftLastWriteTime.dwLowDateTime);
      *mtime_ns_out = (ticks - 116444736000000000ULL) * 100ULL;
      return true;
#else
      struct stat st;
      if (::stat(path, &st) != 0) {
        return false;
      }
      if (!S_ISREG(st.st_mode)) {
        return false;
      }
#  ifdef __APPLE__
      *mtime_ns_out = (static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ULL) +
        static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
      *mtime_ns_out =
        (static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
      return true;
#endif
    }

    /** Pick the canonical lockfile next to the directory containing
     *  `rootPackageJsonPath` (or do nothing if no package.json was found).
     *  Stat each of the three known lockfile names; pick the one with the
     *  highest mtime. Ties resolve by priority order pnpm > yarn > npm.
     *  Writes the absolute path into `out.rootLockfile`. */
    inline void detect_root_lockfile(ProjectRootResult & out) noexcept {
      if (out.rootPackageJson.empty()) {
        return;
      }
      // Strip "<sep>package.json" (PKG_LEN + 1) to recover the parent directory.
      constexpr size_t PKG_WITH_SEP = PKG_LEN + 1;
      const size_t pkg_len = out.rootPackageJson.size();
      if (pkg_len <= PKG_WITH_SEP) {
        return;
      }
      const size_t dir_len = pkg_len - PKG_WITH_SEP;
      char buf[FSH_MAX_PATH];
      if (dir_len + 1 >= FSH_MAX_PATH) {
        return;
      }
      memcpy(buf, out.rootPackageJson.data(), dir_len);
      buf[dir_len] = '\0';

      uint64_t best_mtime = 0;
      bool have_best = false;
      for (const LockfileSuffix & cand : LOCKFILE_SUFFIXES) {
        const size_t tip = append_suffix(buf, dir_len, cand.suffix, cand.len);
        if (tip == dir_len) {
          continue;  // path overflow
        }
        uint64_t mtime_ns = 0;
        if (!stat_regular_mtime_ns(buf, &mtime_ns)) {
          continue;
        }
        // Strict `>`: priority order (pnpm > yarn > npm) breaks ties.
        if (!have_best || mtime_ns > best_mtime) {
          best_mtime = mtime_ns;
          // Snapshot the winning path before the next iteration overwrites buf.
          out.rootLockfile.assign(buf, tip);
          have_best = true;
        }
      }
    }

  }  // namespace find_project_root_detail

  /** Core walk. Pure C++, no napi. Thread-safe (operates on local buffers only).
   *
   *  Tolerant: never errors on a missing path. If the start path doesn't exist,
   *  the walker uses its longest existing ancestor as the walk root. If even
   *  that fails, it walks the absolute form as-is — all probes will simply miss
   *  and every field stays empty. The only hard error is an empty input.
   *
   *  `homePath` is the user's home directory — an upper boundary of the walk.
   *  The JS binding layer resolves this from `os.homedir()` / `process.env.HOME`
   *  and passes it here (this keeps Node worker threads honest — each worker's
   *  own `process.env` is visible to JS but not to libc `getenv`). Pass an
   *  empty string to disable the home boundary entirely.
   *
   *  `stopPath` is an optional caller-provided boundary: if the walker reaches
   *  this path (or any strict ancestor of it), the walk stops without probing.
   *  Useful for scoping searches to a known workspace root or halting at a
   *  pre-discovered marker. Empty string disables the boundary. */
  inline void walkProjectRoot(
    const char * input, const char * homePath, const char * stopPath, ProjectRootResult & out
  ) noexcept {
    using namespace find_project_root_detail;

    if ((input == nullptr) || ((*input) == 0)) {
      out.error = "findProjectRoot: start path is empty";
      return;
    }

    char buf[FSH_MAX_PATH];
    bool input_is_dir = true;
    size_t buf_len = resolve_tolerant(input, buf, input_is_dir);
    if (buf_len == 0) {
      // Couldn't even derive an absolute form — leave everything null.
      return;
    }
    // If the start path was a regular file, begin walking from its parent directory.
    if (!input_is_dir) {
      const size_t parent = trim_to_parent(buf, buf_len);
      if (parent == 0 || parent == buf_len) {
        return;  // no parent → leave everything null
      }
      buf_len = parent;
    }

    // Canonicalize both caller-provided boundaries via the same tolerant
    // resolver so that /var → /private/var (macOS) and symlinked paths compare
    // correctly against `buf`.
    char home[FSH_MAX_PATH];
    const size_t home_len = resolve_boundary(homePath, home);
    char stop[FSH_MAX_PATH];
    const size_t stop_len = resolve_boundary(stopPath, stop);

    // Track whether we've already recorded a gitRoot. Once set, rootPackageJson
    // and rootTsconfigJson stop updating (they're bounded by the enclosing repo).
    bool git_bounded = false;

    for (int depth = 0; depth < MAX_DEPTH; ++depth) {
      // Boundary checks: stop BEFORE inspecting home, any ancestor of home,
      // or the caller-provided stopPath.
      if (is_at_or_above_boundary(buf, buf_len, home, home_len)) {
        break;
      }
      if (is_at_or_above_boundary(buf, buf_len, stop, stop_len)) {
        break;
      }

      // Probe .git
      {
        const size_t tip = append_suffix(buf, buf_len, SUFFIX_GIT, 5);
        if (tip != buf_len) {
          const int kind = stat_kind(buf);
          if (kind > 0) {
            // First-hit wins for gitRoot (innermost).
            if (out.gitRoot.empty()) {
              out.gitRoot.assign(buf, buf_len);
              git_bounded = true;
            }
            // Last-hit wins for gitSuperRoot, but ONLY for .git directories
            // (never files — a .git file is a pointer, not a superproject root).
            if (kind == 2) {
              out.gitSuperRoot.assign(buf, buf_len);
            }
          }
          buf[buf_len] = '\0';  // strip "/.git"
        }
      }

      // package.json / tsconfig.json are only inspected inside the enclosing
      // repository. Once we've crossed the .git boundary (i.e. we're strictly
      // above gitRoot), they're part of a superproject we don't belong to.
      // The gitRoot directory itself is still in-bounds and may contribute
      // both nearest* and root* values.
      const bool in_repo =
        !git_bounded || (out.gitRoot.size() == buf_len && memcmp(out.gitRoot.data(), buf, buf_len) == 0);

      if (in_repo) {
        // Probe package.json
        {
          const size_t tip = append_suffix(buf, buf_len, SUFFIX_PACKAGE_JSON, 13);
          if (tip != buf_len) {
            if (stat_kind(buf) == 1) {
              if (out.nearestPackageJson.empty()) {
                out.nearestPackageJson.assign(buf, tip);
              }
              out.rootPackageJson.assign(buf, tip);
            }
            buf[buf_len] = '\0';
          }
        }

        // Probe tsconfig.json
        {
          const size_t tip = append_suffix(buf, buf_len, SUFFIX_TSCONFIG_JSON, 14);
          if (tip != buf_len) {
            if (stat_kind(buf) == 1) {
              if (out.nearestTsconfigJson.empty()) {
                out.nearestTsconfigJson.assign(buf, tip);
              }
              out.rootTsconfigJson.assign(buf, tip);
            }
            buf[buf_len] = '\0';
          }
        }

        // node_modules detection. Two paths:
        //   1. The walker is currently *at* a directory whose last segment is
        //      `node_modules`. That directory IS a node_modules — no probe
        //      needed, no syscall. Handles "started inside node_modules".
        //   2. Otherwise, probe `buf/node_modules` and stat. Must be a real
        //      directory (a stray `node_modules` regular file wouldn't hold
        //      installed packages).
        if (dir_ends_in_node_modules(buf, buf_len)) {
          if (out.nearestNodeModules.empty()) {
            out.nearestNodeModules.assign(buf, buf_len);
          }
          out.rootNodeModules.assign(buf, buf_len);
        } else {
          const size_t tip = append_suffix(buf, buf_len, SUFFIX_NODE_MODULES, 13);
          if (tip != buf_len) {
            if (stat_kind(buf) == 2) {
              if (out.nearestNodeModules.empty()) {
                out.nearestNodeModules.assign(buf, tip);
              }
              out.rootNodeModules.assign(buf, tip);
            }
            buf[buf_len] = '\0';
          }
        }
      }

      // Stop if we're at the filesystem root (after inspecting it).
      if (is_fs_root(buf, buf_len)) {
        break;
      }

      // Walk up to parent.
      const size_t new_len = trim_to_parent(buf, buf_len);
      if (new_len == 0 || new_len == buf_len) {
        break;  // no progress → avoid infinite loop
      }
      buf_len = new_len;
    }

    // Final cleanup: if gitSuperRoot ended up equal to gitRoot, clear it
    // (they're "equal" meaning we never saw a nested .git directory).
    if (!out.gitSuperRoot.empty() && out.gitSuperRoot == out.gitRoot) {
      out.gitSuperRoot.clear();
    }

    // Lockfile detection: 3 stats next to rootPackageJson, mtime-tiebroken.
    find_project_root_detail::detect_root_lockfile(out);
  }

}  // namespace fast_fs_hash

#endif
