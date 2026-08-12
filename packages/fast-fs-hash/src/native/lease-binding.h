#ifndef _FAST_FS_HASH_LEASE_BINDING_H
#define _FAST_FS_HASH_LEASE_BINDING_H

#include "napi-helpers.h"
#include "lease-registry.h"

namespace fast_fs_hash {

  /** leaseClaim(key, ttlMs) → boolean (true = caller owns the run) */
  static Napi::Value bindLeaseClaim(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (!fsh_require_string(env, info[0], "lease: key must be a string")) {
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
    return Napi::Boolean::New(env, LeaseRegistry::claim(info[0].As<Napi::String>().Utf8Value(), ttlNs));
  }

  /** leaseRelease(key) → void */
  static Napi::Value bindLeaseRelease(const Napi::CallbackInfo & info) {
    auto env = info.Env();
    if (!fsh_require_string(env, info[0], "lease: key must be a string")) {
      return Napi::Value(env, nullptr);
    }
    LeaseRegistry::release(info[0].As<Napi::String>().Utf8Value());
    return env.Undefined();
  }

  /** leaseSize() → number */
  static Napi::Value bindLeaseSize(const Napi::CallbackInfo & info) {
    return Napi::Number::New(info.Env(), static_cast<double>(LeaseRegistry::size()));
  }

  /** leaseClear() → void */
  static Napi::Value bindLeaseClear(const Napi::CallbackInfo & info) {
    LeaseRegistry::clear();
    return info.Env().Undefined();
  }

}  // namespace fast_fs_hash

#endif
