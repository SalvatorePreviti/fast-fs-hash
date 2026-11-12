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

  inline std::string watch_serialize(const std::unordered_map<std::string, FileMeta> & m) {
    std::string buf;
    buf.append(WATCH_SNAPSHOT_MAGIC, sizeof(WATCH_SNAPSHOT_MAGIC));
    for (const auto & kv : m) {
      const uint32_t len = static_cast<uint32_t>(kv.first.size());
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
      if (i + plen + 3 * sizeof(uint64_t) > len) {
        break;
      }
      std::string p(reinterpret_cast<const char *>(data + i), plen);
      i += plen;
      FileMeta m;
      memcpy(&m.mtime_ns, data + i, sizeof(uint64_t));
      i += sizeof(uint64_t);
      memcpy(&m.size, data + i, sizeof(uint64_t));
      i += sizeof(uint64_t);
      memcpy(&m.ino, data + i, sizeof(uint64_t));
      i += sizeof(uint64_t);
      out.emplace(std::move(p), m);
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

    void Execute() override {
      std::unordered_map<std::string, FileMeta> m;
      watch_scan_root(this->root_, *this->ignore_, this->follow_, m);
      const std::string buf = watch_serialize(m);
      FfshFile f = FfshFile::open_rw(this->snapshotPath_.c_str());
      if (f) {
        this->ok_ = f.write_all(reinterpret_cast<const uint8_t *>(buf.data()), buf.size()) && f.truncate(buf.size());
      }
      this->signal();
    }

    void OnOK() override {
      Napi::Env env(this->env);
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

    void Execute() override {
      std::unordered_map<std::string, FileMeta> oldSnap;
      FfshFile f(this->snapshotPath_.c_str());
      if (f) {
        const int64_t sz = f.fsize();
        if (sz > 0) {
          std::string buf;
          buf.resize(static_cast<size_t>(sz));
          if (f.read_at_most(&buf[0], static_cast<size_t>(sz)) == sz) {
            watch_deserialize(reinterpret_cast<const uint8_t *>(buf.data()), static_cast<size_t>(sz), oldSnap);
          }
        }
      }
      std::unordered_map<std::string, FileMeta> cur;
      watch_scan_root(this->root_, *this->ignore_, this->follow_, cur);
      watch_diff(oldSnap, cur, this->events_);
      this->signal();
    }

    void OnOK() override {
      Napi::Env env(this->env);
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
