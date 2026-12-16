#ifndef _FAST_FS_HASH_DIGEST_FUNCTIONS_H
#define _FAST_FS_HASH_DIGEST_FUNCTIONS_H

#include "core/napi-helpers.h"
#include "hash/StaticHashFilesWorker.h"
#include "hash/HashSequentialWorker.h"
#include "hash/HashFileWorker.h"

/**
 * xxHash128 standalone digest functions.
 *
 * All functions are stateless — they hash input and write the 16-byte digest
 * to a caller-provided output buffer. No class, no instances.
 *
 * Seed is always 0. outOffset is optional (defaults to 0 if omitted).
 *
 * File-hashing functions (encodedPathsDigestFilesParallelTo, digestFileTo) are async (Promise).
 */
namespace digest_functions {

  /**
   * Check that outOffset + 16 fits in out_len. If not, throw RangeError and return false.
   */
  static FSH_FORCE_INLINE bool checkOutputBounds(
    napi_env env, size_t outOffset, size_t out_len, const char * func_name
  ) {
    if (outOffset > out_len || out_len - outOffset < 16) [[unlikely]] {
      char msg[128];
      (void)snprintf(msg, sizeof(msg), "%s: outOffset + 16 exceeds output buffer size", func_name);
      Napi::RangeError::New(env, msg).ThrowAsJavaScriptException();
      return false;
    }
    return true;
  }

  /** digestBufferTo(buf, out, outOffset?) → out */
  static Napi::Value digestBufferTo(const Napi::CallbackInfo & info) {
    napi_env env = info.Env();
    uint8_t * buf_ptr = nullptr;
    size_t buf_len = 0;
    uint8_t * out_ptr = nullptr;
    size_t out_len = 0;
    size_t outOffset = 0;
    if (
      !fsh_get_bytes(env, info[0], "digestBufferTo: buf must be a Uint8Array", buf_ptr, buf_len) ||
      !fsh_get_bytes(env, info[1], "digestBufferTo: out must be a Uint8Array", out_ptr, out_len) ||
      !fsh_get_index(env, info[2], "digestBufferTo: outOffset must be an integer inside out", out_len, 0, outOffset) ||
      !checkOutputBounds(env, outOffset, out_len, "digestBufferTo")
    ) {
      return {env, nullptr};
    }
    XXH128_canonicalFromHash(
      reinterpret_cast<XXH128_canonical_t *>(out_ptr + outOffset), XXH3_128bits(buf_ptr, buf_len)
    );
    return info[1];
  }

  /** digestBufferRangeTo(buf, offset, length?, out, outOffset?) → out */
  static Napi::Value digestBufferRangeTo(const Napi::CallbackInfo & info) {
    napi_env env = info.Env();
    uint8_t * buf_ptr = nullptr;
    size_t buf_len = 0;
    uint8_t * out_ptr = nullptr;
    size_t out_len = 0;
    size_t offset = 0;
    size_t length = 0;
    size_t outOffset = 0;
    if (
      !fsh_get_bytes(env, info[0], "digestBufferRangeTo: buf must be a Uint8Array", buf_ptr, buf_len) ||
      !fsh_get_bytes(env, info[3], "digestBufferRangeTo: out must be a Uint8Array", out_ptr, out_len) ||
      !fsh_get_index(env, info[1], "digestBufferRangeTo: offset must be an integer inside buf", buf_len, 0, offset) ||
      !fsh_get_index(
        env,
        info[2],
        "digestBufferRangeTo: offset + length must lie inside buf",
        buf_len - offset,
        buf_len - offset,
        length
      ) ||
      !fsh_get_index(
        env, info[4], "digestBufferRangeTo: outOffset must be an integer inside out", out_len, 0, outOffset
      ) ||
      !checkOutputBounds(env, outOffset, out_len, "digestBufferRangeTo")
    ) {
      return {env, nullptr};
    }
    XXH128_canonicalFromHash(
      reinterpret_cast<XXH128_canonical_t *>(out_ptr + outOffset), XXH3_128bits(buf_ptr + offset, length)
    );
    return info[3];
  }

  /** digestStringTo(str, out, outOffset?) → out */
  static Napi::Value digestStringTo(const Napi::CallbackInfo & info) {
    napi_env env = info.Env();
    uint8_t * out_ptr = nullptr;
    size_t out_len = 0;
    size_t outOffset = 0;
    if (
      !fsh_require_string(env, info[0], "digestStringTo: str must be a string") ||
      !fsh_get_bytes(env, info[1], "digestStringTo: out must be a Uint8Array", out_ptr, out_len) ||
      !fsh_get_index(env, info[2], "digestStringTo: outOffset must be an integer inside out", out_len, 0, outOffset) ||
      !checkOutputBounds(env, outOffset, out_len, "digestStringTo")
    ) {
      return {env, nullptr};
    }
    XXH128_canonicalFromHash(
      reinterpret_cast<XXH128_canonical_t *>(out_ptr + outOffset), fast_hash_string(env, info[0], 0)
    );
    return info[1];
  }

