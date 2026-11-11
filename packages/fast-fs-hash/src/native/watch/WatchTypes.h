#ifndef _FAST_FS_HASH_WATCH_TYPES_H
#define _FAST_FS_HASH_WATCH_TYPES_H

#include "../includes.h"
#include <algorithm>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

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
  };

  /** Per-file stat snapshot used for poll/brute-force change detection.
   *  A file is considered changed when size or mtime differ. */
  struct FileMeta {
    uint64_t mtime_ns = 0;
    uint64_t size = 0;
    uint64_t ino = 0;
    bool isDir = false;  // runtime only (not serialized); directory entries never emit "update"
    bool listedOnly = false;  // runtime only: read by a listed file's stat, not a tree walk (which may not reach it)
    uint32_t gen = 0;  // runtime only; poll backend's mark-and-sweep generation marker

    FSH_FORCE_INLINE bool differs(const FileMeta & o) const noexcept {
      return this->size != o.size || this->mtime_ns != o.mtime_ns || this->ino != o.ino;
    }
  };

  /** A raw (pre-coalescing) event emitted by a backend scan. */
  struct RawEvent {
    std::string path;  // absolute, forward-slash normalized
    WatchEventType type;
    bool isDir = false;
  };

  /** `path` known as `old` and found as `now`: a change of kind is the old kind's delete and the new kind's create,
   *  a file that differs an update; a folder never updates. */
  FSH_FORCE_INLINE void watch_emit_present(
    const std::string & path, const FileMeta & old, const FileMeta & now, std::vector<RawEvent> & out
  ) {
    if (old.isDir != now.isDir) [[unlikely]] {
      out.push_back(RawEvent{path, WatchEventType::Delete, old.isDir});
      out.push_back(RawEvent{path, WatchEventType::Create, now.isDir});
    } else if (!now.isDir && old.differs(now)) {
      out.push_back(RawEvent{path, WatchEventType::Update});
    }
  }

  /** Diff `oldSnap` → `cur` (both abs-path → FileMeta) into create/update/delete events. */
  inline void watch_diff(
    const std::unordered_map<std::string, FileMeta> & oldSnap,
    const std::unordered_map<std::string, FileMeta> & cur,
    std::vector<RawEvent> & out
  ) {
    for (const auto & kv : cur) {
      auto it = oldSnap.find(kv.first);
      if (it == oldSnap.end()) {
        out.push_back(RawEvent{kv.first, WatchEventType::Create, kv.second.isDir});
      } else {
        watch_emit_present(kv.first, it->second, kv.second, out);
      }
    }
    for (const auto & kv : oldSnap) {
      if (!cur.count(kv.first)) {
        out.push_back(RawEvent{kv.first, WatchEventType::Delete, kv.second.isDir});
      }
    }
  }

  /** Build the columnar JS batch shared by the live watcher and the snapshot path:
   *  `{ paths: string[], types: Uint8Array (WatchEventType codes), dirs: Uint8Array
   *  (0/1) }`. The per-event `WatchEvent[]` objects are materialized lazily
   *  on the JS side — the paths-only hot path never pays for them, and this keeps the
   *  N-API crossing to one string array + two bulk byte buffers instead of N objects
   *  with 3 named-property sets each. */
  inline Napi::Object watch_build_batch(Napi::Env env, const std::vector<RawEvent> & evs) {
    const size_t n = evs.size();
    auto paths = Napi::Array::New(env, n);
    auto types = Napi::Uint8Array::New(env, n, napi_uint8_array);
    auto dirs = Napi::Uint8Array::New(env, n, napi_uint8_array);
    if (types.IsEmpty() || dirs.IsEmpty()) [[unlikely]] {
      return Napi::Object();  // the env refuses JS (a worker terminating): no buffers to fill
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
    return batch;
  }

  /** Poll-backend defaults (fallback backend). */
  static constexpr uint32_t WATCH_DEFAULT_POLL_INTERVAL_MS = 50;
  /** How often the core stats each root for a root removed or created (flush() checks at once too). */
  static constexpr uint32_t WATCH_PRESENCE_INTERVAL_MS = 500;
  static constexpr uint32_t WATCH_DEFAULT_DEBOUNCE_MS = 30;
  static constexpr uint32_t WATCH_DEFAULT_MAX_DEBOUNCE_MS = 300;

  /** Invalid watcher handle sentinel (mirrors FFSH_FILE_HANDLE_INVALID). */
  static constexpr int32_t WATCH_HANDLE_INVALID = -1;

  /** Whether `path` is the root `root` or under it (a root ending in `/`, POSIX `/`, covers every path). */
  inline bool watch_root_covers(const std::string & root, const std::string & path) noexcept {
    return path.size() >= root.size() && path.compare(0, root.size(), root) == 0 &&
      (path.size() == root.size() || path[root.size()] == '/' || root.back() == '/');
  }

  /** A path's ancestors sort before it, so the roots covering a path come outermost first, whatever order the caller
   *  listed (ignore bases, watch_root_rel_base). */
  inline void watch_sort_roots(std::vector<std::string> & roots) { std::sort(roots.begin(), roots.end()); }

  /** `path` relative to the first root strictly above it (empty when none): the folders a followSymlinks walk from
   *  there passed to reach it. `roots` sorted by watch_sort_roots. */
  inline std::string watch_root_rel_base(const std::vector<std::string> & roots, const std::string & path) {
    for (const auto & t : roots) {
      if (path.compare(0, t.size(), t) == 0 && path[t.size()] == '/') {  // equal: path[size()] is '\0'
        return path.substr(t.size() + 1);
      }
    }
    return std::string();
  }

  /** Whether targets may report `path`: a listed member, or at or under a tree root, the tree's rules not judged
   *  (exact for what a walk or an event put in the data; a listed file's entry: watch_tree_reaches). */
  inline bool watch_targets_cover(
    const std::shared_ptr<const std::vector<std::string>> & treeRoots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::string & path
  ) {
    if (members && members->count(path) != 0) {
      return true;
    }
    if (treeRoots) {
      for (const auto & r : *treeRoots) {
        if (watch_root_covers(r, path)) {
          return true;
        }
      }
    }
    return false;
  }

}  // namespace fast_fs_hash

#endif
