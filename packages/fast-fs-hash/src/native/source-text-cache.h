#ifndef _FAST_FS_HASH_SOURCE_TEXT_CACHE_H
#define _FAST_FS_HASH_SOURCE_TEXT_CACHE_H

#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

#include "core/OwnedBuf.h"
#include "file-stamp.h"
#include "source-map-core.h"

namespace fast_fs_hash {

  /**
   * A file's text in the layout V8 stores strings in, ready to hand out as an EXTERNAL string so every
   * isolate points at these same bytes instead of allocating its own copy.
   *
   * Two representations because V8 has two: a string is one byte per character only while every
   * character is <= U+00FF, and two bytes per character as soon as one is not. Pure-ASCII input needs no
   * conversion at all — the UTF-8 bytes already are the one-byte form — so it is kept as read. Anything
   * else is transcoded once here rather than per isolate.
   */
  struct SourceTextData : NonCopyable {
    OwnedBuf<char> latin1;  // set when the source is pure ASCII: the raw bytes, unconverted
    OwnedBuf<char16_t> utf16;  // otherwise: transcoded once for the whole process
    size_t length = 0;  // code units, in whichever representation is set

    bool isLatin1() const noexcept { return this->latin1.ptr != nullptr; }

    size_t memoryBytes() const noexcept { return this->isLatin1() ? this->length : this->length * 2; }
  };

