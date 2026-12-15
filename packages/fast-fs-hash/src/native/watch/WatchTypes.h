#ifndef _FAST_FS_HASH_WATCH_TYPES_H
#define _FAST_FS_HASH_WATCH_TYPES_H

#include "../includes.h"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

#ifdef _WIN32
  /** Whether `path` (wide), whose attributes are `attrs`, is a link: only a reparse point pays a read of its tag. One
   *  whose tag cannot be read stays a link. */
  inline bool watch_win_is_link(const std::wstring & path, DWORD attrs) noexcept {
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0) [[likely]] {
      return false;
    }
    const DWORD tag = fsh_win_reparse_tag(path.c_str());
    return tag == 0 || fsh_win_link_tag(tag);
  }
#endif

  /** Whether `path[0, len)` is a Windows volume root spelled without its trailing `/`: a drive (`X:`) or a share
   *  (`//srv/share`, not a `//?/` or `//./` device path). Never on POSIX. */
  FSH_FORCE_INLINE bool watch_is_bare_volume_root(const char * path, size_t len) noexcept {
#ifdef _WIN32
    if (len == 2) [[unlikely]] {
      return path[1] == ':';
    }
    if (len > 4 && path[0] == '/' && path[1] == '/') [[unlikely]] {
      const char * share = static_cast<const char *>(std::memchr(path + 2, '/', len - 2));
      return share && share - path > 2 && share + 1 < path + len &&
        !std::memchr(share + 1, '/', static_cast<size_t>(path + len - share - 1)) &&
        !(share - path == 3 && (path[2] == '?' || path[2] == '.'));
    }
#else
    (void)path;
    (void)len;
#endif
    return false;
  }

  /** A path from JS as native code spells it: a Windows volume root without its trailing `/`, so a Windows folder's
   *  children are always `folder + '/' + name` (POSIX `/` keeps its `/`: it has no shorter spelling). */
  inline void watch_native_path(std::string & path) noexcept {
    if (path.size() > 1 && path.back() == '/' && watch_is_bare_volume_root(path.data(), path.size() - 1)) [[unlikely]] {
      path.pop_back();
    }
  }

  /** A native path as JS spells it: a volume root with its trailing `/` back (the inverse of watch_native_path). */
  FSH_FORCE_INLINE Napi::String watch_js_path(Napi::Env env, const std::string & path) {
    if (watch_is_bare_volume_root(path.data(), path.size())) [[unlikely]] {
      return Napi::String::New(env, path + '/');
    }
    return Napi::String::New(env, path);
  }

  /** What every path below `folder` starts with: `folder + '/'`, or POSIX `/` itself (its children are `/name`). */
  inline std::string watch_below_prefix(const std::string & folder) {
    return !folder.empty() && folder.back() == '/' ? folder : folder + '/';
  }

  /** `folder`'s entry `name`: `folder + '/' + name`, POSIX `/` keeping its one slash. */
  inline std::string watch_child_path(const std::string & folder, std::string_view name) {
    std::string out;
    out.reserve(folder.size() + 1 + name.size());
    out.append(folder);
    if (out.empty() || out.back() != '/') [[likely]] {
      out.push_back('/');
    }
    out.append(name);
    return out;
  }

  /** The length of the folder holding `path` (absolute, `/`-separated; `/` keeps its slash); 0 for `/` or `X:`.
   *  Asked only of paths below a root: a share root `//srv/share` would give `//srv`. */
  inline size_t watch_parent_folder_len(const std::string & path) noexcept {
    const size_t slash = path.rfind('/');
    if (slash == std::string::npos || slash + 1 == path.size()) [[unlikely]] {
      return 0;
    }
    return slash == 0 ? 1 : slash;
  }

  /** What happened to a single path. Mirrors the TS WatchEventType. */
  enum class WatchEventType : uint8_t {
    None = 0,
    Create = 1,
    Update = 2,
    Delete = 3,
    Git = 4,  // a work tree's git state moved (gitState): the path is its top
  };

  /** Per-file stat snapshot used for poll/brute-force change detection.
   *  A file is considered changed when size or mtime differ. */
  struct FileMeta {
    uint64_t mtime_ns = 0;
    uint64_t size = 0;
    uint64_t ino = 0;
    bool isDir = false;  // runtime only (not serialized); directory entries never emit "update"
    bool listedOnly = false;  // runtime only: read by a listed file's stat, not a tree walk (which may not reach it)
    bool link = false;  // runtime only: a symlink's own lstat, not followed (a listed member's stat replaces a walk's)
    bool racy = false;  // runtime only: read within a tick of its mtime (watch_racy), so a later write may keep it
    uint32_t gen = 0;  // runtime only; poll backend's mark-and-sweep generation marker

    FSH_FORCE_INLINE bool differs(const FileMeta & other) const noexcept {
      return this->size != other.size || this->mtime_ns != other.mtime_ns || this->ino != other.ino;
    }
  };

  /** The wall clock in mtime_ns's epoch: nanoseconds since 1970, on Windows since 1601 (poll_filetime_ns_). */
  inline uint64_t watch_clock_ns() noexcept {
#ifdef _WIN32
    FILETIME ft;
    ::GetSystemTimePreciseAsFileTime(&ft);
    return ((static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime) * 100ULL;
#else
    struct timespec spec;
    ::clock_gettime(CLOCK_REALTIME, &spec);
    return (static_cast<uint64_t>(spec.tv_sec) * 1000000000ULL) + static_cast<uint64_t>(spec.tv_nsec);
#endif
  }

  /** How close to the clock an mtime makes a read racy: a whole-second mtime's volume (FAT 2 s, HFS+ 1 s) ... */
  static constexpr uint64_t WATCH_RACY_COARSE_NS = 3000000000ULL;
  /** ... and any other's (NTFS's 15.6 ms timer, ext4's jiffies, exFAT's 10 ms), each with room for the moment between
   *  the stat and the clock read. */
  static constexpr uint64_t WATCH_RACY_FINE_NS = 50000000ULL;

  /** The tick a write keeping `mtimeNs` lands within (watch_racy). */
  inline uint64_t watch_racy_tick(uint64_t mtimeNs) noexcept {
    return mtimeNs % 1000000000ULL == 0 ? WATCH_RACY_COARSE_NS : WATCH_RACY_FINE_NS;
  }

  /** Whether a file read now with `mtimeNs` is racy (git's racy-clean): a write in the same volume tick keeps that
   *  mtime. Not when further from the clock than a tick, where a write lands. The clock is read only near its
   *  last read. */
  inline bool watch_racy(uint64_t mtimeNs) noexcept {
    // The latest clock read, by any thread. A clock stepped back leaves it ahead: until the clock catches up, a write
    // in the step is not racy, as before racy records.
    static std::atomic<uint64_t> lastClock{0};
    if (mtimeNs + WATCH_RACY_COARSE_NS <= lastClock.load(std::memory_order_relaxed)) [[likely]] {
      return false;
    }
#ifdef __APPLE__
    if (mtimeNs % 1000000ULL != 0) {
      return false;  // APFS stamps from a nanosecond clock: no two writes share it (probes/mtime-grain.mjs)
    }
#endif
    const uint64_t now = watch_clock_ns();
    lastClock.store(now, std::memory_order_relaxed);
    const uint64_t tick = watch_racy_tick(mtimeNs);
    return mtimeNs + tick > now && mtimeNs < now + tick;
  }

  /** A raw (pre-coalescing) event emitted by a backend scan. */
  struct RawEvent {
    std::string path;  // absolute, forward-slash normalized
    WatchEventType type;
    bool isDir = false;
    // A tree's delete under a work tree that started or ended (watch_report_moved_tops): a file tracked_ took over is
    // reported updated, as the tree reports the files it keeps there (Watcher::handedOver_).
    bool topMoved = false;
    uint64_t size = 0;  // a file create's or update's: the stat it was judged by (alwaysStat)
    uint64_t mtime_ns = 0;
  };

  /** `path` known as `old` and found as `now`: a change of kind is the old kind's delete and the new kind's create,
   *  a file that differs an update, or one `written` (its backend saw a write) over a racy `old`; a folder never
   *  updates. */
  FSH_FORCE_INLINE void watch_emit_present(
    const std::string & path,
    const FileMeta & old,
    const FileMeta & now,
    std::vector<RawEvent> & out,
    bool written = false
  ) {
    if (old.isDir != now.isDir) [[unlikely]] {
      out.push_back(RawEvent{.path = path, .type = WatchEventType::Delete, .isDir = old.isDir});
      out.push_back(
        RawEvent{
          .path = path,
          .type = WatchEventType::Create,
          .isDir = now.isDir,
          .size = now.size,
          .mtime_ns = now.mtime_ns,
        }
      );
    } else if (!now.isDir && (old.differs(now) || (written && old.racy))) {
      out.push_back(
        RawEvent{
          .path = path,
          .type = WatchEventType::Update,
          .isDir = false,
          .size = now.size,
          .mtime_ns = now.mtime_ns,
        }
      );
    }
  }

  /** Diff `oldSnap` → `cur` (both abs-path → FileMeta) into create/update/delete events; a path gone from `cur` for
   *  which `keep(path, meta)` is true gets no delete (the caller keeps it). */
  template <typename Keep>
  inline void watch_diff_keeping(
    const std::unordered_map<std::string, FileMeta> & oldSnap,
    const std::unordered_map<std::string, FileMeta> & cur,
    std::vector<RawEvent> & out,
    // called once per path gone: forwarding would move it on the first call
    // NOLINTNEXTLINE(cppcoreguidelines-missing-std-forward)
    Keep && keep
  ) {
    for (const auto & kv : cur) {
      const auto it = oldSnap.find(kv.first);
      if (it == oldSnap.end()) {
        out.push_back(
          RawEvent{
            .path = kv.first,
            .type = WatchEventType::Create,
            .isDir = kv.second.isDir,
            .size = kv.second.size,
            .mtime_ns = kv.second.mtime_ns,
          }
        );
      } else {
        watch_emit_present(kv.first, it->second, kv.second, out);
      }
    }
    for (const auto & kv : oldSnap) {
      if (!cur.contains(kv.first) && !keep(kv.first, kv.second)) {
        out.push_back(RawEvent{.path = kv.first, .type = WatchEventType::Delete, .isDir = kv.second.isDir});
      }
    }
  }

  /** Diff `oldSnap` → `cur` (both abs-path → FileMeta) into create/update/delete events. */
  inline void watch_diff(
    const std::unordered_map<std::string, FileMeta> & oldSnap,
    const std::unordered_map<std::string, FileMeta> & cur,
    std::vector<RawEvent> & out
  ) {
    watch_diff_keeping(oldSnap, cur, out, [](const std::string &, const FileMeta &) {
      return false;
    });
  }

  /** `mtime_ns` as Node's `Stats.mtimeMs` gives it: whole seconds × 1e3 plus the nanoseconds / 1e6, the seconds
   *  floored and the nanoseconds in [0, 1e9) as `stat` reports a time before 1970, from the Unix epoch (Windows
   *  records FILETIME's, 1601's). */
  inline double watch_mtime_ms(uint64_t mtimeNs) noexcept {
#ifdef _WIN32
    mtimeNs -= 11644473600ULL * 1000000000ULL;
#endif
    const auto ns = static_cast<int64_t>(mtimeNs);
    int64_t sec = ns / 1000000000;
    int64_t nsec = ns % 1000000000;
    if (nsec < 0) [[unlikely]] {
      nsec += 1000000000;
      --sec;
    }
    return (static_cast<double>(sec) * 1e3) + (static_cast<double>(nsec) / 1e6);
  }

  /** The columnar JS batch of the live watcher and the snapshot path: `{ paths, types (WatchEventType codes), dirs
   *  (0/1) }`, with `stats` `sizes` and `mtimes` too; JS builds the `WatchEvent` objects only when they are read. */
  inline Napi::Object watch_build_batch(Napi::Env env, const std::vector<RawEvent> & evs, bool stats = false) {
    const size_t n = evs.size();
    const auto paths = Napi::Array::New(env, n);
    auto types = Napi::Uint8Array::New(env, n, napi_uint8_array);
    auto dirs = Napi::Uint8Array::New(env, n, napi_uint8_array);
    if (types.IsEmpty() || dirs.IsEmpty()) [[unlikely]] {
      return {};  // the env refuses JS (a worker terminating): no buffers to fill
    }
    uint8_t * typeData = types.Data();
    uint8_t * dirData = dirs.Data();
    for (size_t i = 0; i < n; ++i) {
      paths.Set(static_cast<uint32_t>(i), watch_js_path(env, evs[i].path));
      typeData[i] = static_cast<uint8_t>(evs[i].type);
      dirData[i] = evs[i].isDir ? 1 : 0;
    }
    auto batch = Napi::Object::New(env);
    batch.Set("paths", paths);
    batch.Set("types", types);
    batch.Set("dirs", dirs);
    if (stats) {  // alwaysStat: a file create's or update's size and mtimeMs, NaN for the rest
      auto sizes = Napi::Float64Array::New(env, n);
      auto mtimes = Napi::Float64Array::New(env, n);
      if (sizes.IsEmpty() || mtimes.IsEmpty()) [[unlikely]] {
        return {};
      }
      double * sizeData = sizes.Data();
      double * mtimeData = mtimes.Data();
      for (size_t i = 0; i < n; ++i) {
        const RawEvent & event = evs[i];
        const bool stated = !event.isDir && event.type != WatchEventType::Delete;
        sizeData[i] = stated ? static_cast<double>(event.size) : NAN;
        mtimeData[i] = stated ? watch_mtime_ms(event.mtime_ns) : NAN;
      }
      batch.Set("sizes", sizes);
      batch.Set("mtimes", mtimes);
    }
    return batch;
  }

  /** Poll-backend defaults (fallback backend). */
  static constexpr uint32_t WATCH_DEFAULT_POLL_INTERVAL_MS = 50;
  /** How often the core stats each root for a root removed or created (flush() checks at once too). */
  static constexpr uint32_t WATCH_PRESENCE_INTERVAL_MS = 500;
  /** How often a burst held by a work tree's `index.lock` (`waitForGit`) checks whether git released it. */
  static constexpr uint32_t WATCH_GIT_LOCK_CHECK_MS = 50;
  static constexpr uint32_t WATCH_DEFAULT_DEBOUNCE_MS = 30;
  static constexpr uint32_t WATCH_DEFAULT_MAX_DEBOUNCE_MS = 300;

  /** Invalid watcher handle sentinel (mirrors FFSH_FILE_HANDLE_INVALID). */
  static constexpr int32_t WATCH_HANDLE_INVALID = -1;

  /** Whether `path` is the root `root` or under it (a root ending in `/`, POSIX `/`, covers every path). */
  inline bool watch_root_covers(const std::string & root, const std::string & path) noexcept {
    return path.size() >= root.size() && path.starts_with(root) &&
      (path.size() == root.size() || path[root.size()] == '/' || root.back() == '/');
  }

  /** A path's ancestors sort before it, so the roots covering a path come outermost first, whatever order the caller
   *  listed (ignore bases, watch_root_rel_base). */
  inline void watch_sort_roots(std::vector<std::string> & roots) { std::ranges::sort(roots); }

  /** `path` relative to the first root strictly above it (empty when none): the folders a followSymlinks walk from
   *  there passed to reach it. `roots` sorted by watch_sort_roots. */
  inline std::string watch_root_rel_base(const std::vector<std::string> & roots, const std::string & path) {
    for (const auto & root : roots) {
      if (path.size() > root.size() && watch_root_covers(root, path)) {
        return path.substr(root.back() == '/' ? root.size() : root.size() + 1);
      }
    }
    return {};
  }

  /** Whether targets may report `path`: a listed member, or at or under a tree root, the tree's rules not judged
   *  (exact for what a walk or an event put in the data; a listed file's entry: watch_tree_reaches). */
  inline bool watch_targets_cover(
    const std::shared_ptr<const std::vector<std::string>> & treeRoots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::string & path
  ) {
    if (members && members->contains(path)) {
      return true;
    }
    if (treeRoots) {
      for (const auto & root : *treeRoots) {
        if (watch_root_covers(root, path)) {
          return true;
        }
      }
    }
    return false;
  }

}  // namespace fast_fs_hash

#endif
