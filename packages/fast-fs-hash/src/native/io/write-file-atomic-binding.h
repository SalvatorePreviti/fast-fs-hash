#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_BINDING_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_BINDING_H

#include "core/napi-helpers.h"
#include "io/WriteFileAtomicWorker.h"

namespace fast_fs_hash {

  /**
   * Shared body of `writeFileAtomic` and `writeFileAtomicIfChanged`.
   *
   * `data` is a string (UTF-8), a Buffer or any typed array, or a bare ArrayBuffer. Copied here rather
   * than borrowed: the write runs on a pool thread, by which time JS is free to have mutated or dropped
   * the original.
   */
  static Napi::Value bindWriteFileAtomicImpl(const Napi::CallbackInfo & info, bool onlyIfChanged) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "writeFileAtomic: path must be a string")) {
      return {env, nullptr};
    }
    std::string data;
    if (info[1].IsString()) {
      data = info[1].As<Napi::String>().Utf8Value();
    } else if (info[1].IsTypedArray()) {
      const auto view = info[1].As<Napi::TypedArray>();
      const auto * bytes = static_cast<const char *>(view.ArrayBuffer().Data()) + view.ByteOffset();
      data.assign(bytes, view.ByteLength());
    } else if (info[1].IsDataView()) {
      const auto view = info[1].As<Napi::DataView>();
      data.assign(static_cast<const char *>(view.Data()), view.ByteLength());
    } else if (info[1].IsArrayBuffer()) {
      auto buffer = info[1].As<Napi::ArrayBuffer>();
      data.assign(static_cast<const char *>(buffer.Data()), buffer.ByteLength());
    } else {
      Napi::TypeError::New(env, "writeFileAtomic: data must be a string, a buffer or an ArrayBuffer")
        .ThrowAsJavaScriptException();
      return {env, nullptr};
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    auto * worker =
      new WriteFileAtomicWorker(env, deferred, info[0].As<Napi::String>().Utf8Value(), std::move(data), onlyIfChanged);
    worker->Queue();
    return deferred.Promise();
  }

  /** writeFileAtomic(path, data) → Promise&lt;FshWriteFileResult&gt; */
  static Napi::Value bindWriteFileAtomic(const Napi::CallbackInfo & info) {
    return bindWriteFileAtomicImpl(info, false);
  }

  /**
   * writeFileAtomicIfChanged(path, data) → Promise&lt;FshWriteFileResult&gt;
   *
   * The same write, skipped when the file already holds exactly these bytes — so its mtime survives,
   * which is what a watcher, a test runner and a reader's own reload gate all key on. The comparison
   * runs on the pool thread, so an unchanged file costs one trip and no JS string.
   */
  static Napi::Value bindWriteFileAtomicIfChanged(const Napi::CallbackInfo & info) {
    return bindWriteFileAtomicImpl(info, true);
  }

}  // namespace fast_fs_hash

#endif
