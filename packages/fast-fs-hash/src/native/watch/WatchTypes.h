#ifndef _FAST_FS_HASH_WATCH_TYPES_H
#define _FAST_FS_HASH_WATCH_TYPES_H

#include "../includes.h"
#include <string>
#include <unordered_map>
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

  /** Diff `oldSnap` → `cur` (both abs-path → FileMeta) into create/update/delete events. */
  inline void watch_diff(
    const std::unordered_map<std::string, FileMeta> & oldSnap,
    const std::unordered_map<std::string, FileMeta> & cur,
    std::vector<RawEvent> & out
  ) {
    for (const auto & kv : cur) {
      const bool isDir = kv.second.isDir;
      auto it = oldSnap.find(kv.first);
      if (it == oldSnap.end()) {
        out.push_back(RawEvent{kv.first, WatchEventType::Create, isDir});
      } else if (!isDir && it->second.differs(kv.second)) {
        out.push_back(RawEvent{kv.first, WatchEventType::Update, isDir});  // dirs never emit update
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
   *  (0/1), overflow }`. The per-event `WatchEvent[]` objects are materialized lazily
   *  on the JS side — the paths-only hot path never pays for them, and this keeps the
   *  N-API crossing to one string array + two bulk byte buffers instead of N objects
   *  with 3 named-property sets each. */
  inline Napi::Object watch_build_batch(Napi::Env env, const std::vector<RawEvent> & evs, bool overflow = false) {
    const size_t n = evs.size();
    auto paths = Napi::Array::New(env, n);
    auto types = Napi::Uint8Array::New(env, n, napi_uint8_array);
    auto dirs = Napi::Uint8Array::New(env, n, napi_uint8_array);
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
    batch.Set("overflow", Napi::Boolean::New(env, overflow));
    return batch;
  }

  /** Poll-backend defaults (fallback backend). */
  static constexpr uint32_t WATCH_DEFAULT_POLL_INTERVAL_MS = 50;
  static constexpr uint32_t WATCH_DEFAULT_DEBOUNCE_MS = 30;
  static constexpr uint32_t WATCH_DEFAULT_MAX_DEBOUNCE_MS = 300;

  /** Invalid watcher handle sentinel (mirrors FFSH_FILE_HANDLE_INVALID). */
  static constexpr int32_t WATCH_HANDLE_INVALID = -1;

}  // namespace fast_fs_hash

#endif
