import { basename, dirname } from "node:path";
import type {
  DefinePrecookedBundlesOptions,
  PrecookedBundleConfig,
  PrecookedBundlesHandle,
  PrecookedOptions,
  VitePluginPrecooked,
} from "vite-plugin-precooked";
import {
  definePrecookedBundles as definePrecookedBundlesReal,
  precooked as precookedReal,
} from "vite-plugin-precooked";
import { expect } from "vitest";
import { cacheDirFor } from "./_cache-dir.ts";

/** {@link cacheDirFor} the calling test file. */
export function testCacheDir(): string {
  const testPath = expect.getState().testPath;
  if (!testPath) {
    throw new Error("testCacheDir(): vitest reported no testPath");
  }
  return cacheDirFor(basename(testPath).replace(/\.test\.ts$/, ""));
}

/** {@link definePrecookedBundlesReal} defaulted to a per-file {@link testCacheDir}. */
export function definePrecookedBundles(
  bundles: readonly PrecookedBundleConfig[],
  options?: DefinePrecookedBundlesOptions
): PrecookedBundlesHandle {
  return definePrecookedBundlesReal(bundles, { ...options, cacheDir: options?.cacheDir ?? testCacheDir() });
}

/** {@link precookedReal} defaulted to a per-file {@link testCacheDir}. A handle
 *  carries its own cacheDir, so only the array shorthand needs one. */
export function precooked(options: PrecookedOptions): VitePluginPrecooked {
  if (options.handle) {
    return precookedReal({ handle: options.handle });
  }
  return precookedReal({ ...options, cacheDir: options.cacheDir ?? testCacheDir() });
}

/** The variable naming every manifest a worker should read — a JSON array of absolute paths. */
const MANIFEST_ENV = "__PRECOOKED_MANIFEST";

/** Manifests this process has published so far, in publication order. */
export function publishedManifests(): string[] {
  try {
    return JSON.parse(process.env[MANIFEST_ENV] ?? "[]") as string[];
  } catch {
    return [];
  }
}

/**
 * The environment a process that configured ONLY the handle in `cacheDir` would hand its workers.
 *
 * A test file configures several, and they all publish into this process — so without narrowing, a
 * worker would see manifests belonging to another test's handle and redirect specifiers the case under
 * test deliberately left unbuilt.
 */
export function workerEnvFor(cacheDir: string): NodeJS.ProcessEnv {
  const mine = publishedManifests().filter((file) => dirname(file) === cacheDir);
  return { ...process.env, [MANIFEST_ENV]: JSON.stringify(mine) };
}

/**
 * Drop what this file published, for an `afterAll`: the variable outlives the file inside the worker
 * thread that ran it, and every later file would start with roots claimed by this one's fixtures.
 */
export function forgetPublishedManifests(): void {
  delete process.env[MANIFEST_ENV];
}
