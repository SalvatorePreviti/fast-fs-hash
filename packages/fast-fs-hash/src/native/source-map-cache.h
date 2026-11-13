#ifndef _FAST_FS_HASH_SOURCE_MAP_CACHE_H
#define _FAST_FS_HASH_SOURCE_MAP_CACHE_H

#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

#include "file-stamp.h"
#include "source-map-core.h"

namespace fast_fs_hash {

  /**
   * Process-global cache of DECODED maps, shared by every worker thread in the process.
   *
   * Deliberately not in AddonData, which is per-`napi_env`: the point is that one decode backs every
   * isolate. A vitest `threads` run gives each worker its own isolate, and each used to decode the same
   * artifact map the first time a test threw — 17 MB of native memory apiece for a 4.6 MB map, times the
   * worker count. A `forks` pool is one process per worker and shares nothing, which is correct, just
   * without the saving.
   *
   * Safe because {@link SourceMapData} is immutable once parsed — every accessor in the binding takes it
   * by const reference — so readers need no lock at all, only the map lookup does.
   *
   * Entries are WEAK. The cache exists to stop concurrently-live isolates each decoding their own copy,
   * not to keep maps alive after the last handle is collected — holding them strongly would mean a
   * long-lived dev server accumulating a rebuild's worth of multi-MB maps per fingerprint, forever. So
   * this owns nothing but its keys, and a re-open after everything was collected simply decodes again.
   *
   * What is NOT shared is the napi handle: each isolate wraps the shared data in its own External and
   * charges V8 the full size, so a shared map is counted once per sharer. Attributing it to the single
   * isolate that decoded would be a truer tally and a worse signal — that worker can exit while the
   * others still hold the map, taking the charge with it and leaving live memory nobody is pressured to
   * release. Over-counting a pin is recoverable; losing it is not.
   */
  class SourceMapCache {
   public:
    /**
     * Entries past which expired keys are swept on insert. An entry costs a key and a weak ref — never
     * the map — so this only bounds the key table, and a run holds one map per bundle.
     */
    static constexpr size_t SOFT_LIMIT = 64;

    /**
     * The decoded map for `path`, from the cache when its stamp (size, mtime; on POSIX inode and ctime too) still
     * matches.
     *
     * Returns null when the file is missing or malformed — the caller reports "no map here", which is a
     * normal answer rather than an error.
     */
    static std::shared_ptr<const SourceMapData> open(const char * path, const char *& err) {
      std::string key;
      if (!fsh_file_stamp_key(path, key)) {
        return nullptr;  // missing or not a regular file
      }

      auto & self = instance_();
      {
        std::lock_guard<std::mutex> lock(self.mutex_);
        const auto it = self.map_.find(key);
        if (it != self.map_.end()) {
          if (auto live = it->second.lock()) {
            return live;
          }
        }
      }

      // Read and decode OFF the lock: it is milliseconds of VLQ work, and holding the mutex through it
      // would serialize every worker that threw at the same moment — the exact case this exists for.
      // Two threads racing the same map both decode; the insert below keeps one and drops the other.
      OwnedBuf<char> raw;
      if (!source_map_read_file(path, raw)) {
        return nullptr;
      }
      auto decoded = std::make_shared<SourceMapData>();
      if (!source_map_parse(std::move(raw), *decoded, err)) {
        return nullptr;
      }

      std::lock_guard<std::mutex> lock(self.mutex_);
      auto & slot = self.map_[key];
      if (auto live = slot.lock()) {
        return live;  // lost the race; use the copy already shared
      }
      slot = decoded;
      if (self.map_.size() >= SOFT_LIMIT) {
        self.collect_();
      }
      return decoded;
    }

    /** Entries still backing a live map — for tests and diagnostics. Expired ones are not counted. */
    static size_t size() {
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);
      size_t live = 0;
      for (const auto & kv : self.map_) {
        live += kv.second.expired() ? 0 : 1;
      }
      return live;
    }

    /** Drop every entry — for tests. Maps still held by a handle are unaffected; they are owned there. */
    static void clear() {
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);
      self.map_.clear();
    }

   private:
    std::mutex mutex_;
    std::unordered_map<std::string, std::weak_ptr<const SourceMapData>> map_;

    /** Leaked on purpose, as {@link LeaseRegistry}: a decode can land during teardown, and a destroyed
     *  mutex would be worse than a few KB never freed. */
    static SourceMapCache & instance_() {
      static SourceMapCache * const self = new SourceMapCache();
      return *self;
    }

    /**
     * Caller holds the lock. Drops keys whose map is already gone — the only thing here worth dropping,
     * since a live entry costs a key and a weak ref, and evicting it would force a second decode of
     * something an isolate is still using.
     */
    void collect_() {
      for (auto it = this->map_.begin(); it != this->map_.end();) {
        it = it->second.expired() ? this->map_.erase(it) : std::next(it);
      }
    }
  };

}  // namespace fast_fs_hash

#endif
