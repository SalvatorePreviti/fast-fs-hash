#ifndef _FAST_FS_HASH_RESOLUTION_CACHE_BINDING_H
#define _FAST_FS_HASH_RESOLUTION_CACHE_BINDING_H

#include "core/AddonData.h"
#include "napi-helpers.h"
#include "resolution-cache.h"

namespace fast_fs_hash {

  /**
   * resolutionsOpen(name) → External<ResolutionNamespace>
   *
   * The handle every call below takes, so a lookup passes a pointer rather than composing a key out of
   * the name each time. No finalizer on it: this env holds the namespace through {@link AddonData} and
   * releases it — with everything else it pinned — when the isolate is torn down. A JS object dropping
   * the handle therefore frees nothing early, which is the point: these entries exist to outlive the
   * isolate that computed them.
   */
  static Napi::Value bindResolutionsOpen(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "sharedResolutions: name must be a string")) {
      return {env, nullptr};
    }
    auto * addon = AddonData::get(env);
    if (addon == nullptr) {
      return env.Undefined();
    }
    const auto ns = ResolutionCache::open(info[0].As<Napi::String>().Utf8Value());
    addon->holdResolutions(ns);
    return Napi::External<ResolutionNamespace>::New(env, ns.get());
  }

  /** The namespace a handle points at, or `nullptr` — with a TypeError pending — when it is not one. */
  static ResolutionNamespace * resolutionsOf(const Napi::Env & env, const Napi::Value & value, const char * what) {
    if (!value.IsExternal()) {
      Napi::TypeError::New(env, what).ThrowAsJavaScriptException();
      return nullptr;
    }
    return value.As<Napi::External<ResolutionNamespace>>().Data();
  }

  /** resolutionsGet(handle, key) → string | undefined. See {@link ResolutionNamespace::get}. */
  static Napi::Value bindResolutionsGet(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * ns = resolutionsOf(env, info[0], "sharedResolutions.get: handle must come from sharedResolutions()");
    if ((ns == nullptr) || !fsh_require_string(env, info[1], "sharedResolutions.get: key must be a string")) {
      return {env, nullptr};
    }
    std::string url;
    if (!ns->get(info[1].As<Napi::String>().Utf8Value(), url)) {
      return env.Undefined();
    }
    return Napi::String::New(env, url);
  }

  /** resolutionsSet(handle, key, url, path) → void. See {@link ResolutionNamespace::set}. */
  static Napi::Value bindResolutionsSet(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * ns = resolutionsOf(env, info[0], "sharedResolutions.set: handle must come from sharedResolutions()");
    if (
      (ns == nullptr) || !fsh_require_string(env, info[1], "sharedResolutions.set: key must be a string") ||
      !fsh_require_string(env, info[2], "sharedResolutions.set: url must be a string") ||
      !fsh_require_string(env, info[3], "sharedResolutions.set: path must be a string")
    ) {
      return {env, nullptr};
    }
    ns->set(
      info[1].As<Napi::String>().Utf8Value(),
      info[2].As<Napi::String>().Utf8Value(),
      info[3].As<Napi::String>().Utf8Value()
    );
    return env.Undefined();
  }

  /** resolutionsClear(handle) → number, the count it dropped from THAT namespace. */
  static Napi::Value bindResolutionsClear(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    auto * ns = resolutionsOf(env, info[0], "sharedResolutions.clear: handle must come from sharedResolutions()");
    if (ns == nullptr) {
      return {env, nullptr};
    }
    return Napi::Number::New(env, static_cast<double>(ns->clear()));
  }

}  // namespace fast_fs_hash

#endif
