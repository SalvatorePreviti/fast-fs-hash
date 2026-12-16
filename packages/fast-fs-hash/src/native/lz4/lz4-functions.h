#ifndef _FAST_FS_HASH_LZ4_FUNCTIONS_H
#define _FAST_FS_HASH_LZ4_FUNCTIONS_H

#include "core/includes.h"
#include "core/AddonWorker.h"
#include "lz4/Lz4CompressFileWorker.h"
#include "lz4/Lz4DecompressAndWriteWorker.h"
#include "core/napi-helpers.h"
#include <lz4.h>

#include <utility>

/**
 * LZ4 block compression/decompression for Node.js buffers.
 *
 * All functions validate buffer bounds before calling LZ4.
 * Sync functions run on the JS thread. Async functions run on the pool thread.
 */
namespace lz4_functions {

  static constexpr size_t LZ4_MAX_DECOMPRESS = 256U * 1024 * 1024;

  /** (ptr, len) of a byte-array arg, narrowed by its optional offset and length args (-1: none). */
  static FSH_FORCE_INLINE bool resolveRange(
    napi_env env,
    const Napi::CallbackInfo & info,
    int argIdx,
    int offArg,
    int lenArg,
    const uint8_t *& ptr,
    size_t & len
  ) {
    uint8_t * buf = nullptr;
    size_t bufLen = 0;
    size_t offset = 0;
    if (
      !fsh_get_bytes(env, info[argIdx], "lz4: input must be a Uint8Array", buf, bufLen) ||
      (offArg >= 0 &&
       !fsh_get_index(env, info[offArg], "lz4: offset must be an integer inside input", bufLen, 0, offset)) ||
      (lenArg >= 0 &&
       !fsh_get_index(
         env, info[lenArg], "lz4: offset + length must lie inside input", bufLen - offset, bufLen - offset, len
       ))
    ) {
      return false;
    }
    if (lenArg < 0) {
      len = bufLen - offset;
    }
    ptr = buf + offset;
    return true;
  }

  /** (ptr, available) of a byte-array output arg past its optional offset arg (-1: none). */
  static FSH_FORCE_INLINE bool resolveOutput(
    napi_env env, const Napi::CallbackInfo & info, int argIdx, int offArg, uint8_t *& ptr, size_t & available
  ) {
    uint8_t * buf = nullptr;
    size_t bufLen = 0;
    size_t offset = 0;
    if (
      !fsh_get_bytes(env, info[argIdx], "lz4: output must be a Uint8Array", buf, bufLen) ||
      (offArg >= 0 &&
       !fsh_get_index(env, info[offArg], "lz4: outputOffset must be an integer inside output", bufLen, 0, offset))
    ) {
      return false;
    }
    ptr = buf + offset;
    available = bufLen - offset;
    return true;
  }

