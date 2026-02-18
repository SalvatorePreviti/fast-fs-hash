/**
 * Serialisation and hashing helpers for cache key computation.
 * @internal
 */

/** Epoch offset for compact mtime encoding (Jan 1, 2010 UTC = 1262304000000). @internal */
const _MTIME_EPOCH = 1262304000000;

/** Encodes an mtime (ms since Unix epoch) to a compact integer (ms since Jan 1 2010). @internal */
export function _encodeMtime(mtimeMs: number): number {
  return Math.round(mtimeMs - _MTIME_EPOCH);
}

/**
 * Deterministic serialisation for cache hashing. Object keys are sorted;
 * functions and `undefined` are skipped; circular references produce `""`.
 * Strings and keys are JSON-quoted to prevent delimiter collisions.
 * @internal
 */
export function _stableStringify(value: unknown, seen?: Set<object>): string {
  if (value == null) {
    return "";
  }
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
      return String(value);
    case "function":
      return "";
    case "object":
      break;
    default:
      return String(value);
  }
  if (!seen) {
    seen = new Set();
  }
  if (seen.has(value)) {
    return "";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0, len = value.length; i < len; ++i) {
      if (i > 0) {
        out += ",";
      }
      out += _stableStringify(value[i], seen);
    }
    return `${out}]`;
  }
  const keys = Object.keys(value).sort();
  let out = "{";
  let first = true;
  for (let i = 0, len = keys.length; i < len; ++i) {
    const v = (value as Record<string, unknown>)[keys[i]];
    if (v === undefined || typeof v === "function") {
      continue;
    }
    if (!first) {
      out += ",";
    }
    first = false;
    out += JSON.stringify(keys[i]);
    out += ":";
    out += _stableStringify(v, seen);
  }
  return `${out}}`;
}
