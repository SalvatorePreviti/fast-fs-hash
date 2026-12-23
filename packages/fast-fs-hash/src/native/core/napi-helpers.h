#ifndef _FAST_FS_HASH_NAPI_HELPERS_H
#define _FAST_FS_HASH_NAPI_HELPERS_H

#include "core/includes.h"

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

/** Throws a TypeError naming `what` unless `value` is a string. */
static FSH_FORCE_INLINE bool fsh_require_string(napi_env env, napi_value value, const char * what) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) == napi_ok && type == napi_string) [[likely]] {
    return true;
  }
  napi_throw_type_error(env, nullptr, what);
  return false;
}

/** The system's last error in this thread, as libuv's code (under 0): node's `errno`. */
static FSH_FORCE_INLINE int fsh_last_system_error() noexcept {
#ifdef _WIN32
  const int error = uv_translate_sys_error(static_cast<int>(::GetLastError()));
#else
  const int error = uv_translate_sys_error(errno);
#endif
  return error != 0 ? error : UV_EIO;  // a failure the system gave no code for
}

/** The failure `error` (libuv's code) as the error node's fs throws: code, errno, syscall, path, and dest if given. */
inline Napi::Error fsh_system_error(
  Napi::Env env, int error, const char * syscall, const std::string & path, const std::string * dest = nullptr
) {
  const std::string code = uv_err_name(error);
  std::string message = code + ": " + uv_strerror(error) + ", " + syscall + " '" + path + "'";
  if (dest != nullptr) {
    message += " -> '" + *dest + "'";
  }
  const Napi::Error result = Napi::Error::New(env, message);
  Napi::Object obj = result.Value();
  obj.Set("errno", Napi::Number::New(env, error));
  obj.Set("code", Napi::String::New(env, code));
  obj.Set("syscall", Napi::String::New(env, syscall));
  obj.Set("path", Napi::String::New(env, path));
  if (dest != nullptr) {
    obj.Set("dest", Napi::String::New(env, *dest));
  }
  return result;
}

/** Where `deferred` was to be settled: rejects it with the exception that making its answer left pending, as no Resolve
 *  nor Reject does anything while one is. */
static FSH_FORCE_INLINE void fsh_reject_pending(const Napi::Env & env, const Napi::Promise::Deferred & deferred) {
  if (env.IsExceptionPending()) [[unlikely]] {
    const Napi::Error error = env.GetAndClearPendingException();
    deferred.Reject(error.Value());
  }
}

/** `d` as a u64: NaN and anything <= 0 give 0, anything past the range (Infinity too) UINT64_MAX, never a UB cast. */
static FSH_FORCE_INLINE uint64_t fsh_u64_saturating(double value) noexcept {
  if (!(value > 0)) {
    return 0;
  }
  return value >= 18446744073709551616.0 ? UINT64_MAX : static_cast<uint64_t>(value);
}

/**
 * The bytes of `value`, a TypedArray of byte elements (Uint8Array, Buffer, Int8Array, Uint8ClampedArray), into `data`
 * and `len`; else a TypeError naming `what`. Wider elements are refused, not read by element count: their bytes would
 * follow the host's byte order. A DataView is refused too.
 */
static FSH_FORCE_INLINE bool fsh_get_bytes(
  napi_env env, napi_value value, const char * what, uint8_t *& data, size_t & len
) {
  bool is_ta = false;
  napi_typedarray_type type = napi_uint8_array;
  void * ptr = nullptr;
  if (
    napi_is_typedarray(env, value, &is_ta) == napi_ok && is_ta &&
    napi_get_typedarray_info(env, value, &type, &len, &ptr, nullptr, nullptr) == napi_ok &&
    (type == napi_uint8_array || type == napi_int8_array || type == napi_uint8_clamped_array)
  ) [[likely]] {
    data = static_cast<uint8_t *>(ptr);
    return true;
  }
  napi_throw_type_error(env, nullptr, what);
  return false;
}

/**
 * An offset or length argument: `dflt` when absent or undefined; else an integer in [0, max] into `out`. A non-number
 * is a TypeError, a fraction, a negative or one past `max` (NaN too) a RangeError, each naming `what`: never wrapped
 * or truncated.
 */
static FSH_FORCE_INLINE bool fsh_get_index(
  napi_env env, napi_value value, const char * what, size_t max, size_t dflt, size_t & out
) {
  napi_valuetype type = napi_undefined;
  if (value == nullptr || (napi_typeof(env, value, &type) == napi_ok && type == napi_undefined)) {
    out = dflt;
    return true;
  }
  if (type != napi_number) [[unlikely]] {
    napi_throw_type_error(env, nullptr, what);
    return false;
  }
  double number = 0;
  napi_get_value_double(env, value, &number);
  // 2^53 first: past it a double holds no fraction to test, and SIZE_MAX as a double rounds up to an invalid cast
  if (
    !(number >= 0) || number > 9007199254740991.0 || number > static_cast<double>(max) ||
    number != static_cast<double>(static_cast<uint64_t>(number))
  ) [[unlikely]] {
    napi_throw_range_error(env, nullptr, what);
    return false;
  }
  out = static_cast<size_t>(number);
  return true;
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
  if (heap_buf == nullptr) [[unlikely]] {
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
    // free takes void *: this function owns the memory
    // NOLINTNEXTLINE(cppcoreguidelines-pro-type-const-cast)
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
  if (heap == nullptr) [[unlikely]] {
    return XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(buf), written, seed);
  }
  napi_get_value_string_utf8(env, str_val, heap, utf8_len + 1, &written);
  auto result = XXH3_128bits_withSeed(reinterpret_cast<const uint8_t *>(heap), written, seed);
  free(heap);
  return result;
}

#endif