  /** digestFileTo(path, out, outOffset?, throwOnError?) → Promise<out> */
  static Napi::Value digestFileTo(const Napi::CallbackInfo & info) {
    const auto env = info.Env();

    uint8_t * out_ptr = nullptr;
    size_t out_len = 0;
    size_t outOffset = 0;
    if (
      !fsh_require_string(env, info[0], "digestFileTo: path must be a string") ||
      !fsh_get_bytes(env, info[1], "digestFileTo: out must be a Uint8Array", out_ptr, out_len) ||
      !fsh_get_index(env, info[2], "digestFileTo: outOffset must be an integer inside out", out_len, 0, outOffset) ||
      !checkOutputBounds(env, outOffset, out_len, "digestFileTo")
    ) {
      return {env, nullptr};
    }
    const auto out = info[1].As<Napi::Uint8Array>();

    bool throw_on_error = true;
    if (info.Length() > 3) {
      napi_get_value_bool(env, info[3], &throw_on_error);
    }

    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new HashFileWorker(env, deferred, info[0].As<Napi::String>().Utf8Value(), throw_on_error);
    worker->setExternalOutput(outOffset, Napi::ObjectReference::New(out, 1));
    worker->Queue();
    return deferred.Promise();
  }

  /** encodedPathsDigestFilesParallelTo(pathsBuf, concurrency, output, outputOffset?, throwOnError?) → Promise */
  static Napi::Value encodedPathsDigestFilesParallelTo(const Napi::CallbackInfo & info) {
    const auto env = info.Env();

    uint8_t * paths_ptr = nullptr;
    size_t paths_len = 0;
    uint8_t * output_ptr = nullptr;
    size_t output_len = 0;
    size_t outputOffset = 0;
    if (
      !fsh_get_bytes(
        env, info[0], "encodedPathsDigestFilesParallelTo: pathsBuf must be a Uint8Array", paths_ptr, paths_len
      ) ||
      !fsh_get_bytes(
        env, info[2], "encodedPathsDigestFilesParallelTo: output must be a Uint8Array", output_ptr, output_len
      ) ||
      !fsh_get_index(
        env,
        info[3],
        "encodedPathsDigestFilesParallelTo: outputOffset must be an integer inside output",
        output_len,
        0,
        outputOffset
      )
    ) {
      return {env, nullptr};
    }

    const auto paths = info[0].As<Napi::Uint8Array>();
    const int concurrency = info[1].As<Napi::Number>().Int32Value();
    const auto output = info[2].As<Napi::Uint8Array>();

    bool throw_on_error = true;
    if (info.Length() > 4) {
      napi_get_value_bool(env, info[4], &throw_on_error);
    }

    const size_t available = output_len - outputOffset;

    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new StaticHashFilesWorker(env, deferred, concurrency, throw_on_error);
    worker->setPaths(Napi::ObjectReference::New(paths, 1), paths_ptr, paths_len);
    worker->setExternalOutput(outputOffset, available, Napi::ObjectReference::New(output, 1));
    worker->Queue();
    return deferred.Promise();
  }

  /** encodedPathsDigestFilesSequentialTo(pathsBuf, output, outputOffset?, throwOnError?) → Promise<output> */
  static Napi::Value encodedPathsDigestFilesSequentialTo(const Napi::CallbackInfo & info) {
    const auto env = info.Env();

    uint8_t * paths_ptr = nullptr;
    size_t paths_len = 0;
    uint8_t * output_ptr = nullptr;
    size_t output_len = 0;
    size_t outputOffset = 0;
    if (
      !fsh_get_bytes(
        env, info[0], "encodedPathsDigestFilesSequentialTo: pathsBuf must be a Uint8Array", paths_ptr, paths_len
      ) ||
      !fsh_get_bytes(
        env, info[1], "encodedPathsDigestFilesSequentialTo: output must be a Uint8Array", output_ptr, output_len
      ) ||
      !fsh_get_index(
        env,
        info[2],
        "encodedPathsDigestFilesSequentialTo: outputOffset must be an integer inside output",
        output_len,
        0,
        outputOffset
      )
    ) {
      return {env, nullptr};
    }

    const auto paths = info[0].As<Napi::Uint8Array>();
    const auto output = info[1].As<Napi::Uint8Array>();

    bool throw_on_error = true;
    if (info.Length() > 3) {
      napi_get_value_bool(env, info[3], &throw_on_error);
    }

    const size_t available = output_len - outputOffset;

    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new HashSequentialWorker(env, deferred, throw_on_error);
    worker->setPaths(Napi::ObjectReference::New(paths, 1), paths_ptr, paths_len);
    worker->setExternalOutput(outputOffset, available, Napi::ObjectReference::New(output, 1));
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace digest_functions

#endif
