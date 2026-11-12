import { resolve as resolvePath } from "node:path";

import type { ProjectRoot } from "fast-fs-hash";
import { toRelativePath } from "fast-fs-hash";

import { safeRealpath } from "./path-utils.ts";

/** Static-list-or-thunk supplier for `extraConfigFiles` / `extraInputFiles`. */
export type FilesSupplier = readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

export interface ProjectMarkers {
  projectRoot: string;
  /** Tracked like any other input, so a change to one invalidates every bundle's cache entry. */
  files: readonly string[];
  /**
   * WHICH files are markers, project-relative, mixed into every bundle's fingerprint. Empty when
   * there are none.
   *
   * Their identities, never their contents: the set is configuration — two handles differing only by
   * `extraConfigFiles` must not share a cache entry — while the bytes are an input, and {@link files}
   * already tracks those. Hashing the contents here as well would put a lockfile's bytes in every
   * artifact's NAME, so an install moved every path on disk and rebuilt every dependent that had
   * baked one in.
   */
  identity: string;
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

/**
 * The config files every bundle's cache entry tracks, and which files those are.
 *
 * No I/O of its own: the automatic markers fall out of the project-root walk that already ran, and
 * their contents are read once, by the bundle cache that tracks them. It used to hash them here into
 * a `__project_markers__.fsh` of its own — a lock and a read on the critical path, before any bundle
 * could so much as name its cache file.
 */
export async function resolveProjectMarkers(
  projectRoot: string,
  rootInfo: ProjectRoot,
  extraConfigFiles: FilesSupplier | undefined,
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
  // The SET is what decides the build, so it is what the identity keys on: unsorted, reordering
  // `extraConfigFiles` rebuilt every bundle for a list that had not changed.
  files.sort();
  // Project-relative, so a checkout elsewhere reaches the same fingerprint — and so that renaming a
  // marker invalidates even when its content is identical.
  let identity = "";
  for (let i = 0, len = files.length; i < len; ++i) {
    if (i > 0) {
      identity += "|";
    }
    identity += toRelativePath(projectRoot, files[i] as string) ?? files[i];
  }
  return { projectRoot, files, identity };
}
