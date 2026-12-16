#ifndef _FAST_FS_HASH_LEASE_BINDING_H
#define _FAST_FS_HASH_LEASE_BINDING_H

#include "core/napi-helpers.h"
#include "lease/lease-registry.h"

namespace fast_fs_hash {

  /** leaseClaim(key, ttlMs) → number (0 = lost, else the claim's token) */
  static Napi::Value bindLeaseClaim(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "lease: key must be a string")) {
      return {env, nullptr};
    }
    const double ttlMs = info[1].IsNumber() ? info[1].As<Napi::Number>().DoubleValue() : 0.0;
    // NaN and a non-positive TTL give 0: a token that records nothing
    const uint64_t ttlNs = fsh_u64_saturating(ttlMs * 1e6);
    const uint64_t token = LeaseRegistry::claim(info[0].As<Napi::String>().Utf8Value(), ttlNs);
    return Napi::Number::New(env, static_cast<double>(token));
  }

  /** leaseRelease(key, token) → void: drops the key only while `token`'s claim holds it */
  static Napi::Value bindLeaseRelease(const Napi::CallbackInfo & info) {
    const auto env = info.Env();
    if (!fsh_require_string(env, info[0], "lease: key must be a string")) {
      return {env, nullptr};
    }
    const double token = info[1].IsNumber() ? info[1].As<Napi::Number>().DoubleValue() : 0.0;
    LeaseRegistry::release(info[0].As<Napi::String>().Utf8Value(), fsh_u64_saturating(token));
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
