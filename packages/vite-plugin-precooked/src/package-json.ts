/**
 * Nearest-`package.json` reader with a process-wide memo.
 *
 * Within a single build pass three call sites consult the same start
 * file (subpaths expansion, the merge plugin's load handler, the
 * cache's input file collection); without memoization that's 3× the
 * disk reads + JSON parses. Keyed by absolute start path; never
 * invalidated — consumers rarely mutate vendor `package.json`
 * mid-session, and the file's content drives the bundle fingerprint,
 * so a stale read would also match an unchanged bundle.
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface NearestPackageJson {
  dir: string;
  json: { exports?: unknown; main?: unknown; type?: unknown; name?: unknown };
}

const _pkgJsonCache = new Map<string, NearestPackageJson | undefined>();

export function readNearestPackageJson(startFile: string): NearestPackageJson | undefined {
  const cached = _pkgJsonCache.get(startFile);
  if (cached !== undefined || _pkgJsonCache.has(startFile)) {
    return cached;
  }
  let dir = dirname(startFile);
  for (;;) {
    try {
      const pkgPath = `${dir}/package.json`;
      const raw = readFileSync(pkgPath, "utf8");
      const result: NearestPackageJson = { dir, json: JSON.parse(raw) };
      _pkgJsonCache.set(startFile, result);
      return result;
    } catch {
      // not here, walk up
    }
    const parent = dirname(dir);
    if (parent === dir) {
      _pkgJsonCache.set(startFile, undefined);
      return undefined;
    }
    dir = parent;
  }
}
