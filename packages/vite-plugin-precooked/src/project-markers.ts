/**
 * Project-marker discovery + content hashing.
 *
 * The "project markers" are the files whose content reasonably defines
 * the consumer project's bundle environment: the root `package.json`,
 * the nearest and root `tsconfig.json`, plus any user-supplied
 * `extraConfigFiles`. Hashed once at handle scope and folded into
 * every bundle's fingerprint, so a tsconfig edit invalidates every
 * bundle without us having to re-stat the markers per bundle.
 *
 * `projectRoot` is the canonical anchor: `gitRoot` if present, else
 * the directory of the root `package.json`, else the start path. It's
 * used to (a) anchor FileHashCache rootPaths so stored file paths are
 * project-relative — making `.fsh` files portable across project
 * relocations — and (b) make absolute paths in the bundle fingerprint
 * relative for the same reason.
 */

import { dirname, join, resolve as resolvePath } from "node:path";
import { CACHE_VERSION } from "./cache-version.ts";
import { loadFastFsHash } from "./lazy-loaders.ts";
import { safeRealpath } from "./path-utils.ts";

/** Static-list-or-thunk supplier for `extraConfigFiles` / `extraInputFiles`. */
export type FilesSupplier = readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

export interface ProjectMarkers {
  projectRoot: string;
  files: readonly string[];
  /** Hex string mixed into every bundle's fingerprint. Empty when no markers. */
  digest: string;
}

async function discoverProjectMarkers(startPath: string): Promise<{ projectRoot: string; markers: string[] }> {
  const { findProjectRootSync } = await loadFastFsHash();
  const project = findProjectRootSync(startPath);
  const projectRoot = project.gitRoot ?? (project.rootPackageJson ? dirname(project.rootPackageJson) : startPath);
  const markers: string[] = [];
  if (project.rootPackageJson) {
    markers.push(project.rootPackageJson);
  }
  if (project.nearestTsconfigJson) {
    markers.push(project.nearestTsconfigJson);
  }
  if (project.rootTsconfigJson && project.rootTsconfigJson !== project.nearestTsconfigJson) {
    markers.push(project.rootTsconfigJson);
  }
  return { projectRoot, markers };
}

/** Resolve a {@link FilesSupplier} to absolute paths, realpath-normalized. */
export async function resolveFilesSupplier(supplier: FilesSupplier | undefined, startPath: string): Promise<string[]> {
  if (!supplier) {
    return [];
  }
  const list = typeof supplier === "function" ? await supplier() : supplier;
  const out: string[] = new Array(list.length);
  for (let i = 0, len = list.length; i < len; ++i) {
    out[i] = safeRealpath(resolvePath(startPath, list[i] as string));
  }
  return out;
}

export async function resolveProjectMarkers(
  startPath: string,
  cacheDir: string,
  extraConfigFiles: FilesSupplier | undefined
): Promise<ProjectMarkers> {
  const [{ projectRoot, markers: auto }, extras] = await Promise.all([
    discoverProjectMarkers(startPath),
    resolveFilesSupplier(extraConfigFiles, startPath),
  ]);
  const seen = new Set<string>();
  const files: string[] = [];
  for (const f of auto) {
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  for (const f of extras) {
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  if (files.length === 0) {
    return { projectRoot, files, digest: "" };
  }

  // One FileHashCache for the whole marker set, reused across every
  // bundle in the handle. The stat-skip fast path makes the second
  // and later bundles' fingerprint computation effectively free.
  const { findCommonRootPath, FileHashCache, XxHash128Stream, hashToHex, toRelativePath } = await loadFastFsHash();
  const cache = new FileHashCache({
    cachePath: join(cacheDir, "__project_markers__.fsh"),
    rootPath: findCommonRootPath(files) || startPath,
    version: CACHE_VERSION,
    files,
  });
  const session = await cache.open();
  try {
    const entries = await session.resolve();
    const agg = new XxHash128Stream();
    for (let i = 0, len = entries.length; i < len; ++i) {
      const entry = entries.get(i);
      if (entry) {
        agg.addBuffer(entry.contentHash);
      }
    }
    if (session.wouldNeedWrite) {
      try {
        await session.write();
      } catch {
        // Cache write failures must not break the fingerprint path.
      }
    }
    // Project-relative paths join the digest so renaming a marker
    // (without changing content) still invalidates.
    let relList = "";
    for (let i = 0, len = files.length; i < len; ++i) {
      if (i > 0) {
        relList += "|";
      }
      relList += toRelativePath(startPath, files[i] as string) ?? files[i];
    }
    return { projectRoot, files, digest: relList + ":" + hashToHex(agg.digest()) };
  } finally {
    session[Symbol.dispose]();
  }
}
