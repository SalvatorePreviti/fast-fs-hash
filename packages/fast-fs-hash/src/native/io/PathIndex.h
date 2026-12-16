#ifndef _FAST_FS_HASH_PATH_INDEX_H
#define _FAST_FS_HASH_PATH_INDEX_H

#include <algorithm>

#include "core/includes.h"

/**
 * Check whether a relative path segment is unsafe.
 *
 * Detects directory traversal, absolute paths, and embedded NUL bytes.
 * Mirrors the JS `isUnsafeRelativePath()` in path-utils.ts.
 */
FSH_FORCE_INLINE bool is_unsafe_relative_path(const uint8_t * seg, size_t len) noexcept {
  if (len == 0) {
    return false;
  }

  // Absolute paths: leading '/' or '\'
  if (seg[0] == '/' || seg[0] == '\\') {
    return true;
  }

  // Windows drive letter (e.g. "C:")
  if (len >= 2 && seg[1] == ':') {
    return true;
  }

  // ".." at start
  if (seg[0] == '.' && len >= 2 && seg[1] == '.') {
    if (len == 2) {
      return true;
    }
    if (seg[2] == '/' || seg[2] == '\\') {
      return true;
    }
  }

  // Scan for embedded traversal: /../, \..\, /..\, \../, trailing /.. or \..
  // NUL-byte rejection is handled in bulk by the caller (one memchr over the
  // whole paths region in CacheHeader::packedPathsValid).
  for (size_t i = 1; i + 1 < len; ++i) {
    if (seg[i] != '.' || seg[i + 1] != '.') {
      continue;
    }
    const uint8_t prev = seg[i - 1];
    if (prev != '/' && prev != '\\') {
      continue;
    }
    // "/.." or "\.." — check what follows
    if (i + 2 >= len) {
      return true;  // trailing "/.."|"\.."
    }
    const uint8_t next = seg[i + 2];
    if (next == '/' || next == '\\') {
      return true;  // "/../"|"/..\"|"\..\"|"\\../"
    }
  }

  return false;
}

/**
 * Pre-computed path pointers into a null-separated buffer.
 * Skips the last segment if it lacks a trailing \0.
 *
 * When maxCount is bounded (cache workers), allocates upfront
 * and fills in a single memchr pass. When unbounded (SIZE_MAX),
 * counts nulls first for an exact-sized allocation.
 *
 * After construction, `max_seg_len` holds the length of the longest
 * segment (in bytes, excluding the NUL terminator). Callers can use
 * this to pre-allocate scratch buffers for path resolution.
 *
 * @tparam ValidatePaths  When `true`, each segment is checked for
 *   directory traversal attacks during the fill pass. If any unsafe
 *   path is found, `has_unsafe()` returns `true` after construction.
 *   The index is still fully built — callers should check `has_unsafe()`
 *   and reject the data before processing paths.
 */
template <bool ValidatePaths = false>
struct PathIndex : NonCopyable {
  size_t count;
  const char ** segments;
  size_t max_seg_len;

  /** True if the constructor failed to allocate despite non-empty input (OOM). */
  FSH_FORCE_INLINE bool oom() const noexcept { return this->oom_; }

  /** True if any segment contains a path traversal sequence. Only meaningful when ValidatePaths=true. */
  FSH_FORCE_INLINE bool has_unsafe() const noexcept { return this->has_unsafe_; }

  PathIndex() noexcept : count(0), segments(nullptr), max_seg_len(0), oom_(false), has_unsafe_(false) {}

  PathIndex(const uint8_t * buf, size_t len, size_t maxCount = SIZE_MAX) noexcept :
    count(0), segments(nullptr), max_seg_len(0), oom_(false), has_unsafe_(false) {
    this->init(buf, len, maxCount);
  }

  /** Initialize or re-initialize from a null-separated buffer. */
  void init(const uint8_t * buf, size_t len, size_t maxCount = SIZE_MAX) noexcept {
    free(static_cast<void *>(this->segments));
    this->segments = nullptr;
    this->count = 0;
    this->max_seg_len = 0;
    this->oom_ = false;
    this->has_unsafe_ = false;

    if (len == 0 || buf == nullptr || maxCount == 0) {
      return;
    }

    const uint8_t * const end = buf + len;
    size_t maxLen = 0;

    if (maxCount != SIZE_MAX) {
      // Bounded: exact upfront allocation (n + 1 slots: n pointers + sentinel),
      // single memchr fill pass tracking the longest segment.
      this->segments = static_cast<const char **>(malloc((maxCount + 1) * sizeof(const char *)));
      if (this->segments == nullptr) [[unlikely]] {
        this->oom_ = true;
        return;
      }
      // written through: *ptr++ = ... below
      // NOLINTNEXTLINE(misc-const-correctness)
      const char ** dst = this->segments;
      const char * const * const dstEnd = this->segments + maxCount;
      for (const uint8_t * cursor = buf; cursor < end && dst < dstEnd;) {
        const auto * nul = static_cast<const uint8_t *>(memchr(cursor, 0, static_cast<size_t>(end - cursor)));
        if (nul == nullptr) {
          break;
        }
        *dst++ = reinterpret_cast<const char *>(cursor);
        const auto segLen = static_cast<size_t>(nul - cursor);
        maxLen = std::max(segLen, maxLen);
        if constexpr (ValidatePaths) {
          if (!this->has_unsafe_ && is_unsafe_relative_path(cursor, segLen)) {
            this->has_unsafe_ = true;
          }
        }
        cursor = nul + 1;
      }
      this->count = static_cast<size_t>(dst - this->segments);
    } else {
      // Unbounded: single pass into a geometrically-growing array — avoids the
      // separate memchr counting pass that walked the whole buffer a second time.
      const char ** segs = nullptr;
      size_t cap = 0;
      size_t cnt = 0;
      for (const uint8_t * cursor = buf; cursor < end;) {
        const auto * nul = static_cast<const uint8_t *>(memchr(cursor, 0, static_cast<size_t>(end - cursor)));
        if (nul == nullptr) {
          break;
        }
        if (cnt == cap) {
          const size_t newCap = (cap != 0U) ? cap * 2 : 16;
          auto * grown =
            static_cast<const char **>(realloc(static_cast<void *>(segs), (newCap + 1) * sizeof(const char *)));
          if (grown == nullptr) [[unlikely]] {
            free(static_cast<void *>(segs));
            this->oom_ = true;
            return;
          }
          segs = grown;
          cap = newCap;
        }
        segs[cnt++] = reinterpret_cast<const char *>(cursor);
        const auto segLen = static_cast<size_t>(nul - cursor);
        maxLen = std::max(segLen, maxLen);
        if constexpr (ValidatePaths) {
          if (!this->has_unsafe_ && is_unsafe_relative_path(cursor, segLen)) {
            this->has_unsafe_ = true;
          }
        }
        cursor = nul + 1;
      }
      if (cnt == 0) {
        free(static_cast<void *>(segs));
        return;
      }
      this->segments = segs;
      this->count = cnt;
    }

    this->max_seg_len = maxLen;
    this->segments[this->count] = nullptr;  // sentinel
  }

  ~PathIndex() { free(static_cast<void *>(this->segments)); }

 private:
  bool oom_;
  bool has_unsafe_;
};

#endif