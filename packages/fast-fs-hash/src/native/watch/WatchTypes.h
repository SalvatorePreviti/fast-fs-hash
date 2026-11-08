#ifndef _FAST_FS_HASH_WATCH_TYPES_H
#define _FAST_FS_HASH_WATCH_TYPES_H

#include "../includes.h"
#include <algorithm>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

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
      paths.Set(static_cast<uint32_t>(i), Napi::String::New(env, evs[i].path));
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

  /** Whether `path` is the root `root` or under it. */
  inline bool watch_root_covers(const std::string & root, const std::string & path) noexcept {
    return path.size() >= root.size() && path.compare(0, root.size(), root) == 0 &&
      (path.size() == root.size() || path[root.size()] == '/' || root.back() == '/');
  }

  /** A path's ancestors sort before it, so the first root covering a path is its outermost, which every
   *  ignore glob matches against (ignored_, watch_root_rel_base), whatever order the caller listed. */
  inline void watch_sort_roots(std::vector<std::string> & roots) { std::sort(roots.begin(), roots.end()); }

  /** `path` relative to the first root strictly above it (empty when none): a nested root's or folder's scan
   *  matches ignore globs against that root's paths. `roots` sorted by watch_sort_roots. */
  inline std::string watch_root_rel_base(const std::vector<std::string> & roots, const std::string & path) {
    for (const auto & t : roots) {
      if (path.compare(0, t.size(), t) == 0 && path[t.size()] == '/') {  // equal: path[size()] is '\0'
        return path.substr(t.size() + 1);
      }
    }
    return std::string();
  }

  /** Whether targets watch `path`: a member in files mode, at or under a root otherwise. */
  inline bool watch_targets_cover(
    const std::shared_ptr<const std::vector<std::string>> & roots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::string & path
  ) {
    if (members) {
      return members->count(path) != 0;
    }
    if (roots) {
      for (const auto & r : *roots) {
        if (watch_root_covers(r, path)) {
          return true;
        }
      }
    }
    return false;
  }

}  // namespace fast_fs_hash

#endif
