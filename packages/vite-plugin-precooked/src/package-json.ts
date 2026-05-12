/**
 * Nearest-`package.json` reader with a per-run memo.
 *
 * Within one `buildBundle` pass several call sites consult the same
 * start file (subpaths expansion, the merge plugin's load handler);
 * without memoization that's 2-3× the disk reads + JSON parses.
 *
 * The cache is **per call to {@link createPackageJsonReader}**, NOT a
 * module-level global — vitest 4 keeps the plugin alive across watch
 * rebuilds, and a process-wide cache would silently serve stale reads
 * after a user edits a `package.json` mid-watch. Each `buildBundle`
 * invocation creates its own reader; the cache dies with it.
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface NearestPackageJson {
  dir: string;
  json: {
    exports?: unknown | undefined;
    main?: unknown | undefined;
    type?: unknown | undefined;
    name?: unknown | undefined;
  };
}

export type ReadNearestPackageJson = (startFile: string) => NearestPackageJson | undefined;

export function createPackageJsonReader(): ReadNearestPackageJson {
  const cache = new Map<string, NearestPackageJson | undefined>();
  return (startFile: string): NearestPackageJson | undefined => {
    const cached = cache.get(startFile);
    if (cached !== undefined || cache.has(startFile)) {
      return cached;
    }
    let dir = dirname(startFile);
    for (;;) {
      try {
        const raw = readFileSync(`${dir}/package.json`, "utf8");
        const result: NearestPackageJson = { dir, json: JSON.parse(raw) };
        cache.set(startFile, result);
        return result;
      } catch {
        // not here, walk up
      }
      const parent = dirname(dir);
      if (parent === dir) {
        cache.set(startFile, undefined);
        return undefined;
      }
      dir = parent;
    }
  };
}
