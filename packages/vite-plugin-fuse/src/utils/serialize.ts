/**
 * Serialisation and hashing helpers for cache key computation.
 * @internal
 */

import type { Hash } from "node:crypto";

/**
 * Updates a hash with a deterministic serialisation of `value`.
 *
 * Object keys are sorted for deterministic ordering. `undefined` values
 * and functions are skipped. Circular references are handled (silently
 * ignored). Type-tag bytes prevent collisions between different JS types
 * that would otherwise produce the same byte sequence (e.g., the string
 * `"42"` vs. the number `42`).
 *
 * Streams directly into the `Hash` — no intermediate string is allocated.
 * @internal
 */
export function hashValue(hash: Hash, value: unknown): void {
  hashValueCore(hash, value, undefined);
}

function hashValueCore(hash: Hash, value: unknown, seen: Set<object> | undefined): void {
  if (value == null) {
    hash.update("\x01");
    return;
  }
  switch (typeof value) {
    case "string":
      hash.update("\x02");
      hash.update(value);
      hash.update("\x00");
      return;
    case "number":
      hash.update("\x03");
      hash.update(String(value));
      hash.update("\x00");
      return;
    case "boolean":
      hash.update(value ? "\x04" : "\x05");
      return;
    case "function":
      return;
    case "object":
      hash.update("\x06");
      if (value instanceof RegExp) {
        hash.update("RegExp:");
        hash.update(value.source);
        hash.update(":");
        hash.update(String(value.flags));
        hash.update("\x00");
        return;
      }
      if (typeof (value as { toJSON?: () => unknown }).toJSON === "function") {
        hash.update("toJSON:");
        const jsonValue = (value as { toJSON: () => unknown }).toJSON();
        if (jsonValue !== value) {
          hashValueCore(hash, jsonValue, seen);
        }
        return;
      }
      break;
    default:
      hash.update("\x06");
      hash.update(String(value));
      hash.update("\x00");
      return;
  }
  if (!seen) {
    seen = new Set();
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    hash.update("\x07");
    for (let i = 0, len = value.length; i < len; ++i) {
      hashValueCore(hash, value[i], seen);
    }
    hash.update("\x08");
  } else {
    hash.update("\x09");
    const keys = Object.keys(value).sort();
    for (let i = 0, len = keys.length; i < len; ++i) {
      const k = keys[i];
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined || typeof v === "function") {
        continue;
      }
      hash.update(k);
      hash.update("\x00");
      hashValueCore(hash, v, seen);
    }
    hash.update("\x0A");
  }
}
