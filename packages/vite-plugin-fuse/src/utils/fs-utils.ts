/**
 * Filesystem and path utility helpers.
 * @module
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-fuse");

/** Base path for resolving relative outDir values. */
const RELATIVE_CACHE_BASE = path.join("node_modules", ".cache");

/**
 * Resolves a directory path from a custom value or falls back to the default.
 * @internal
 */
export function resolveDirectory(root: string, custom: string | undefined): string {
  if (custom == null) {
    return path.join(root, DEFAULT_CACHE_SUBDIR);
  }
  if (path.isAbsolute(custom)) {
    return custom;
  }
  // Relative paths resolve from node_modules/.cache/
  return path.join(root, RELATIVE_CACHE_BASE, custom);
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
