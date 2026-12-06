#ifndef _FAST_FS_HASH_WATCH_SNAPSHOT_FORMAT_H
#define _FAST_FS_HASH_WATCH_SNAPSHOT_FORMAT_H

/**
 * A watcher's snapshot (Watcher.writeSnapshot, WatchOptions.snapshot): its tree roots, listed files, the two options
 * shaping its baseline and every baseline entry, in host byte order (inodes tie it to its machine anyway).
 */

#include "WatchTypes.h"
#include "Watcher.h"

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fast_fs_hash {

  static constexpr char WATCH_RESTORE_MAGIC[5] = {'F', 'S', 'H', 'W', '2'};
  static constexpr uint8_t WATCH_SNAP_FOLLOW = 1;
  static constexpr uint8_t WATCH_SNAP_DIRECTORIES = 2;
  static constexpr uint8_t WATCH_SNAP_DIR = 1;
  static constexpr uint8_t WATCH_SNAP_LISTED = 2;
  static constexpr uint8_t WATCH_SNAP_LINK = 4;
  static constexpr uint32_t WATCH_SNAP_NO_MEMBERS = UINT32_MAX;

  inline void watch_snap_put_(std::string & buf, const void * data, size_t size) {
    buf.append(static_cast<const char *>(data), size);
  }

  inline void watch_snap_put_str_(std::string & buf, std::string_view str) {
    const auto len = static_cast<uint32_t>(str.size());
    watch_snap_put_(buf, &len, sizeof(len));
    buf.append(str);
  }

  /** `known` and its targets serialized into `buf` (cleared): one pass, the buffer sized first. */
  inline void watch_snapshot_serialize(
    const WatchSnapshotHead & head,
    const std::shared_ptr<const std::vector<std::string>> & treeRoots,
    const std::shared_ptr<const std::unordered_set<std::string>> & members,
    const std::unordered_map<std::string, FileMeta> & known,
    std::string & buf
  ) {
    size_t size = sizeof(WATCH_RESTORE_MAGIC) + 1 + 4 + 4 + 8;
    if (treeRoots) {
      for (const std::string & root : *treeRoots) {
        size += 4 + root.size();
      }
    }
    if (members) {
      for (const std::string & member : *members) {
        size += 4 + member.size();
      }
    }
    for (const auto & kv : known) {
      size += 4 + kv.first.size() + 25;
    }
    buf.clear();
    buf.reserve(size);
    buf.append(WATCH_RESTORE_MAGIC, sizeof(WATCH_RESTORE_MAGIC));
    const uint8_t flags =
      (head.followSymlinks ? WATCH_SNAP_FOLLOW : 0) | (head.directories ? WATCH_SNAP_DIRECTORIES : 0);
    watch_snap_put_(buf, &flags, 1);
    const auto nTree = static_cast<uint32_t>(treeRoots ? treeRoots->size() : 0);
    watch_snap_put_(buf, &nTree, sizeof(nTree));
    if (treeRoots) {
      for (const std::string & root : *treeRoots) {
        watch_snap_put_str_(buf, root);
      }
    }
    const uint32_t nMembers = members ? static_cast<uint32_t>(members->size()) : WATCH_SNAP_NO_MEMBERS;
    watch_snap_put_(buf, &nMembers, sizeof(nMembers));
    if (members) {
      for (const std::string & member : *members) {
        watch_snap_put_str_(buf, member);
      }
    }
    const auto count = static_cast<uint64_t>(known.size());
    watch_snap_put_(buf, &count, sizeof(count));
    for (const auto & [path, meta] : known) {
      watch_snap_put_str_(buf, path);
      watch_snap_put_(buf, &meta.mtime_ns, 8);
      watch_snap_put_(buf, &meta.size, 8);
      watch_snap_put_(buf, &meta.ino, 8);
      const uint8_t entry = (meta.isDir ? WATCH_SNAP_DIR : 0) | (meta.listedOnly ? WATCH_SNAP_LISTED : 0) |
        (meta.link ? WATCH_SNAP_LINK : 0);
      watch_snap_put_(buf, &entry, 1);
    }
  }

  /** Reads a snapshot's parts in order, each bounded by the data's end. */
  struct WatchSnapReader {
    const char * at;
    const char * end;

    bool take(void * out, size_t size) {
      if (static_cast<size_t>(this->end - this->at) < size) {
        return false;
      }
      std::memcpy(out, this->at, size);
      this->at += size;
      return true;
    }

    bool str(std::string & out) {
      uint32_t len;
      if (!this->take(&len, sizeof(len)) || static_cast<size_t>(this->end - this->at) < len) {
        return false;
      }
      out.assign(this->at, len);
      this->at += len;
      return true;
    }
  };

  /** The entries' paths in `data`, a snapshot watch_snapshot_serialize wrote whole: folders only with `withDirs`. */
  inline Napi::Array watch_snapshot_paths(Napi::Env env, const std::string & data, bool withDirs) {
    WatchSnapReader reader{.at = data.data() + sizeof(WATCH_RESTORE_MAGIC) + 1, .end = data.data() + data.size()};
    std::string skip;
    uint32_t count32;
    reader.take(&count32, sizeof(count32));
    for (uint32_t i = 0; i < count32; ++i) {
      reader.str(skip);
    }
    reader.take(&count32, sizeof(count32));
    for (uint32_t i = 0; count32 != WATCH_SNAP_NO_MEMBERS && i < count32; ++i) {
      reader.str(skip);
    }
    uint64_t count;
    reader.take(&count, sizeof(count));
    auto paths = Napi::Array::New(env);
    uint32_t n = 0;
    for (uint64_t i = 0; i < count; ++i) {
      uint32_t len;
      reader.take(&len, sizeof(len));
      const char * path = reader.at;
      reader.at += len + 24;
      uint8_t entry;
      reader.take(&entry, 1);
      if (withDirs || (entry & WATCH_SNAP_DIR) == 0) {
        paths.Set(n++, watch_js_path(env, std::string(path, len)));
      }
    }
    return paths;
  }

  /** `data` parsed into `head` and `out` (known, treeRoots, members); false for bytes no snapshot of this format
   *  holds whole. */
  inline bool watch_snapshot_parse(const char * data, size_t len, WatchSnapshotHead & head, WatchBaseline & out) {
    if (len < sizeof(WATCH_RESTORE_MAGIC) || std::memcmp(data, WATCH_RESTORE_MAGIC, sizeof(WATCH_RESTORE_MAGIC)) != 0) {
      return false;
    }
    WatchSnapReader reader{.at = data + sizeof(WATCH_RESTORE_MAGIC), .end = data + len};
    uint8_t flags;
    uint32_t nTree;
    if (!reader.take(&flags, 1) || !reader.take(&nTree, sizeof(nTree))) {
      return false;
    }
    head.followSymlinks = (flags & WATCH_SNAP_FOLLOW) != 0;
    head.directories = (flags & WATCH_SNAP_DIRECTORIES) != 0;
    auto tree = std::make_shared<std::vector<std::string>>(std::min<size_t>(nTree, len));
    for (std::string & root : *tree) {
      if (!reader.str(root)) {
        return false;
      }
    }
    uint32_t nMembers;
    if (!reader.take(&nMembers, sizeof(nMembers))) {
      return false;
    }
    if (nMembers != WATCH_SNAP_NO_MEMBERS) {
      auto members = std::make_shared<std::unordered_set<std::string>>();
      std::string member;
      for (uint32_t i = 0; i < nMembers; ++i) {
        if (!reader.str(member)) {
          return false;
        }
        members->insert(member);
      }
      out.members = std::move(members);
    }
    uint64_t count;
    if (!reader.take(&count, sizeof(count))) {
      return false;
    }
    out.known.reserve(static_cast<size_t>(std::min<uint64_t>(count, len / 29)));
    std::string path;
    for (uint64_t i = 0; i < count; ++i) {
      FileMeta meta;
      uint8_t entry;
      if (
        !reader.str(path) || !reader.take(&meta.mtime_ns, 8) || !reader.take(&meta.size, 8) ||
        !reader.take(&meta.ino, 8) || !reader.take(&entry, 1)
      ) {
        return false;
      }
      meta.isDir = (entry & WATCH_SNAP_DIR) != 0;
      meta.listedOnly = (entry & WATCH_SNAP_LISTED) != 0;
      meta.link = (entry & WATCH_SNAP_LINK) != 0;
      out.known.emplace(path, meta);
    }
    out.treeRoots = std::move(tree);
    return reader.at == reader.end;
  }

}  // namespace fast_fs_hash

#endif
