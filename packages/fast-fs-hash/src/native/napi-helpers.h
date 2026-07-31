#ifndef _FAST_FS_HASH_NAPI_HELPERS_H
#define _FAST_FS_HASH_NAPI_HELPERS_H

#include "includes.h"

/**
 * Small stack buffer for speculative single-pass string encoding.
 * 8 KB covers the vast majority of real-world strings (file paths,
 * identifiers, short text) with a single napi_get_value_string_utf8 call.
 */
static constexpr size_t STRING_SMALL_BUF = 8192;

/**
 * Large stack buffer for strings that don't fit in the small buffer
 * but are still small enough for stack allocation (≤ 64 KB).
 */
static constexpr size_t STRING_LARGE_BUF = 65536;

/**
 * Argument guards. With NAPI_DISABLE_CPP_EXCEPTIONS a failed conversion only sets a
 * *pending* exception and returns a default, so entry points must validate before any
 * effect — otherwise a bad arg hashes as "" or queues work behind a discarded promise.
 */

/** Throws a TypeError naming `what` unless `v` is a string. */
static FSH_FORCE_INLINE bool fsh_require_string(napi_env env, napi_value v, const char * what) {
  napi_valuetype t;
  if (napi_typeof(env, v, &t) == napi_ok && t == napi_string) [[likely]] {
    return true;
  }
  napi_throw_type_error(env, nullptr, what);
  return false;
}

/** True if `v` is a TypedArray. A DataView is NOT one — it would otherwise read as empty. */
static FSH_FORCE_INLINE bool fsh_require_typedarray(napi_env env, napi_value v, const char * what) {
  bool is_ta = false;
  if (napi_is_typedarray(env, v, &is_ta) == napi_ok && is_ta) [[likely]] {
    return true;
  }
  napi_throw_type_error(env, nullptr, what);
  return false;
}

/**
 * Encode a V8 string as UTF-8 into the provided buffer.
 * Returns the number of bytes written (excluding null terminator).
 *
 * If truncated, re-encodes into large_buf or heap.
 * Sets *out_ptr to whichever buffer holds the final result.
 *
 * Speculative single-pass: for strings < ~8 KB (the vast majority),
 * only ONE napi_get_value_string_utf8 call.
 */
FSH_NO_INLINE static size_t fast_encode_string(
  napi_env env, napi_value str_val, char * small_buf, char * large_buf, const char *& out_ptr
) {
  size_t written = 0;
  napi_get_value_string_utf8(env, str_val, small_buf, STRING_SMALL_BUF, &written);

  // Heuristic: if napi wrote fewer than capacity - 5, the string fit entirely.
  // The -5 margin covers the worst case where a 4-byte UTF-8 character straddles
  // the buffer boundary. napi_get_value_string_utf8 only writes complete
  // characters, so truncation always lands on a character boundary — but if
  // the real string is exactly capacity-1 bytes, `written` equals capacity-2
  // (napi reserves 1 for NUL) and would be misclassified as truncated.
  // The -5 margin is conservative: it may trigger the slow path for strings
  // of exactly ~8187 bytes, but this avoids any chance of silent truncation.
  if (written < STRING_SMALL_BUF - 5) [[likely]] {
    out_ptr = small_buf;
    return written;
  }

  size_t utf8_len = 0;
  napi_get_value_string_utf8(env, str_val, nullptr, 0, &utf8_len);

  if (utf8_len == written) {
    out_ptr = small_buf;
    return written;
  }

  if (utf8_len < STRING_LARGE_BUF) [[likely]] {
    napi_get_value_string_utf8(env, str_val, large_buf, utf8_len + 1, &written);
    out_ptr = large_buf;
    return written;
  }

  auto * heap_buf = static_cast<char *>(malloc(utf8_len + 1));
  if (!heap_buf) [[unlikely]] {
    out_ptr = small_buf;
    return 0;
  }
  napi_get_value_string_utf8(env, str_val, heap_buf, utf8_len + 1, &written);
  out_ptr = heap_buf;
  return written;
}

/** Free the encoded string buffer if it was heap-allocated. */
static FSH_FORCE_INLINE void cleanup_string_buf(const char * data, const char * small_buf, const char * large_buf) {
  if (data != small_buf && data != large_buf) [[unlikely]] {
    free(const_cast<char *>(data));
  }
}

/**
 * Hash a V8 string as UTF-8 via xxHash3-128.
 *
 * Optimized: uses only an 8 KB stack buffer. If the string fits (vast majority),
 * one N-API call + one xxhash call — no large_buf, no heap. For strings > 8 KB,
 * queries real length then re-encodes into a large stack or heap buffer.
 */
FSH_NO_INLINE static XXH128_hash_t fast_hash_string(napi_env env, napi_value str_val, uint64_t seed) {
  char buf[STRING_SMALL_BUF];
  size_t written = 0;
  napi_get_value_string_utf8(env, str_val, buf, STRING_SMALL_BUF, &written);

  if (written < STRING_SMALL_BUF - 5) [[likely]] {
    return XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(buf), written, seed);
  }

  // Small buffer was full — query real length and re-encode into a buffer that fits.
  size_t utf8_len = 0;
  napi_get_value_string_utf8(env, str_val, nullptr, 0, &utf8_len);

  if (utf8_len == written) {
    return XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(buf), written, seed);
  }

  if (utf8_len < STRING_LARGE_BUF) [[likely]] {
    char large_buf[STRING_LARGE_BUF];
    napi_get_value_string_utf8(env, str_val, large_buf, utf8_len + 1, &written);
    return XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(large_buf), written, seed);
  }

  auto * heap = static_cast<char *>(malloc(utf8_len + 1));
  if (!heap) [[unlikely]] {
    return XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(buf), written, seed);
  }
  napi_get_value_string_utf8(env, str_val, heap, utf8_len + 1, &written);
  auto result = XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(heap), written, seed);
  free(heap);
  return result;
}

#endif
