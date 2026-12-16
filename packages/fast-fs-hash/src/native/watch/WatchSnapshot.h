#ifndef _FAST_FS_HASH_WATCH_SNAPSHOT_H
#define _FAST_FS_HASH_WATCH_SNAPSHOT_H

/**
 * Offline snapshot / since support: `writeWatchSnapshot` serializes a root's
 * file tree (path + stat meta) to a file; `getWatchEventsSince` re-scans and
 * diffs against a saved snapshot, returning a coalesced batch. Both run on the
 * ThreadPool via AddonWorker and reuse the poll scan (backends/PollBackend.h).
 *
 * Change detection is stat-meta based (size/mtime/ino) — the same signal the
 * poll/FSEvents backends use, more accurate than mtime-only.
 */

#include "../core/AddonWorker.h"
#include "../io/FfshFile.h"
#include "WatchGlob.h"
#include "WatchTypes.h"
#include "backends/PollBackend.h"

#include <string>
#include <unordered_map>
#include <vector>

namespace fast_fs_hash {

  static constexpr char WATCH_SNAPSHOT_MAGIC[5] = {'F', 'S', 'H', 'W', '1'};

  inline std::string watch_serialize(const std::unordered_map<std::string, FileMeta> & known) {
    std::string buf;
    buf.append(WATCH_SNAPSHOT_MAGIC, sizeof(WATCH_SNAPSHOT_MAGIC));
    for (const auto & kv : known) {
      const auto len = static_cast<uint32_t>(kv.first.size());
      buf.append(reinterpret_cast<const char *>(&len), sizeof(len));
      buf.append(kv.first.data(), kv.first.size());
      buf.append(reinterpret_cast<const char *>(&kv.second.mtime_ns), sizeof(uint64_t));
      buf.append(reinterpret_cast<const char *>(&kv.second.size), sizeof(uint64_t));
      buf.append(reinterpret_cast<const char *>(&kv.second.ino), sizeof(uint64_t));
    }
    return buf;
  }

  inline void watch_deserialize(const uint8_t * data, size_t len, std::unordered_map<std::string, FileMeta> & out) {
    if (len < sizeof(WATCH_SNAPSHOT_MAGIC) || memcmp(data, WATCH_SNAPSHOT_MAGIC, sizeof(WATCH_SNAPSHOT_MAGIC)) != 0) {
      return;
    }
    size_t i = sizeof(WATCH_SNAPSHOT_MAGIC);
    while (i + sizeof(uint32_t) <= len) {
      uint32_t plen;
      memcpy(&plen, data + i, sizeof(plen));
      i += sizeof(plen);
      if (i + plen + (3 * sizeof(uint64_t)) > len) {
        break;
      }
      std::string path(reinterpret_cast<const char *>(data + i), plen);
      i += plen;
      FileMeta meta;
      memcpy(&meta.mtime_ns, data + i, sizeof(uint64_t));
      i += sizeof(uint64_t);
      memcpy(&meta.size, data + i, sizeof(uint64_t));
      i += sizeof(uint64_t);
      memcpy(&meta.ino, data + i, sizeof(uint64_t));
      i += sizeof(uint64_t);
      out.emplace(std::move(path), meta);
    }
  }

  class WatchSnapshotWriteWorker final : public AddonWorker {
   public:
    WatchSnapshotWriteWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::string root,
      std::string snapshotPath,
      std::shared_ptr<const IgnoreSet> ignore,
      bool follow
    ) :
      AddonWorker(env, deferred),
      root_(std::move(root)),
      snapshotPath_(std::move(snapshotPath)),
      ignore_(std::move(ignore)),
      follow_(follow) {}

   protected:
    void Execute() override {
      ThreadPool::long_walk();
      std::unordered_map<std::string, FileMeta> known;
      watch_scan_root(this->root_, *this->ignore_, this->follow_, known);
      const std::string buf = watch_serialize(known);
      FfshFile file = FfshFile::open_rw(this->snapshotPath_.c_str());
      if (file) {
        this->ok_ =
          file.write_all(reinterpret_cast<const uint8_t *>(buf.data()), buf.size()) && file.truncate(buf.size());
      }
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      if (this->ok_) {
        this->deferred.Resolve(Napi::String::New(env, this->snapshotPath_));
      } else {
        this->deferred.Reject(Napi::Error::New(env, "fast-fs-hash: failed to write watch snapshot").Value());
      }
    }

   private:
    std::string root_;
    std::string snapshotPath_;
    std::shared_ptr<const IgnoreSet> ignore_;
    bool follow_;
    bool ok_ = false;
  };

  class WatchEventsSinceWorker final : public AddonWorker {
   public:
    WatchEventsSinceWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      std::string root,
      std::string snapshotPath,
      std::shared_ptr<const IgnoreSet> ignore,
      bool follow,
      bool alwaysStat
    ) :
      AddonWorker(env, deferred),
      root_(std::move(root)),
      snapshotPath_(std::move(snapshotPath)),
      ignore_(std::move(ignore)),
      follow_(follow),
      alwaysStat_(alwaysStat) {}

   protected:
    void Execute() override {
      ThreadPool::long_walk();
      std::unordered_map<std::string, FileMeta> oldSnap;
      FfshFile file(this->snapshotPath_.c_str());
      if (file) {
        const int64_t size = file.fsize();
        if (size > 0) {
          std::string buf;
          buf.resize(static_cast<size_t>(size));
          if (file.read_at_most(buf.data(), static_cast<size_t>(size)) == size) {
            watch_deserialize(reinterpret_cast<const uint8_t *>(buf.data()), static_cast<size_t>(size), oldSnap);
          }
        }
      }
      std::unordered_map<std::string, FileMeta> cur;
      watch_scan_root(this->root_, *this->ignore_, this->follow_, cur);
      watch_diff(oldSnap, cur, this->events_);
      this->signal();
    }

    void OnOK() override {
      const Napi::Env env(this->env);
      this->deferred.Resolve(watch_build_batch(env, this->events_, this->alwaysStat_));
    }

   private:
    std::string root_;
    std::string snapshotPath_;
    std::shared_ptr<const IgnoreSet> ignore_;
    bool follow_;
    bool alwaysStat_;
    std::vector<RawEvent> events_;
  };

}  // namespace fast_fs_hash

#endif
