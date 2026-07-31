#ifndef _FAST_FS_HASH_THROTTLE_BINDING_H
#define _FAST_FS_HASH_THROTTLE_BINDING_H

#include "napi-helpers.h"
#include "throttle-registry.h"

namespace fast_fs_hash {

  /** throttleClaim(key, ttlMs) → boolean (true = caller owns the run) */
  static Napi::Value bindThrottleClaim(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (!fsh_require_string(env, info[0], "throttle: key must be a string")) {
      return Napi::Value(env, nullptr);
    }
    double ttlMs = info[1].IsNumber() ? info[1].As<Napi::Number>().DoubleValue() : 0.0;
    if (!(ttlMs > 0)) {  // NaN-safe: a non-positive TTL claims nothing
      return Napi::Boolean::New(env, true);
    }
    // Clamp before scaling to ns, or `now + ttl` wraps u64 (max ~1.8e19 ns).
    // 1e12 ms is ~31,700 years — far past any real TTL, and leaves headroom
    // for uv_hrtime's uptime component.
    constexpr double MAX_TTL_MS = 1e12;
    if (ttlMs > MAX_TTL_MS) {
      ttlMs = MAX_TTL_MS;
    }
    const auto ttlNs = static_cast<uint64_t>(ttlMs * 1e6);
    return Napi::Boolean::New(env, ThrottleRegistry::claim(info[0].As<Napi::String>().Utf8Value(), ttlNs));
  }

  /** throttleRelease(key) → void */
  static Napi::Value bindThrottleRelease(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (!fsh_require_string(env, info[0], "throttle: key must be a string")) {
      return Napi::Value(env, nullptr);
    }
    ThrottleRegistry::release(info[0].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }

  /** throttleSize() → number */
  static Napi::Value bindThrottleSize(const Napi::CallbackInfo & info) {
    return Napi::Number::New(info.Env(), static_cast<double>(ThrottleRegistry::size()));
  }

  /** throttleClear() → void */
  static Napi::Value bindThrottleClear(const Napi::CallbackInfo & info) {
    ThrottleRegistry::clear();
    return info.Env().Undefined();
  }

}  // namespace fast_fs_hash

#endif
