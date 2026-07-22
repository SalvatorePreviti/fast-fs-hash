import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { findNearestProjectFilesSync } from "fast-fs-hash";

interface NearestPackageJson {
  dir: string;
  json: {
    exports?: unknown | undefined;
    main?: unknown | undefined;
    type?: unknown | undefined;
    name?: unknown | undefined;
  };
}

export type ReadNearestPackageJson = (startFile: string) => NearestPackageJson | undefined;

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
