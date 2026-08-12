#ifndef _FAST_FS_HASH_LEASE_REGISTRY_H
#define _FAST_FS_HASH_LEASE_REGISTRY_H

#include <algorithm>
#include <iterator>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include <uv.h>

#include "includes.h"

namespace fast_fs_hash {

  /**
   * Process-global "has this key run recently" registry.
   *
   * Deliberately not in AddonData: that is per-`napi_env`, and the point here is
   * that every worker_thread in the process shares one view, so a directory
   * prune (or any global one-shot) happens once rather than once per isolate.
   * Holds only POD — no napi values ever cross isolates through it.
   */
  class LeaseRegistry {
   public:
    /**
     * Live ENTRIES (keys), not bytes — both limits are backstops against a caller
     * using unbounded keys, not tuning knobs. A correct caller holds a handful:
     * one per cache directory, or per named chore.
     *
     * Crossing this is the cliff that matters — above it every insert of a NEW key
     * walks the whole map. Measured: 0.16 µs/claim below, 1.1 µs at 1024, 2.0 µs at
     * 2048, 5.3 µs at 4096. Claims are rare by construction, so this only bites a
     * caller already misusing the API.
     */
    static constexpr size_t SOFT_LIMIT = 1024;
    /**
     * Where {@link collect_} stops being free: past this, dropping expired entries
     * has not helped (long TTLs keep everything live), so it also evicts the quarter
     * closest to expiry. NOT a hard ceiling — the check runs on insert, so the map
     * can sit just above it between sweeps. ~0.5 MB of keys at this size.
     *
     * Deliberately far above any real working set: evicting a LIVE lease makes the
     * chore it guards run twice, which costs more than the memory ever will.
     */
    static constexpr size_t HARD_LIMIT = 4096;

    /**
     * Claim `key` for `ttlNs`, atomically. True means the caller owns the run;
     * false means someone claimed it within the TTL and this caller must skip.
     *
     * The claim lands *before* the work starts, so concurrent callers can't both
     * win. Work outliving its own TTL is therefore claimable again — intended,
     * since a TTL longer than the work is the whole premise.
     */
    static bool claim(const std::string & key, uint64_t ttlNs) {
      const uint64_t now = uv_hrtime();
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);

      auto it = self.map_.find(key);
      if (it != self.map_.end()) {
        if (now < it->second) {
          return false;  // still held
        }
        it->second = now + ttlNs;  // expired — re-claim in place, no rehash
        return true;
      }

      if (self.map_.size() >= SOFT_LIMIT) {
        self.collect_(now);
      }
      self.map_.emplace(key, now + ttlNs);
      return true;
    }

    /** Drop a claim so a failed run doesn't block retries for the whole TTL. */
    static void release(const std::string & key) {
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);
      self.map_.erase(key);
    }

    /** Entry count — for tests and diagnostics. */
    static size_t size() {
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);
      return self.map_.size();
    }

    /** Drop every claim — for tests. */
    static void clear() {
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);
      self.map_.clear();
    }

   private:
    std::mutex mutex_;
    std::unordered_map<std::string, uint64_t> map_;  // key -> expiry (uv_hrtime ns)

    /** Leaked on purpose: other statics may still claim during process teardown,
     *  and a destroyed mutex would be worse than a few KB never freed. */
    static LeaseRegistry & instance_() {
      static LeaseRegistry * const self = new LeaseRegistry();
      return *self;
    }

    /** Caller holds the lock. Drops expired entries; if that frees too little,
     *  evicts by soonest expiry so the next insert isn't another full sweep. */
    void collect_(uint64_t now) {
      for (auto it = this->map_.begin(); it != this->map_.end();) {
        it = (it->second <= now) ? this->map_.erase(it) : std::next(it);
      }
      if (this->map_.size() < HARD_LIMIT) {
        return;
      }
      // Long TTLs can keep everything live. Evict the quarter closest to expiry
      // via nth_element — a full sort would be wasted on a value we discard.
      std::vector<uint64_t> expiries;
      expiries.reserve(this->map_.size());
      for (const auto & kv : this->map_) {
        expiries.push_back(kv.second);
      }
      const size_t drop = expiries.size() / 4;
      std::nth_element(expiries.begin(), expiries.begin() + drop, expiries.end());
      const uint64_t cutoff = expiries[drop];
      for (auto it = this->map_.begin(); it != this->map_.end();) {
        it = (it->second <= cutoff) ? this->map_.erase(it) : std::next(it);
      }
    }
  };

}  // namespace fast_fs_hash

#endif