  /**
   * UTF-8 to UTF-16, writing at most `n` code units — never more, since any multi-byte sequence spends
   * at least two bytes to produce at most two units. Malformed bytes become U+FFFD rather than failing:
   * this is source text on its way to a compiler that would do the same, and a hard error here would
   * turn a mojibake comment into an unloadable module.
   */
  inline size_t source_text_utf8_to_utf16(const char * src, size_t n, char16_t * dst) noexcept {
    size_t out = 0;
    for (size_t i = 0; i < n;) {
      const auto lead = static_cast<uint8_t>(src[i]);
      uint32_t codePoint;
      size_t width;
      if (lead < 0x80) {
        codePoint = lead;
        width = 1;
      } else if ((lead & 0xE0) == 0xC0) {
        codePoint = lead & 0x1FU;
        width = 2;
      } else if ((lead & 0xF0) == 0xE0) {
        codePoint = lead & 0x0FU;
        width = 3;
      } else if ((lead & 0xF8) == 0xF0) {
        codePoint = lead & 0x07U;
        width = 4;
      } else {
        dst[out++] = 0xFFFD;
        ++i;
        continue;
      }
      if (i + width > n) {
        dst[out++] = 0xFFFD;  // truncated at end of buffer
        break;
      }
      bool ok = true;
      for (size_t k = 1; k < width; ++k) {
        const auto cont = static_cast<uint8_t>(src[i + k]);
        if ((cont & 0xC0) != 0x80) {
          ok = false;
          break;
        }
        codePoint = (codePoint << 6) | (cont & 0x3FU);
      }
      // Overlongs and surrogates rejected too: both would produce a string V8 cannot represent faithfully.
      if (
        !ok || codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF) ||
        (width == 2 && codePoint < 0x80) || (width == 3 && codePoint < 0x800) || (width == 4 && codePoint < 0x10000)
      ) {
        dst[out++] = 0xFFFD;
        ++i;
        continue;
      }
      if (codePoint >= 0x10000) {
        codePoint -= 0x10000;
        dst[out++] = static_cast<char16_t>(0xD800 + (codePoint >> 10));
        dst[out++] = static_cast<char16_t>(0xDC00 + (codePoint & 0x3FF));
      } else {
        dst[out++] = static_cast<char16_t>(codePoint);
      }
      i += width;
    }
    return out;
  }

  /**
   * Process-global cache of file TEXT, shared by every worker thread in the process.
   *
   * The sibling of {@link SourceMapCache}, for the other half of the same cost. A vitest `threads` run
   * loads the same precooked artifact in every worker, and V8 retains each module's source string for as
   * long as the module lives — measured at 8.4 MB per worker for one project's artifacts, two bytes per
   * source byte, duplicated across every worker. Handed out as an external string, one buffer backs them
   * all.
   *
   * Entries are WEAK, for the same reason as {@link SourceMapCache}: this exists to stop concurrently
   * live isolates each allocating a copy, not to pin text after the last string is collected — a watch
   * mode that rebuilds all day would otherwise accumulate one buffer per fingerprint forever.
   */
  class SourceTextCache {
   public:
    /** Entries past which expired keys are swept on insert; an entry costs a key and a weak ref. */
    static constexpr size_t SOFT_LIMIT = 64;

    /**
     * The text of `path`, from the cache when its stamp (size, mtime; on POSIX inode and ctime too) still matches.
     * Null when unreadable, and null — deliberately, so the caller reads it itself — in the two cases sharing does not
     * pay:
     *
     * `minBytes`: V8 copies a short string rather than externalizing it, which drops the last reference
     * and expires the entry, so every call would re-read a file nothing can share. The size is already
     * in hand from the stat that builds the key, so the test is free.
     *
     * `minAgeTicks`: the key is the stamp, which is airtight only while the times have real resolution. On a
     * filesystem that rounds them (HFS+, FAT, some network and container mounts) an in-place rewrite of
     * identical length inside one tick repeats the key and would serve stale text. A file nothing has
     * touched for a couple of seconds cannot be in that race. Pass 0 where the name is content-addressed
     * — there the key cannot lie, and the first workers after a build are exactly the ones sharing is for.
     */
    static std::shared_ptr<const SourceTextData> open(const char * path, uint64_t minBytes, uint64_t minAgeTicks) {
      FshFileStamp stamp;
      if (!fsh_file_stamp(path, stamp) || stamp.bytes < minBytes) {
        return nullptr;
      }
      if (minAgeTicks != 0) {
        const uint64_t now = fsh_now_stamp();
        if (now < stamp.mtime || now - stamp.mtime < minAgeTicks) {
          return nullptr;
        }
      }
      std::string key;
      fsh_file_stamp_key(path, stamp, key);

      auto & self = instance_();
      {
        const std::scoped_lock lock(self.mutex_);
        const auto it = self.map_.find(key);
        if (it != self.map_.end()) {
          if (auto live = it->second.lock()) {
            return live;
          }
        }
      }

      // Read and transcode OFF the lock: holding it would serialize the very moment this exists for,
      // every worker booting at once. Two threads racing the same file both do the work; one is dropped.
      auto text = build_(path);
      if (!text) {
        return nullptr;
      }

      const std::scoped_lock lock(self.mutex_);
      auto & slot = self.map_[key];
      if (auto live = slot.lock()) {
        return live;
      }
      slot = text;
      if (self.map_.size() >= SOFT_LIMIT) {
        self.collect_();
      }
      return text;
    }

    /** Entries still backing live text — for tests and diagnostics. Expired ones are not counted. */
    static size_t size() {
      auto & self = instance_();
      const std::scoped_lock lock(self.mutex_);
      size_t live = 0;
      for (const auto & kv : self.map_) {
        live += kv.second.expired() ? 0 : 1;
      }
      return live;
    }

    /** Drop every entry — for tests. Text still referenced by a string is unaffected; it is owned there. */
    static void clear() {
      auto & self = instance_();
      const std::scoped_lock lock(self.mutex_);
      self.map_.clear();
    }

   private:
    std::mutex mutex_;
    std::unordered_map<std::string, std::weak_ptr<const SourceTextData>> map_;

    /** Leaked on purpose, as {@link SourceMapCache}: a load can land during teardown. */
    static SourceTextCache & instance_() {
      static auto * const self = new SourceTextCache();
      return *self;
    }

    /** Caller holds the lock. Drops keys whose text is already gone. */
    void collect_() {
      for (auto it = this->map_.begin(); it != this->map_.end();) {
        it = it->second.expired() ? this->map_.erase(it) : std::next(it);
      }
    }

    static std::shared_ptr<const SourceTextData> build_(const char * path) {
      OwnedBuf<char> raw;
      if (!source_map_read_file(path, raw)) {  // same bounded reader: a source file has the same shape
        return nullptr;
      }
      auto data = std::make_shared<SourceTextData>();

      bool ascii = true;
      for (size_t i = 0; i < raw.len; ++i) {
        if (static_cast<uint8_t>(raw.ptr[i]) >= 0x80) {
          ascii = false;
          break;
        }
      }
      if (ascii) {
        data->length = raw.len;
        data->latin1 = std::move(raw);
        return data;
      }

      auto wide = OwnedBuf<char16_t>::alloc(raw.len);  // see the width argument in the transcoder
      if (!wide && raw.len != 0) {
        return nullptr;
      }
      data->length = source_text_utf8_to_utf16(raw.ptr, raw.len, wide.ptr);
      wide.truncate(data->length);
      data->utf16 = std::move(wide);
      return data;
    }
  };

}  // namespace fast_fs_hash

#endif
