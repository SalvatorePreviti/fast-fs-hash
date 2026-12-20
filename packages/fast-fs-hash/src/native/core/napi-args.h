/** napi-args.h — readers of a binding's arguments, as the JS wrappers prepare them. */

#ifndef _FAST_FS_HASH_NAPI_ARGS_H
#define _FAST_FS_HASH_NAPI_ARGS_H

#include "core/napi-helpers.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace fast_fs_hash {

  /** The room to reserve for what an array of `length` gives: the length of one with holes counts no items, so it must
   *  size no allocation. */
  static FSH_FORCE_INLINE size_t arg_room_(uint32_t length) noexcept {
    return std::min<uint32_t>(length, uint32_t{1} << 20);
  }

  /** Whether JS takes `value` for true; false while an exception is pending, as of an array's getter read before it. */
  static FSH_FORCE_INLINE bool arg_true_(const Napi::Value & value) {
    napi_value truth;
    bool is = false;
    return napi_coerce_to_bool(value.Env(), value, &truth) == napi_ok &&
      napi_get_value_bool(value.Env(), truth, &is) == napi_ok && is;
  }

  /** Read a JS string array into a vector (non-strings skipped). */
  static std::vector<std::string> arg_string_array_(Napi::Value value) {
    std::vector<std::string> out;
    if (!value.IsArray()) {
      return out;
    }
    const auto arr = value.As<Napi::Array>();
    const uint32_t n = arr.Length();
    out.reserve(arg_room_(n));
    for (uint32_t i = 0; i < n; ++i) {
      const Napi::Value item = arr.Get(i);
      if (item.IsEmpty()) [[unlikely]] {
        break;  // its getter threw: the binding stops on that
      }
      if (item.IsString()) {
        out.push_back(item.As<Napi::String>().Utf8Value());
      }
    }
    return out;
  }

  /** Read the `dir` arg as a single string or an array of strings into a roots vector. */
  static std::vector<std::string> arg_dirs_(Napi::Value value) {
    if (value.IsString()) {
      std::vector<std::string> out;
      out.push_back(value.As<Napi::String>().Utf8Value());
      return out;
    }
    return arg_string_array_(value);  // array (or empty for anything else)
  }

  static FSH_FORCE_INLINE uint64_t arg_max_(Napi::Value value) {
    return value.IsNumber() ? fsh_u64_saturating(value.As<Napi::Number>().DoubleValue()) : 0;
  }

  static FSH_FORCE_INLINE bool arg_bool_(const Napi::CallbackInfo & info, size_t i) {
    return info.Length() > i && arg_true_(info[i]);
  }

  /** countFilesSync(dir, globs[], exts[], max, recursive, onlyFiles, skipHidden, excludeGlobs[]) → number */

}  // namespace fast_fs_hash

#endif
