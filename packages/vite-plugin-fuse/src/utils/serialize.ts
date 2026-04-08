/**
 * Serialisation helpers for cache key computation.
 * @internal
 */

import type { XxHash128Stream } from "fast-fs-hash";

/**
 * Updates a hasher with a deterministic serialisation of `value`.
 *
 * Object keys are sorted for deterministic ordering. `undefined` values
 * and functions are skipped. Circular references are handled (silently
 * ignored). Type-tag bytes prevent collisions between different JS types
 * that would otherwise produce the same byte sequence (e.g., the string
 * `"42"` vs. the number `42`).
 *
 * Streams directly into the hasher — no intermediate string is allocated.
 * @internal
 */
export function hashValue(hasher: XxHash128Stream, value: unknown): void {
  hashValueCore(hasher, value, undefined);
}

function hashValueCore(hasher: XxHash128Stream, value: unknown, seen: Set<object> | undefined): void {
  if (value == null) {
    hasher.addString("\x01");
    return;
  }
  switch (typeof value) {
    case "string":
      hasher.addString("\x02");
      hasher.addString(value);
      hasher.addString("\x00");
      return;
    case "number":
      hasher.addString("\x03");
      hasher.addString(String(value));
      hasher.addString("\x00");
      return;
    case "boolean":
      hasher.addString(value ? "\x04" : "\x05");
      return;
    case "function":
      return;
    case "object":
      hasher.addString("\x06");
      if (value instanceof RegExp) {
        hasher.addString("RegExp:");
        hasher.addString(value.source);
        hasher.addString(":");
        hasher.addString(String(value.flags));
        hasher.addString("\x00");
        return;
      }
      if (typeof (value as { toJSON?: () => unknown }).toJSON === "function") {
        hasher.addString("toJSON:");
        const jsonValue = (value as { toJSON: () => unknown }).toJSON();
        if (jsonValue !== value) {
          hashValueCore(hasher, jsonValue, seen);
        }
        return;
      }
      break;
    default:
      hasher.addString("\x06");
      hasher.addString(String(value));
      hasher.addString("\x00");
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
    hasher.addString("\x07");
    for (let i = 0, len = value.length; i < len; ++i) {
      hashValueCore(hasher, value[i], seen);
    }
    hasher.addString("\x08");
  } else {
    hasher.addString("\x09");
    const keys = Object.keys(value).sort();
    for (let i = 0, len = keys.length; i < len; ++i) {
      const k = keys[i];
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined || typeof v === "function") {
        continue;
      }
      hasher.addString(k);
      hasher.addString("\x00");
      hashValueCore(hasher, v, seen);
    }
    hasher.addString("\x0A");
  }
}
