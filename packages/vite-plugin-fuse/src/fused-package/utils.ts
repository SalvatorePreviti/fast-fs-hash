/**
 * Internal helpers specific to {@link FusedPackage} and its build pipeline.
 * Shared helpers (used by both `fused-package/` and `vite-fuse/`) live in
 * `src/utils/` instead.
 * @internal
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { XxHash128Stream } from "fast-fs-hash";
import { envTruthy } from "../utils/env";

/** Virtual module prefix for bundle module IDs (writeOutFiles is false). @internal */
export const BUNDLE_VIRTUAL_PREFIX = "virtual:vite-fuse-bundle:";

/** Matches a valid ECMAScript `IdentifierName` (supports Unicode via `\p{ID_Start}` / `\p{ID_Continue}`). */
const identifierRe = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200C|\u200D)*$/u;

/**
 * Returns `true` if the string is a valid ECMAScript `IdentifierName`.
 * Used to filter export names that can safely appear in generated proxy modules.
 * @internal
 */
export function isIdentifier(name: string): boolean {
  return identifierRe.test(name);
}

/**
 * Extracts a human-readable message from an unknown error value.
 * Returns the `.message` property for `Error` instances, or `String(err)` otherwise.
 * @internal
 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Returns `true` if the current environment is a CI system.
 * Checks the `CI` environment variable (set by GitHub Actions, GitLab CI,
 * Travis, CircleCI, etc.) and `TEAMCITY_VERSION` (TeamCity).
 * @internal
 */
export function detectCI(): boolean {
  return envTruthy("CI") || process.env.TEAMCITY_VERSION !== undefined;
}

/**
 * Walks up from `root` to the git root (directory containing `.git`), collecting
 * `package.json` and `tsconfig*.json` files from every directory along the way.
 * These are added to the cache input-file list so any config change invalidates
 * the cache even when no bundled source files changed.
 * @internal
 */
export function collectConfigFiles(root: string): string[] {
  const result: string[] = [];
  let dir = root;
  for (;;) {
    const pkgJson = path.join(dir, "package.json");
    if (existsSync(pkgJson)) {
      result.push(pkgJson);
    }
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith("tsconfig") && entry.endsWith(".json")) {
          result.push(path.join(dir, entry));
        }
      }
    } catch {}
    if (existsSync(path.join(dir, ".git"))) {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return result;
}

/**
 * Collects existing entry point files into a watched-file set.
 * @internal
 */
export function collectWatchedFiles(entries: string[]): Set<string> {
  const files = new Set<string>();
  for (let i = 0, len = entries.length; i < len; ++i) {
    if (existsSync(entries[i])) {
      files.add(entries[i]);
    }
  }
  return files;
}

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
