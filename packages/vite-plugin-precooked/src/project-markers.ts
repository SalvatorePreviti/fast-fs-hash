import { join, resolve as resolvePath } from "node:path";
import type { ProjectRoot } from "fast-fs-hash";
import {
  digestString,
  FileHashCache,
  findCommonRootPath,
  hashToHex,
  toRelativePath,
  XxHash128Stream,
} from "fast-fs-hash";
import { CACHE_VERSION } from "./cache.ts";
import { safeRealpath } from "./path-utils.ts";

/** Static-list-or-thunk supplier for `extraConfigFiles` / `extraInputFiles`. */
export type FilesSupplier = readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

export interface ProjectMarkers {
  projectRoot: string;
  files: readonly string[];
  /** Hex string mixed into every bundle's fingerprint. Empty when no markers. */
  digest: string;
}

/** Config-marker files from the single native project-root walk — no I/O. */
function collectMarkerFiles(info: ProjectRoot): string[] {
  const { rootPackageJson, rootLockfile, nearestTsconfigJson, rootTsconfigJson } = info;
  const markers: string[] = [];
  if (rootPackageJson) {
    markers.push(rootPackageJson);
    if (rootLockfile) {
      markers.push(rootLockfile);
    }
  }
  if (nearestTsconfigJson) {
    markers.push(nearestTsconfigJson);
  }
  if (rootTsconfigJson && rootTsconfigJson !== nearestTsconfigJson) {
    markers.push(rootTsconfigJson);
  }
  return markers;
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
  projectRoot: string,
  rootInfo: ProjectRoot,
  cacheDir: string,
  extraConfigFiles: FilesSupplier | undefined
): Promise<ProjectMarkers> {
  const auto = collectMarkerFiles(rootInfo);
  const extras = await resolveFilesSupplier(extraConfigFiles, projectRoot);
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
  // The SET is what decides the build, so it is what both the digest and the cache filename below have
  // to key on: unsorted, reordering `extraConfigFiles` rebuilt every bundle and named a second cache
  // file, for a list that had not changed.
  files.sort();
  if (files.length === 0) {
    return { projectRoot, files, digest: "" };
  }

  // Named after what it tracks, like every artifact beside it: a `cacheDir` can be given explicitly and
  // shared by handles with different roots or different `extraConfigFiles`, and one fixed name would
  // have them overwrite each other's file on every run. Each still resolves its own list correctly —
  // this stops the thrash, and makes the file say which list it is.
  const cachePath = join(cacheDir, `__project_markers__.${hashToHex(digestString(files.join("\0"))).slice(0, 8)}.fsh`);

  const cache = new FileHashCache({
    cachePath,
    rootPath: findCommonRootPath(files) || projectRoot,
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
    // Mix project-relative paths into the digest so renaming a marker
    // invalidates even when the content is identical.
    let relList = "";
    for (let i = 0, len = files.length; i < len; ++i) {
      if (i > 0) {
        relList += "|";
      }
      relList += toRelativePath(projectRoot, files[i] as string) ?? files[i];
    }
    return { projectRoot, files, digest: relList + ":" + hashToHex(agg.digest()) };
  } finally {
    session[Symbol.dispose]();
  }
}
