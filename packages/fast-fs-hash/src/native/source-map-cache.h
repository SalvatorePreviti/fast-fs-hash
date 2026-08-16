#ifndef _FAST_FS_HASH_SOURCE_MAP_CACHE_H
#define _FAST_FS_HASH_SOURCE_MAP_CACHE_H

#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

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
   * reports the full byte count through `napi_adjust_external_memory`. Reporting the real total per
   * isolate would under-count what that isolate can reach and let its heap grow unchecked; reporting as
   * before keeps GC behaviour identical to the unshared version and changes only the allocation.
   */
  class SourceMapCache {
   public:
    /**
     * Entries past which expired keys are swept on insert. An entry costs a key and a weak ref — never
     * the map — so this only bounds the key table, and a run holds one map per bundle.
     */
    static constexpr size_t SOFT_LIMIT = 64;

    /**
     * The decoded map for `path`, from the cache when its size and mtime still match.
     *
     * Returns null when the file is missing or malformed — the caller reports "no map here", which is a
     * normal answer rather than an error.
     */
    static std::shared_ptr<const SourceMapData> open(const char * path, const char *& err) {
      std::string key;
      if (!stampKey_(path, key)) {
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

    /**
     * `path\0size\0mtime` — identity, not just location, so a rebuilt map is never served stale. Content
     * hashing would be the airtight answer and costs a full read, which is the thing being avoided.
     */
    static bool stampKey_(const char * path, std::string & out) noexcept {
#ifdef _WIN32
      WIN32_FILE_ATTRIBUTE_DATA st;
      if (
        !::GetFileAttributesExA(path, GetFileExInfoStandard, &st) || (st.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
      ) {
        return false;
      }
      const uint64_t bytes = (static_cast<uint64_t>(st.nFileSizeHigh) << 32) | st.nFileSizeLow;
      const uint64_t stamp =
        (static_cast<uint64_t>(st.ftLastWriteTime.dwHighDateTime) << 32) | st.ftLastWriteTime.dwLowDateTime;
#else
      struct stat st;
      if (::stat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
        return false;
      }
      const uint64_t bytes = static_cast<uint64_t>(st.st_size);
#  ifdef __APPLE__
      const uint64_t stamp =
        static_cast<uint64_t>(st.st_mtimespec.tv_sec) * 1000000000ull + static_cast<uint64_t>(st.st_mtimespec.tv_nsec);
#  else
      const uint64_t stamp =
        static_cast<uint64_t>(st.st_mtim.tv_sec) * 1000000000ull + static_cast<uint64_t>(st.st_mtim.tv_nsec);
#  endif
#endif
      // NUL separators: the only byte a POSIX path cannot contain, so no size/mtime pair can be read as
      // part of the path and collide with another file's.
      out.assign(path);
      appendUint_(out, bytes);
      appendUint_(out, stamp);
      return true;
    }

    static void appendUint_(std::string & out, uint64_t value) {
      char buf[24];
      const int n = snprintf(buf, sizeof(buf), "%llu", static_cast<unsigned long long>(value));
      out.push_back('\0');
      out.append(buf, n < 0 ? 0 : static_cast<size_t>(n));
    }
  };

}  // namespace fast_fs_hash

#endif
