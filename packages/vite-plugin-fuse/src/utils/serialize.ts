/**
 * Serialisation and hashing helpers for cache key computation.
 * @internal
 */

import type { Hash } from "node:crypto";
import { createHash } from "node:crypto";
import type { FusedPackage } from "../core/FusedPackage";

/** Epoch offset for compact mtime encoding (Jan 1, 2010 UTC = 1262304000000). @internal */
const MTIME_EPOCH = 1262304000000;

/** Encodes an mtime (ms since Unix epoch) to a compact integer (ms since Jan 1 2010). @internal */
export function encodeMtime(mtimeMs: number): number {
  return Math.round(mtimeMs - MTIME_EPOCH);
}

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

/**
 * Computes the MD5 hash of a package's build-affecting configuration.
 * Hashes per-package config, resolved entry point, subpath entries,
 * and global Vite options in a single MD5 pass.
 * @internal
 */
export function computeConfigHash(pkg: FusedPackage): string {
  const hash = createHash("md5");
  hashValue(hash, pkg.config);
  hash.update("\0");
  hash.update(pkg.entryPoint);
  hash.update("\0");
  const si = pkg.subpathInfo;
  if (si) {
    const subs = si.subpaths;
    for (let i = 0, len = subs.length; i < len; ++i) {
      const sub = subs[i];
      hash.update(sub.specifier);
      hash.update(":");
      hash.update(sub.entryPoint);
      hash.update("\0");
    }
  }
  hash.update(pkg.owner.optionsHash);
  return hash.digest("hex");
}
