#ifndef _FAST_FS_HASH_SOURCE_TEXT_BINDING_H
#define _FAST_FS_HASH_SOURCE_TEXT_BINDING_H

#include "core/AddonData.h"
#include "napi-helpers.h"
#include "source-text-cache.h"

namespace fast_fs_hash {

  /**
   * sourceTextSync(path, minBytes?, minAgeMs?) → string | undefined
   *
   * The file's text as an EXTERNAL string: V8 reads the characters straight out of the process-wide
   * buffer instead of copying them into this isolate's heap, so N workers loading the same artifact hold
   * one copy between them rather than N. `undefined` when the file is missing or unreadable — the caller
   * simply reads it itself.
   *
   * `minBytes` and `minAgeMs` are the two guards a general-purpose caller wants; both mean "not worth
   * sharing, read it yourself" rather than an error. See {@link SourceTextCache::open}.
   *
   * Deliberately passes NO finalizer: node's would fire against an already-destroyed env at isolate
   * teardown. The buffer is pinned to this env instead — see {@link AddonData::heldSourceText}.
   *
   * V8 may still copy (a short string is not worth externalizing), which is correct either way. Nothing
   * here reports external memory: the bytes are shared, so charging every isolate the full size would
   * inflate each one's growth heuristic by the number of sharers.
   */
  static Napi::Value bindSourceTextSync(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "sourceTextSync: path must be a string")) {
      return {env, nullptr};
    }
    auto * addon = AddonData::get(env);
    if (addon == nullptr) {
      return env.Undefined();
    }
    // NaN and a negative guard are off; Infinity, or one past the range, never shares
    const uint64_t minBytes = info[1].IsNumber() ? fsh_u64_saturating(info[1].As<Napi::Number>().DoubleValue()) : 0;
    const double minAgeMs = info[2].IsNumber() ? info[2].As<Napi::Number>().DoubleValue() : 0.0;
    const auto text = SourceTextCache::open(
      info[0].As<Napi::String>().Utf8Value().c_str(),
      minBytes,
      // the tick rate divides by 1000 exactly on every platform
      // NOLINTNEXTLINE(bugprone-integer-division)
      fsh_u64_saturating(minAgeMs * static_cast<double>(FSH_STAMP_TICKS_PER_SEC / 1000))
    );
    if (!text) {
      return env.Undefined();
    }

    napi_value out = nullptr;
    bool copied = false;
    const napi_status st = text->isLatin1()
      ? node_api_create_external_string_latin1(env, text->latin1.ptr, text->length, nullptr, nullptr, &out, &copied)
      : node_api_create_external_string_utf16(env, text->utf16.ptr, text->length, nullptr, nullptr, &out, &copied);

    if (st != napi_ok) [[unlikely]] {
      return env.Undefined();
    }
    // Only when V8 kept the pointer; a copied string owns its characters and pinning would just retain
    // a buffer nothing reads.
    if (!copied) {
      addon->holdSourceText(text);
    }
    return {env, out};
  }

}  // namespace fast_fs_hash

#endif
