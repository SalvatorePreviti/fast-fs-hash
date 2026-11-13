import { readFileSync } from "node:fs";
import { dirname } from "node:path";

import { findNearestProjectFilesSync } from "fast-fs-hash";

import { toComparablePath } from "./path-utils.ts";

interface NearestPackageJson {
  dir: string;
  json: {
    exports?: unknown;
    main?: unknown;
    type?: unknown;
    name?: unknown;
    dependencies?: unknown;
    peerDependencies?: unknown;
    optionalDependencies?: unknown;
  };
}

export type ReadNearestPackageJson = (startFile: string) => NearestPackageJson | undefined;

/**
 * The package root a declared entry lives in, as a comparable path — the boundary that decides
 * what cherry-pick can serve, and therefore which modules get a slot on the merged surface.
 *
 * One function for both derivations on purpose. The merge plugin uses it to decide what to emit
 * and the plugin uses it to build its `load` filter; if those two ever disagreed, a module the
 * filter accepts would have no slot, and the deep import would silently load a second copy from
 * disk — the one failure cherry-pick exists to prevent.
 *
 * `undefined` for an entry that sits in no package: nothing can be cherry-picked out of it.
 */
export function entryPackageRoot(entryPath: string, read: ReadNearestPackageJson): string | undefined {
  const pkg = read(entryPath);
  return pkg === undefined ? undefined : toComparablePath(pkg.dir);
}

/**
 * Nearest-`package.json` reader, memoized per call — not module-global:
 * vitest keeps the plugin alive across watch rebuilds, so a cached read
 * would go stale after a user edits `package.json`.
 */
export function createPackageJsonReader(): ReadNearestPackageJson {
  const cache = new Map<string, NearestPackageJson | undefined>();
  return (startFile: string): NearestPackageJson | undefined => {
    const startDir = dirname(startFile);
    const cached = cache.get(startDir);
    if (cached !== undefined || cache.has(startDir)) {
      return cached;
    }
    // One native upward pass instead of an ENOENT-throwing readFileSync
    // per level — cheaper for deep entry files under `subpaths: true`.
    let result: NearestPackageJson | undefined;
    const pkgPath = findNearestProjectFilesSync(startDir).packageJson;
    if (pkgPath) {
      const dir = dirname(pkgPath);
      const dirCached = cache.get(dir);
      if (dirCached !== undefined || cache.has(dir)) {
        result = dirCached;
      } else {
        try {
          result = { dir, json: JSON.parse(readFileSync(pkgPath, "utf8")) };
        } catch {
          result = undefined;
        }
        cache.set(dir, result);
      }
    }
    cache.set(startDir, result);
    return result;
  };
}
