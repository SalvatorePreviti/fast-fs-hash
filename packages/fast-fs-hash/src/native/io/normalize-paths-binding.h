/**
 * normalize-paths-binding.h — normalizeEncodePaths(rootPath, rawPaths, out) → Buffer
 *
 *   rootPath  NUL-terminated absolute POSIX root.
 *   rawPaths  the input paths joined with NUL, one trailing NUL included.
 *   out       Int32Array, length ≥ pathCount + 2. Receives [0] = kept count,
 *             [1] = rejected count, [2…] = the input index of each rejected path.
 *
 * Returns the kept paths relative to the root, sorted, deduplicated and
 * NUL-separated — the exact bytes the cache stores, with no JS string ever
 * allocated. Mirrors `normalizeFilePaths()` in utils.ts, which stays the
 * reference implementation and the one Windows uses: `path.resolve` there is not
 * purely lexical (drive-relative paths consult a per-drive cwd), so only POSIX
 * can be resolved from bytes alone.
 */

#ifndef _FAST_FS_HASH_NORMALIZE_PATHS_BINDING_H
#define _FAST_FS_HASH_NORMALIZE_PATHS_BINDING_H

#include "core/includes.h"

#include <algorithm>
#include <memory>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A resolved path, pointing either into the input buffer or into `slow_bufs`. */
  struct NormRelPath {
    const char * p;
    size_t len;
  };

  /**
   * Byte rank that orders UTF-8 the way JS orders UTF-16: a supplementary
   * character (lead 0xF0-0xF4) is a surrogate pair there, so it sorts BELOW
   * U+E000-U+FFFF (lead 0xEE/0xEF) instead of above it. Identity elsewhere.
   */
  static FSH_FORCE_INLINE uint8_t norm_rank(uint8_t byte) noexcept {
    if (byte < 0xEE || byte > 0xF4) {
      return byte;
    }
    return byte <= 0xEF ? static_cast<uint8_t>(byte + 5) : static_cast<uint8_t>(byte - 2);
  }

  /** JS `<` order on the two paths. `supp` narrows the rank fix-up to the buffers that need it. */
  static FSH_FORCE_INLINE int norm_cmp(const NormRelPath & lhs, const NormRelPath & rhs, bool supp) noexcept {
    const size_t n = lhs.len < rhs.len ? lhs.len : rhs.len;
    if (!supp) [[likely]] {
      const int cmp = memcmp(lhs.p, rhs.p, n);
      if (cmp != 0) {
        return cmp;
      }
    } else {
      for (size_t i = 0; i < n; ++i) {
        const auto lhsByte = static_cast<uint8_t>(lhs.p[i]);
        const auto rhsByte = static_cast<uint8_t>(rhs.p[i]);
        if (lhsByte != rhsByte) {
          return norm_rank(lhsByte) < norm_rank(rhsByte) ? -1 : 1;
        }
      }
    }
    return static_cast<int>(lhs.len > rhs.len) - static_cast<int>(lhs.len < rhs.len);
  }

  /**
   * Resolve `rel` against `root` into `dst` (capacity ≥ rlen + plen + 1), collapsing
   * `.`, `..` and empty segments exactly as `path.posix.resolve` does.
   * Returns the absolute length; `dst` never ends in `/` unless it is the root.
   */
  static size_t norm_resolve(char * dst, const char * root, size_t rlen, const char * rel, size_t plen) noexcept {
    size_t written;
    if (rel[0] == '/') {
      dst[0] = '/';
      written = 1;
    } else {
      memcpy(dst, root, rlen);
      written = rlen;
    }
    for (size_t i = 0; i < plen;) {
      size_t j = i;
      while (j < plen && rel[j] != '/') {
        ++j;
      }
      const size_t seg = j - i;
      if (seg == 1 && rel[i] == '.') {
        // "." — nothing to do.
      } else if (seg == 2 && rel[i] == '.' && rel[i + 1] == '.') {
        // Pop the last segment, stopping at the root: "/.." resolves to "/".
        size_t k = written;
        while (k > 0 && dst[k - 1] != '/') {
          --k;
        }
        written = k > 1 ? k - 1 : 1;
      } else if (seg != 0) {
        if (written > 1) {
          dst[written++] = '/';
        }
        memcpy(dst + written, rel + i, seg);
        written += seg;
      }
      i = j + 1;
    }
    return written;
  }

  /**
   * True if `path` (NUL-terminated at `len`) holds a dot or empty segment and so has
   * to go through `norm_resolve`. Always scans to the end: `supp` has to see every
   * byte of every kept path for the sort to pick the right comparator.
   */
  static bool norm_scan(const char * path, size_t len, bool & supp) noexcept {
    bool slow = path[0] == '.' || path[0] == '/';  // the first segment, with no '/' before it: a dot or empty one
    for (size_t i = 0; i < len; ++i) {
      const auto byte = static_cast<uint8_t>(path[i]);
      if (byte >= 0xF0) {
        supp = true;
      } else if (byte == '/' && (path[i + 1] == '.' || path[i + 1] == '/')) {
        slow = true;
      }
    }
    return slow;
  }

  /**
   * normalizeEncodePaths(rootPath, rawPaths, out) → Buffer
   */
  static Napi::Value bindNormalizeEncodePaths(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (
      info.Length() < 3 || !info[0].IsBuffer() || !info[1].IsBuffer() || !info[2].IsTypedArray() ||
      info[2].As<Napi::TypedArray>().TypedArrayType() != napi_int32_array
    ) {
      napi_throw_type_error(env, nullptr, "normalizeEncodePaths(rootPath, rawPaths, out)");
      return env.Undefined();
    }

    const auto rootBuf = info[0].As<Napi::Buffer<char>>();
    const auto rawBuf = info[1].As<Napi::Buffer<char>>();
    auto out = info[2].As<Napi::Int32Array>();

    const char * const root = rootBuf.Data();
    const size_t rootCap = rootBuf.Length();
    size_t rlen = 0;
    while (rlen < rootCap && root[rlen] != 0) {
      ++rlen;
    }
    // A trailing separator would make every fast-path slice one byte short.
    while (rlen > 1 && root[rlen - 1] == '/') {
      --rlen;
    }
    if (rlen == 0 || root[0] != '/') {
      napi_throw_type_error(env, nullptr, "normalizeEncodePaths: rootPath must be absolute");
      return env.Undefined();
    }

    const char * const raw = rawBuf.Data();
    const size_t rawLen = rawBuf.Length();
    const size_t outCap = out.ElementLength();
    int32_t * const outPtr = out.Data();
    if (outCap < 2) {
      napi_throw_range_error(env, nullptr, "normalizeEncodePaths: out array too small");
      return env.Undefined();
    }

    std::vector<NormRelPath> kept;
    kept.reserve(outCap - 2 < rawLen ? outCap - 2 : rawLen);  // `out` is sized at the input count
    std::vector<std::unique_ptr<char[]>> slow_bufs;
    size_t rejected = 0;
    bool supp = false;

    for (size_t i = 0, index = 0; i < rawLen; ++index) {
      const char * const nul = static_cast<const char *>(memchr(raw + i, 0, rawLen - i));
      if (nul == nullptr) {
        break;  // unterminated tail: the encoder always writes the final NUL
      }
      const char * const entry = raw + i;
      const auto plen = static_cast<size_t>(nul - entry);
      i = static_cast<size_t>(nul - raw) + 1;

      const char * rel = nullptr;
      size_t rellen = 0;
      if (plen == 0) {
        // Empty path — rejected, like the `!filePath` guard in toRelativePath.
      } else if (
        plen > rlen + 1 && entry[rlen] == '/' && memcmp(entry, root, rlen) == 0 &&
        !norm_scan(entry + rlen + 1, plen - rlen - 1, supp)
      ) {
        rel = entry + rlen + 1;
        rellen = plen - rlen - 1;
      } else {
        auto buf = std::unique_ptr<char[]>(new (std::nothrow) char[rlen + plen + 2]);
        if (!buf) [[unlikely]] {
          napi_throw_error(env, nullptr, "normalizeEncodePaths: out of memory");
          return env.Undefined();
        }
        const size_t abslen = norm_resolve(buf.get(), root, rlen, entry, plen);
        buf[abslen] = 0;  // norm_scan reads one past the end
        // Under the root, and not the root itself (which relativizes to "").
        if (rlen == 1) {
          rel = abslen > 1 ? buf.get() + 1 : nullptr;
          rellen = abslen - 1;
        } else if (abslen > rlen + 1 && buf[rlen] == '/' && memcmp(buf.get(), root, rlen) == 0) {
          rel = buf.get() + rlen + 1;
          rellen = abslen - rlen - 1;
        }
        if (rel != nullptr) {
          // A trailing separator names a directory: kept, as the fast path keeps it. Fits: a path ending in `/`
          // resolves to at most rlen + plen bytes, and the buffer holds rlen + plen + 2.
          if (entry[plen - 1] == '/') {
            buf[abslen] = '/';
            buf[abslen + 1] = 0;
            ++rellen;
          }
          norm_scan(rel, rellen, supp);  // called for its `supp` side effect alone
          slow_bufs.push_back(std::move(buf));
        }
      }

      if (rel != nullptr) {
        kept.push_back({.p = rel, .len = rellen});
      } else {
        if (2 + rejected >= outCap) [[unlikely]] {
          napi_throw_range_error(env, nullptr, "normalizeEncodePaths: out array too small");
          return env.Undefined();
        }
        outPtr[2 + rejected++] = static_cast<int32_t>(index);
      }
    }

    // Already-sorted-and-unique is the norm for a build tool's file list, and an
    // ordered set cannot hold duplicates — so both passes are skipped together.
    size_t n = kept.size();
    bool sorted = true;
    for (size_t i = 1; i < n; ++i) {
      if (norm_cmp(kept[i - 1], kept[i], supp) >= 0) {
        sorted = false;
        break;
      }
    }
    if (!sorted) {
      std::ranges::sort(kept, [supp](const NormRelPath & lhs, const NormRelPath & rhs) {
        return norm_cmp(lhs, rhs, supp) < 0;
      });
      size_t keptCount = 1;
      for (size_t i = 1; i < n; ++i) {
        if (norm_cmp(kept[i - 1], kept[i], supp) != 0) {
          kept[keptCount++] = kept[i];
        }
      }
      n = keptCount;
    }

    outPtr[0] = static_cast<int32_t>(n);
    outPtr[1] = static_cast<int32_t>(rejected);

    size_t total = 0;
    for (size_t i = 0; i < n; ++i) {
      total += kept[i].len + 1;
    }
    auto result = Napi::Buffer<char>::New(env, total);
    char * dst = result.Data();
    for (size_t i = 0; i < n; ++i) {
      memcpy(dst, kept[i].p, kept[i].len);
      dst += kept[i].len;
      *dst++ = 0;
    }
    // N-API hands every value out as Napi::Value: the handle is the whole value
    // NOLINTNEXTLINE(cppcoreguidelines-slicing)
    return result;
  }

}  // namespace fast_fs_hash

#endif
