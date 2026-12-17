/**
 * Node's compile cache pruned.
 *
 * @module
 * @internal
 */

import { promises, utimesSync } from "node:fs";
import * as nodeModule from "node:module";
import { basename, dirname } from "node:path";

import type { PruneCompileCacheOptions, PruneFilesOptions, PruneResult } from "../core/public-types";
import { pruneDirs, pruneFiles, pruneFilesSync } from "./prune-files";

/** Long enough that a build directory this stale belongs to a node you have stopped running. */
const COMPILE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A day of grace, so a machine that swept while another run was starting cannot evict its cache. */
const COMPILE_CACHE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** Its own gate id: the root may hold caches for several tools, and each should sweep on its own clock. */
const COMPILE_CACHE_ID = "node-compile-cache";

/** Where to sweep and what to pin, or `undefined` when there is nothing to sweep. */
function compileCachePlan(options: PruneCompileCacheOptions | undefined): { dir: string; live?: string } | undefined {
  // Node ≥22.8; and `undefined` whenever this process has no compile cache enabled.
  const live = (nodeModule as { getCompileCacheDir?: () => string | undefined }).getCompileCacheDir?.();
  const dir = options?.dir === undefined ? (live === undefined ? undefined : dirname(live)) : pruneDirs(options.dir);
  if (dir === undefined) {
    return undefined;
  }
  // Pin only a live directory that really sits in the root being swept.
  return live !== undefined && dirname(live) === dir ? { dir, live } : { dir };
}

/**
 * Shared native call. `keep` is by basename, and a directory holding the running node's
 * code cache is exactly the ground truth `keep` is for — it outranks every age rule.
 */
function compileCacheArgs(plan: { dir: string; live?: string }, o: PruneCompileCacheOptions | undefined) {
  const minIntervalMs = o?.minIntervalMs ?? COMPILE_CACHE_MIN_AGE_MS;
  const options: PruneFilesOptions = {
    unit: "dir",
    id: COMPILE_CACHE_ID,
    maxAgeMs: o?.maxAgeMs ?? COMPILE_CACHE_MAX_AGE_MS,
    minAgeMs: o?.minAgeMs ?? COMPILE_CACHE_MIN_AGE_MS,
    minIntervalMs,
    leaseMs: minIntervalMs,
    // Spread in only when set: under `exactOptionalPropertyTypes` an explicit
    // `undefined` is not the same as an absent optional property.
    ...(plan.live !== undefined && { keep: basename(plan.live) }),
    ...(o?.maxCount !== undefined && { maxCount: o.maxCount }),
    ...(o?.maxTotalBytes !== undefined && { maxTotalBytes: o.maxTotalBytes }),
    ...(o?.dryRun !== undefined && { dryRun: o.dryRun }),
  };
  return [plan.dir, options] as const;
}

/** The live directory's sweep under {@link PruneCompileCacheOptions.maxLiveBytes}, or `undefined` when none runs. */
function compileCacheLiveArgs(
  plan: { dir: string; live?: string },
  o: PruneCompileCacheOptions | undefined,
  root: PruneResult,
): readonly [string, PruneFilesOptions] | undefined {
  const maxLiveBytes = o?.maxLiveBytes;
  if (maxLiveBytes === undefined || plan.live === undefined || root.skipped) {
    return undefined;
  }
  return [plan.live, { maxTotalBytes: maxLiveBytes, ...(o?.dryRun !== undefined && { dryRun: o.dryRun }) }];
}

/** `root` with the live directory's counts added. */
function addPruneResult(root: PruneResult, live: PruneResult): PruneResult {
  root.scanned += live.scanned;
  root.deleted += live.deleted;
  root.deletedBytes += live.deletedBytes;
  root.errors += live.errors;
  root.kept += live.kept;
  return root;
}

/**
 * Reclaim node's V8 compile cache (`NODE_COMPILE_CACHE`): one directory per node build,
 * and an upgrade orphans the previous one permanently — nothing in node ever deletes it.
 *
 * Evicts whole build directories by age, by default never files inside one (see `maxLiveBytes`): an entry's mtime is when
 * it was *compiled*, so the hottest entry in a warm cache is also the oldest, and age
 * inside a directory would evict precisely backwards. The directory this process is using
 * is pinned outright and can never be evicted, however old — a year on one node version
 * and one dependency tree is a warm cache, not a stale one.
 *
 * Refreshes the live directory's mtime, so "old" means *unused* rather than merely fully
 * warm — otherwise a cache in daily use with nothing left to compile ages out on schedule.
 * Directories belonging to tools that never call this still age on write time alone.
 *
 * Gated on disk to once a day by default, so calling it on every process start is free.
 * Does nothing when this process has no compile cache and no `dir` was given.
 *
 * @param options Which root to sweep and how much to keep; every field has a default.
 */
export async function pruneNodeCompileCache(options?: PruneCompileCacheOptions): Promise<PruneResult> {
  const plan = compileCachePlan(options);
  if (plan === undefined) {
    return { scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0, skipped: true };
  }
  if (plan.live !== undefined && !options?.dryRun) {
    const now = new Date();
    await promises.utimes(plan.live, now, now).catch(() => {}); // Best-effort: a read-only cache still prunes.
  }
  const root = await pruneFiles(...compileCacheArgs(plan, options));
  const live = compileCacheLiveArgs(plan, options, root);
  return live === undefined ? root : addPruneResult(root, await pruneFiles(...live));
}

/**
 * Synchronous variant of {@link pruneNodeCompileCache}. Blocks the JS thread for the scan
 * and the deletions — but the interval gate makes all but one call a day a single `stat`.
 * @param options Which root to sweep and how much to keep; every field has a default.
 */
export function pruneNodeCompileCacheSync(options?: PruneCompileCacheOptions): PruneResult {
  const plan = compileCachePlan(options);
  if (plan === undefined) {
    return { scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0, skipped: true };
  }
  if (plan.live !== undefined && !options?.dryRun) {
    try {
      const now = new Date();
      utimesSync(plan.live, now, now);
    } catch {
      // Best-effort, exactly as in the async variant.
    }
  }
  const root = pruneFilesSync(...compileCacheArgs(plan, options));
  const live = compileCacheLiveArgs(plan, options, root);
  return live === undefined ? root : addPruneResult(root, pruneFilesSync(...live));
}
