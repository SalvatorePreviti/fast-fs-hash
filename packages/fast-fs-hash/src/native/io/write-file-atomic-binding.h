/** napi bindings: writeFileAtomic{,Sync}(path, data, mode, newMode, onlyIfChanged, flush, makeFolders). */

#ifndef _FAST_FS_HASH_WRITE_FILE_ATOMIC_BINDING_H
#define _FAST_FS_HASH_WRITE_FILE_ATOMIC_BINDING_H

#include "core/napi-args.h"
#include "io/WriteFileAtomicWorker.h"

namespace fast_fs_hash {

  /** An optional mode into `mode`, left as it is when undefined. False with a TypeError pending. */
  static bool write_atomic_mode_(Napi::Env env, const Napi::Value & value, const char * refusal, int & mode) {
    if (value.IsUndefined()) {
      return true;
    }
    const double number = value.IsNumber() ? value.As<Napi::Number>().DoubleValue() : -1;
    if (!(number >= 0 && number <= 07777) || number != static_cast<int>(number)) [[unlikely]] {
      napi_throw_type_error(env, nullptr, refusal);
      return false;
    }
    mode = static_cast<int>(number);
    return true;
  }

  /** The arguments: `data` a string, its UTF-8 in `text`, or a view or an ArrayBuffer, its bytes borrowed. False with a
   *  TypeError pending. */
  static bool write_atomic_args_(
    const Napi::CallbackInfo & info, FshAtomicWrite & write, std::string & text, const char *& data, size_t & len
  ) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "writeFileAtomic: path must be a string")) [[unlikely]] {
      return false;
    }
    write.path = info[0].As<Napi::String>().Utf8Value();
    if (write.path.find('\0') != std::string::npos) [[unlikely]] {
      napi_throw_type_error(env, nullptr, "writeFileAtomic: path must not hold a NUL");
      return false;
    }
    if (info[1].IsString()) {
      text = info[1].As<Napi::String>().Utf8Value();
      data = text.data();
      len = text.size();
    } else if (info[1].IsTypedArray()) {
      const auto view = info[1].As<Napi::TypedArray>();
      data = static_cast<const char *>(view.ArrayBuffer().Data()) + view.ByteOffset();
      len = view.ByteLength();
    } else if (info[1].IsDataView()) {
      const auto view = info[1].As<Napi::DataView>();
      data = static_cast<const char *>(view.Data());
      len = view.ByteLength();
    } else if (info[1].IsArrayBuffer()) {
      auto buffer = info[1].As<Napi::ArrayBuffer>();
      data = static_cast<const char *>(buffer.Data());
      len = buffer.ByteLength();
    } else {
      napi_throw_type_error(env, nullptr, "writeFileAtomic: data must be a string, a buffer or an ArrayBuffer");
      return false;
    }
    if (
      !write_atomic_mode_(env, info[2], "writeFileAtomic: mode must be an integer from 0 to 0o7777", write.mode) ||
      !write_atomic_mode_(env, info[3], "writeFileAtomic: newMode must be an integer from 0 to 0o7777", write.newMode)
    ) [[unlikely]] {
      return false;
    }
    write.onlyIfChanged = info[4].IsUndefined() || arg_true_(info[4]);
    write.flush = info[5].IsUndefined() || arg_true_(info[5]);
    write.folders = info[6].IsUndefined() || arg_true_(info[6]);
    return !env.IsExceptionPending();
  }

  /** writeFileAtomicSync(path, data, mode, newMode, onlyIfChanged, flush, makeFolders) → boolean: whether it wrote */
  static Napi::Value bindWriteFileAtomicSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    FshAtomicWrite write;
    std::string text;
    const char * data = nullptr;
    size_t len = 0;
    if (!write_atomic_args_(info, write, text, data, len)) [[unlikely]] {
      return env.Undefined();
    }
    const int result = write.run(data, len);
    if (result < 0) [[unlikely]] {
      fsh_atomic_write_error(env, write, result).ThrowAsJavaScriptException();
      return env.Undefined();
    }
    return Napi::Boolean::New(env, result == 1);
  }

  /** writeFileAtomic(path, data, mode, newMode, onlyIfChanged, flush, makeFolders) → Promise of the same */
  static Napi::Value bindWriteFileAtomic(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    FshAtomicWrite write;
    std::string text;
    const char * data = nullptr;
    size_t len = 0;
    if (!write_atomic_args_(info, write, text, data, len)) [[unlikely]] {
      return env.Undefined();
    }
    if (len != 0 && data != text.data()) {
      text.assign(data, len);
    }
    const auto deferred = Napi::Promise::Deferred::New(env);
    (new WriteFileAtomicWorker(env, deferred, std::move(write), std::move(text)))->Queue();
    return deferred.Promise();
  }

}  // namespace fast_fs_hash

#endif
