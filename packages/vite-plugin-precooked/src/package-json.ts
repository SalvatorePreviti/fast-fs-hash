import { readFileSync } from "node:fs";
import { dirname } from "node:path";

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
 * Nearest-`package.json` reader memoized per call (not module-global —
 * vitest keeps the plugin alive across watch rebuilds, and a stale
 * read after a user edits `package.json` would be wrong). Cache is
 * keyed by directory and backfilled on each walk so adjacent files
 * share results; sibling packages share negative results for ancestors.
 */
export function createPackageJsonReader(): ReadNearestPackageJson {
  const cache = new Map<string, NearestPackageJson | undefined>();
  return (startFile: string): NearestPackageJson | undefined => {
    const startDir = dirname(startFile);
    const cached = cache.get(startDir);
    if (cached !== undefined || cache.has(startDir)) {
      return cached;
    }
    const visited: string[] = [startDir];
    let dir = startDir;
    let result: NearestPackageJson | undefined;
    for (;;) {
      // A cached directory terminates the walk — every ancestor shares it.
      const existing = cache.get(dir);
      if (existing !== undefined || cache.has(dir)) {
        result = existing;
        break;
      }
      try {
        const raw = readFileSync(`${dir}/package.json`, "utf8");
        result = { dir, json: JSON.parse(raw) };
        break;
      } catch {
        // walk up
      }
      const parent = dirname(dir);
      if (parent === dir) {
        result = undefined;
        break;
      }
      dir = parent;
      visited.push(dir);
    }
    for (let i = 0, len = visited.length; i < len; ++i) {
      cache.set(visited[i] as string, result);
    }
    return result;
  };
}
