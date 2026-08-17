#ifndef _FAST_FS_HASH_RESOLUTION_CACHE_H
#define _FAST_FS_HASH_RESOLUTION_CACHE_H

#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

#include "core/NonCopyable.h"
#include "file-stamp.h"

namespace fast_fs_hash {

  /**
   * One owner's memo of "this specifier, from this place, resolves to this file", shared by every
   * isolate that opened the same name — the sibling of {@link SourceTextCache} for the other half of a
   * worker's boot.
   *
   * Node resolves a bare specifier by walking `node_modules` upwards, reading a `package.json` at each
   * level and matching `exports`. It caches that per ISOLATE, so a run that starts a worker per test
   * file pays the whole walk again in every one of them — measured at 56µs per bare specifier, 8.7ms in
   * a vitest worker before it runs a line of test. The answer is identical in every worker, because they
   * are all asking about the same tree.
   *
   * Entries are STRONG, unlike the text cache's: a resolution is two short strings rather than a
   * megabyte of source, and outliving the isolate that computed it is the entire point — a weak entry
   * would be collected between two workers and help nobody. That leaves nothing for a garbage collector
   * to reclaim, so the owner is explicit instead: this object is handed out as a `shared_ptr` that an
   * env holds for its lifetime, and the whole map goes when the last isolate that opened the name does.
   *
   * Top-level rather than nested in {@link ResolutionCache} so `AddonData` can forward-declare it, the
   * way it does {@link SourceTextData}.
   */
  class ResolutionNamespace : NonCopyable {
   public:
    /**
     * Past this, entries stop being added rather than evicted: forgetting the hot ones is the wrong
     * answer when the cap is only there to catch a caller generating keys. Set well above what any real
     * key scheme reaches — a big monorepo's run is thousands of (specifier, directory) pairs, not tens of
     * thousands — so hitting it means something is wrong rather than merely large. Two short strings an
     * entry, so the ceiling is a few MB even when it is reached.
     */
    static constexpr size_t MAX_ENTRIES = 65536;

    /**
     * The cached resolution for `key`, if the file it names is still there.
     *
     * The stat is the whole safety argument, and it is 2µs against the 56µs walk it replaces: a
     * dependency that was deleted, moved, or reinstalled somewhere else never comes back from here.
     * A stale entry is dropped rather than kept, so the next caller pays one full resolve and no more.
     */
    bool get(const std::string & key, std::string & url) {
      std::string path;
      {
        std::lock_guard<std::mutex> lock(this->mutex_);
        const auto it = this->map_.find(key);
        if (it == this->map_.end()) {
          return false;
        }
        url = it->second.url;
        path = it->second.path;
      }
      FshFileStamp stamp;
      if (fsh_file_stamp(path.c_str(), stamp)) {
        return true;
      }
      std::lock_guard<std::mutex> lock(this->mutex_);
      this->map_.erase(key);
      return false;
    }

    /** Remember `url` for `key`. `path` is the same file as a path, so {@link get} can stat it without
     *  parsing a URL — the caller already has it, and this way nothing decodes one per lookup. */
    void set(const std::string & key, std::string url, std::string path) {
      std::lock_guard<std::mutex> lock(this->mutex_);
      if (this->map_.size() >= MAX_ENTRIES) {
        return;
      }
      auto & slot = this->map_[key];
      slot.url = std::move(url);
      slot.path = std::move(path);
    }

    /** Forget these entries and report how many there were — for an owner that knows the tree moved. */
    size_t clear() {
      std::lock_guard<std::mutex> lock(this->mutex_);
      const size_t dropped = this->map_.size();
      this->map_.clear();
      return dropped;
    }

    size_t size() {
      std::lock_guard<std::mutex> lock(this->mutex_);
      return this->map_.size();
    }

   private:
    struct Entry {
      std::string url;
      std::string path;
    };

    std::mutex mutex_;
    std::unordered_map<std::string, Entry> map_;
  };

  /**
   * Where a {@link ResolutionNamespace} is found by name, so isolates share one.
   *
   * A name is what makes a shared resolution safe at all, and why the text cache needs none: text is
   * keyed by the file's own identity — path, size and mtime — so two callers asking about one file are
   * asking the same question. A resolution means whatever its owner decided, so two callers can compose
   * the same key and mean different things by it. Name the key SCHEME: two copies of one resolver
   * should share, two different ones must not collide, and changing the scheme takes a new name.
   */
  class ResolutionCache {
   public:
    /**
     * The namespace called `name`, created on the first ask and shared with every isolate that asks
     * after. Held WEAKLY here — the callers own it, so an abandoned name leaves nothing behind but a
     * dead key, swept on a later open.
     */
    static std::shared_ptr<ResolutionNamespace> open(const std::string & name) {
      auto & self = instance_();
      std::lock_guard<std::mutex> lock(self.mutex_);
      auto & slot = self.map_[name];
      if (auto live = slot.lock()) {
        return live;
      }
      auto created = std::make_shared<ResolutionNamespace>();
      slot = created;
      if (self.map_.size() >= SOFT_LIMIT) {
        for (auto it = self.map_.begin(); it != self.map_.end();) {
          it = it->second.expired() ? self.map_.erase(it) : std::next(it);
        }
      }
      return created;
    }

   private:
    /** Names past which expired keys are swept on open; a dead one costs a string and a weak ref. */
    static constexpr size_t SOFT_LIMIT = 64;

    std::mutex mutex_;
    std::unordered_map<std::string, std::weak_ptr<ResolutionNamespace>> map_;

    /** Leaked on purpose, as the other process-global caches: an open can land during teardown. */
    static ResolutionCache & instance_() {
      static ResolutionCache * const self = new ResolutionCache();
      return *self;
    }
  };

}  // namespace fast_fs_hash

#endif