  /** lz4CompressBlock(input, offset?, length?) → Buffer */
  static Napi::Value lz4CompressBlock(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const uint8_t * src;
    size_t srcLen;
    if (!resolveRange(env, info, 0, 1, 2, src, srcLen)) {
      return {env, nullptr};
    }

    if (srcLen == 0) {
      // N-API hands every value out as Napi::Value: the handle is the whole value
      // NOLINTNEXTLINE(cppcoreguidelines-slicing)
      return Napi::Buffer<uint8_t>::New(env, 0);
    }
    if (srcLen > static_cast<size_t>(LZ4_MAX_INPUT_SIZE)) [[unlikely]] {
      Napi::RangeError::New(env, "lz4CompressBlock: input exceeds LZ4_MAX_INPUT_SIZE").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    const int srcSize = static_cast<int>(srcLen);
    const int maxDst = LZ4_compressBound(srcSize);
    auto * tmp = static_cast<uint8_t *>(malloc(static_cast<size_t>(maxDst)));
    if (tmp == nullptr) [[unlikely]] {
      Napi::Error::New(env, "lz4CompressBlock: out of memory").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    const int compressedSize =
      LZ4_compress_default(reinterpret_cast<const char *>(src), reinterpret_cast<char *>(tmp), srcSize, maxDst);

    if (compressedSize <= 0) [[unlikely]] {
      free(tmp);
      Napi::Error::New(env, "lz4CompressBlock: compression failed").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    // Shrink to the compressed size so the JS Buffer doesn't retain the full
    // compressBound allocation (can be ~srcSize of slack for compressible input).
    if (auto * shrunk = static_cast<uint8_t *>(realloc(tmp, static_cast<size_t>(compressedSize)))) {
      tmp = shrunk;
    }
    auto result =
      Napi::Buffer<uint8_t>::New(env, tmp, static_cast<size_t>(compressedSize), [](Napi::Env, uint8_t * owned) {
        free(owned);
      });
    // N-API hands every value out as Napi::Value: the handle is the whole value
    // NOLINTNEXTLINE(cppcoreguidelines-slicing)
    return result;
  }

  /** lz4CompressBlockTo(input, output, outputOffset?, inputOffset?, inputLength?) → bytes written */
  static Napi::Value lz4CompressBlockTo(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const uint8_t * src;
    size_t srcLen;
    if (!resolveRange(env, info, 0, 3, 4, src, srcLen)) {
      return {env, nullptr};
    }

    uint8_t * dst;
    size_t dstAvail;
    if (!resolveOutput(env, info, 1, 2, dst, dstAvail)) {
      return {env, nullptr};
    }

    if (srcLen == 0) {
      return Napi::Number::New(env, 0);
    }
    if (srcLen > static_cast<size_t>(LZ4_MAX_INPUT_SIZE)) [[unlikely]] {
      Napi::RangeError::New(env, "lz4CompressBlockTo: input exceeds LZ4_MAX_INPUT_SIZE").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    const int compressedSize = LZ4_compress_default(
      reinterpret_cast<const char *>(src),
      reinterpret_cast<char *>(dst),
      static_cast<int>(srcLen),
      static_cast<int>(dstAvail)
    );

    if (compressedSize <= 0) [[unlikely]] {
      Napi::Error::New(env, "lz4CompressBlockTo: output buffer too small or compression failed")
        .ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    return Napi::Number::New(env, compressedSize);
  }

  /** lz4DecompressBlock(input, uncompressedSize, inputOffset?, inputLength?) → Buffer */
  static Napi::Value lz4DecompressBlock(const Napi::CallbackInfo & info) {
    const auto env = info.Env();

    size_t uncompSize = 0;
    if (!fsh_get_index(
          env, info[1], "lz4: uncompressedSize must be an integer up to 256 MiB", LZ4_MAX_DECOMPRESS, 0, uncompSize
        )) {
      return {env, nullptr};
    }

    const uint8_t * src;
    size_t srcLen;
    if (!resolveRange(env, info, 0, 2, 3, src, srcLen)) {
      return {env, nullptr};
    }

    if (uncompSize == 0) {
      // N-API hands every value out as Napi::Value: the handle is the whole value
      // NOLINTNEXTLINE(cppcoreguidelines-slicing)
      return Napi::Buffer<uint8_t>::New(env, 0);
    }
    if (srcLen > static_cast<size_t>(INT32_MAX)) [[unlikely]] {
      Napi::RangeError::New(env, "lz4DecompressBlock: input exceeds 2 GiB").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    auto outBuf = Napi::Buffer<uint8_t>::New(env, uncompSize);

    const int decompressed = LZ4_decompress_safe(
      reinterpret_cast<const char *>(src),
      reinterpret_cast<char *>(outBuf.Data()),
      static_cast<int>(srcLen),
      static_cast<int>(uncompSize)
    );

    if (decompressed < 0 || static_cast<uint32_t>(decompressed) != uncompSize) [[unlikely]] {
      Napi::Error::New(env, "lz4DecompressBlock: decompression failed").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    // N-API hands every value out as Napi::Value: the handle is the whole value
    // NOLINTNEXTLINE(cppcoreguidelines-slicing)
    return outBuf;
  }

  /** lz4DecompressBlockTo(input, uncompressedSize, output, outputOffset?, inputOffset?, inputLength?) → bytes written
   */
  static Napi::Value lz4DecompressBlockTo(const Napi::CallbackInfo & info) {
    const auto env = info.Env();

    size_t uncompSize = 0;
    if (!fsh_get_index(
          env, info[1], "lz4: uncompressedSize must be an integer up to 256 MiB", LZ4_MAX_DECOMPRESS, 0, uncompSize
        )) {
      return {env, nullptr};
    }

    const uint8_t * src;
    size_t srcLen;
    if (!resolveRange(env, info, 0, 4, 5, src, srcLen)) {
      return {env, nullptr};
    }

    uint8_t * dst;
    size_t dstAvail;
    if (!resolveOutput(env, info, 2, 3, dst, dstAvail)) {
      return {env, nullptr};
    }

    if (uncompSize == 0) {
      return Napi::Number::New(env, 0);
    }
    if (uncompSize > dstAvail) [[unlikely]] {
      Napi::RangeError::New(env, "lz4DecompressBlockTo: uncompressedSize exceeds output space")
        .ThrowAsJavaScriptException();
      return {env, nullptr};
    }
    if (srcLen > static_cast<size_t>(INT32_MAX)) [[unlikely]] {
      Napi::RangeError::New(env, "lz4DecompressBlockTo: input exceeds 2 GiB").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    const int decompressed = LZ4_decompress_safe(
      reinterpret_cast<const char *>(src),
      reinterpret_cast<char *>(dst),
      static_cast<int>(srcLen),
      static_cast<int>(uncompSize)
    );

    if (decompressed < 0 || static_cast<uint32_t>(decompressed) != uncompSize) [[unlikely]] {
      Napi::Error::New(env, "lz4DecompressBlockTo: decompression failed").ThrowAsJavaScriptException();
      return {env, nullptr};
    }

    return Napi::Number::New(env, decompressed);
  }

  /** lz4CompressBound(inputSize) → max compressed size */
  static Napi::Value lz4CompressBound(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    size_t inputSize = 0;
    if (!fsh_get_index(
          env, info[0], "lz4CompressBound: inputSize must be a non-negative integer", SIZE_MAX, 0, inputSize
        )) {
      return {env, nullptr};
    }
    if (inputSize > static_cast<size_t>(LZ4_MAX_INPUT_SIZE)) [[unlikely]] {
      return Napi::Number::New(env, 0);
    }
    return Napi::Number::New(env, LZ4_compressBound(static_cast<int>(inputSize)));
  }

  class Lz4CompressWorker final : public fast_fs_hash::AddonWorker {
   public:
    Lz4CompressWorker(
      Napi::Env env, Napi::Promise::Deferred deferred, Napi::ObjectReference inputRef, const uint8_t * data, size_t len
    ) :
      AddonWorker(env, deferred), inputRef_(std::move(inputRef)), data_(data), len_(len) {}

    // Frees outBuf_ if it was never handed to a JS Buffer — e.g. env teardown
    // deletes the worker after signal() but before OnOK drains. OnOK nulls
    // outBuf_ on the success path, so this never double-frees.
    ~Lz4CompressWorker() override {
      if (this->outBuf_ != nullptr) {
        free(this->outBuf_);
      }
    }

   protected:
    void Execute() override {
      if (this->len_ == 0) {
        this->signal();
        return;
      }
      if (this->len_ > static_cast<size_t>(LZ4_MAX_INPUT_SIZE)) {
        this->signal("lz4CompressBlockAsync: input exceeds LZ4_MAX_INPUT_SIZE");
        return;
      }
      fast_fs_hash::ThreadPool::long_bytes(this->len_);
      const int srcSize = static_cast<int>(this->len_);
      const int maxDst = LZ4_compressBound(srcSize);
      this->outBuf_ = static_cast<uint8_t *>(malloc(static_cast<size_t>(maxDst)));
      if (this->outBuf_ == nullptr) [[unlikely]] {
        this->signal("lz4CompressBlockAsync: out of memory");
        return;
      }
      this->outLen_ = LZ4_compress_default(
        reinterpret_cast<const char *>(this->data_), reinterpret_cast<char *>(this->outBuf_), srcSize, maxDst
      );
      if (this->outLen_ <= 0) [[unlikely]] {
        free(this->outBuf_);
        this->outBuf_ = nullptr;
        this->signal("lz4CompressBlockAsync: compression failed");
        return;
      }
      this->signal();
    }

    void OnOK() override {
      const auto env = Napi::Env(this->env);
      const Napi::HandleScope scope(env);
      if ((this->outBuf_ != nullptr) && this->outLen_ > 0) {
        // Transfer ownership to the JS Buffer: null outBuf_ first so ~worker
        // doesn't double-free the block the finalizer now owns.
        uint8_t * buf = this->outBuf_;
        this->outBuf_ = nullptr;
        // Shrink off the compressBound slack so the Buffer doesn't retain it.
        if (auto * shrunk = static_cast<uint8_t *>(realloc(buf, static_cast<size_t>(this->outLen_)))) {
          buf = shrunk;
        }
        this->deferred.Resolve(
          Napi::Buffer<uint8_t>::New(env, buf, static_cast<size_t>(this->outLen_), [](Napi::Env, uint8_t * owned) {
            free(owned);
          })
        );
      } else {
        this->deferred.Resolve(Napi::Buffer<uint8_t>::New(env, 0));
      }
    }

   private:
    Napi::ObjectReference inputRef_;
    const uint8_t * data_;
    size_t len_;
    uint8_t * outBuf_ = nullptr;
    int outLen_ = 0;
  };

  class Lz4DecompressWorker final : public fast_fs_hash::AddonWorker {
   public:
    Lz4DecompressWorker(
      Napi::Env env,
      Napi::Promise::Deferred deferred,
      Napi::ObjectReference inputRef,
      const uint8_t * data,
      size_t len,
      uint32_t uncompSize
    ) :
      AddonWorker(env, deferred), inputRef_(std::move(inputRef)), data_(data), len_(len), uncompSize_(uncompSize) {}

    // Frees outBuf_ if teardown deletes the worker after signal() but before
    // OnOK drains. OnOK nulls outBuf_ on success, so this never double-frees.
    ~Lz4DecompressWorker() override {
      if (this->outBuf_ != nullptr) {
        free(this->outBuf_);
      }
    }

   protected:
    void Execute() override {
      if (this->uncompSize_ == 0) {
        this->signal();
        return;
      }
      if (this->len_ > static_cast<size_t>(INT32_MAX) || this->uncompSize_ > static_cast<uint32_t>(INT32_MAX))
        [[unlikely]] {
        this->signal("lz4DecompressBlockAsync: size exceeds INT_MAX");
        return;
      }
      fast_fs_hash::ThreadPool::long_bytes(this->uncompSize_);
      this->outBuf_ = static_cast<uint8_t *>(malloc(this->uncompSize_));
      if (this->outBuf_ == nullptr) [[unlikely]] {
        this->signal("lz4DecompressBlockAsync: out of memory");
        return;
      }
      const int result = LZ4_decompress_safe(
        reinterpret_cast<const char *>(this->data_),
        reinterpret_cast<char *>(this->outBuf_),
        static_cast<int>(this->len_),
        static_cast<int>(this->uncompSize_)
      );
      if (result < 0 || std::cmp_not_equal(result, this->uncompSize_)) [[unlikely]] {
        free(this->outBuf_);
        this->outBuf_ = nullptr;
        this->signal("lz4DecompressBlockAsync: decompression failed");
        return;
      }
      this->signal();
    }

    void OnOK() override {
      const auto env = Napi::Env(this->env);
      const Napi::HandleScope scope(env);
      if (this->outBuf_ != nullptr) {
        // Transfer ownership to the JS Buffer: null outBuf_ first so ~worker
        // doesn't double-free the block the finalizer now owns.
        uint8_t * buf = this->outBuf_;
        this->outBuf_ = nullptr;
        this->deferred.Resolve(Napi::Buffer<uint8_t>::New(env, buf, this->uncompSize_, [](Napi::Env, uint8_t * owned) {
          free(owned);
        }));
      } else {
        this->deferred.Resolve(Napi::Buffer<uint8_t>::New(env, 0));
      }
    }

   private:
    Napi::ObjectReference inputRef_;
    const uint8_t * data_;
    size_t len_;
    uint32_t uncompSize_;
    uint8_t * outBuf_ = nullptr;
  };

  /** lz4CompressBlockAsync(input, offset?, length?) → Promise<Buffer> */
  static Napi::Value lz4CompressBlockAsync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto input = info[0].As<Napi::Uint8Array>();

    const uint8_t * src;
    size_t srcLen;
    if (!resolveRange(env, info, 0, 1, 2, src, srcLen)) {
      return {env, nullptr};
    }

    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new Lz4CompressWorker(env, deferred, Napi::ObjectReference::New(input, 1), src, srcLen);
    worker->Queue();
    return deferred.Promise();
  }

  /** lz4DecompressBlockAsync(input, uncompressedSize, offset?, length?) → Promise<Buffer> */
  static Napi::Value lz4DecompressBlockAsync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    const auto input = info[0].As<Napi::Uint8Array>();

    size_t uncompSize = 0;
    if (!fsh_get_index(
          env, info[1], "lz4: uncompressedSize must be an integer up to 256 MiB", LZ4_MAX_DECOMPRESS, 0, uncompSize
        )) {
      return {env, nullptr};
    }

    const uint8_t * src;
    size_t srcLen;
    if (!resolveRange(env, info, 0, 2, 3, src, srcLen)) {
      return {env, nullptr};
    }

    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker =
      new Lz4DecompressWorker(env, deferred, Napi::ObjectReference::New(input, 1), src, srcLen, uncompSize);
    worker->Queue();
    return deferred.Promise();
  }

  /** lz4CompressFile(path) → Promise<{ data: Buffer, uncompressedSize: number }> */
  static Napi::Value lz4CompressFile(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "lz4CompressFile: path must be a string")) {
      return {env, nullptr};
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new fast_fs_hash::Lz4CompressFileWorker(env, deferred, info[0].As<Napi::String>().Utf8Value());
    worker->Queue();
    return deferred.Promise();
  }

  /** lz4DecompressAndWrite(compressedData, uncompressedSize, path) → Promise<true> */
  static Napi::Value lz4DecompressAndWrite(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    uint8_t * inputPtr = nullptr;
    size_t inputLen = 0;
    if (
      !fsh_get_bytes(env, info[0], "lz4DecompressAndWrite: compressedData must be a Uint8Array", inputPtr, inputLen) ||
      !fsh_require_string(env, info[2], "lz4DecompressAndWrite: path must be a string")
    ) {
      return {env, nullptr};
    }
    const auto input = info[0].As<Napi::Uint8Array>();

    size_t uncompSize = 0;  // capped at 256 MiB: it bounds the worker's malloc
    if (!fsh_get_index(
          env, info[1], "lz4: uncompressedSize must be an integer up to 256 MiB", LZ4_MAX_DECOMPRESS, 0, uncompSize
        )) {
      return {env, nullptr};
    }

    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker = new fast_fs_hash::Lz4DecompressAndWriteWorker(
      env,
      deferred,
      info[2].As<Napi::String>().Utf8Value(),
      inputPtr,
      inputLen,
      uncompSize,
      Napi::ObjectReference::New(input, 1)
    );
    worker->Queue();
    return deferred.Promise();
  }

}  // namespace lz4_functions

#endif
