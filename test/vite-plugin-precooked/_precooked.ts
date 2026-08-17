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

/**
 * {@link definePrecookedBundlesReal} defaulted to a per-file {@link testCacheDir} and a fixed `id`.
 *
 * The id is defaulted rather than exercised here: the cache dir is already per test FILE, so a shared
 * id inside it is what makes two handles in one test share a folder — which is what most of these
 * tests are about. A test that needs two distinct caches passes its own.
 */
export function definePrecookedBundles(
  bundles: readonly PrecookedBundleConfig[],
  options?: Partial<DefinePrecookedBundlesOptions>
): PrecookedBundlesHandle {
  return definePrecookedBundlesReal(bundles, {
    ...options,
    id: options?.id ?? TEST_ID,
    cacheDir: options?.cacheDir ?? testCacheDir(),
  });
}

/** The default {@link definePrecookedBundles} id — see {@link workerEnvFor}. */
export const TEST_ID = "t";

/** {@link precookedReal} defaulted to a per-file {@link testCacheDir}. A handle
 *  carries its own cacheDir, so only the array shorthand needs one. */
export function precooked(options: TestPrecookedOptions): VitePluginPrecooked {
  if (options.handle) {
    return precookedReal({ handle: options.handle });
  }
  const { handle: _handle, ...rest } = options;
  return precookedReal({
    ...rest,
    bundles: options.bundles as readonly PrecookedBundleConfig[],
    id: options.id ?? TEST_ID,
    cacheDir: options.cacheDir ?? testCacheDir(),
  });
}

/**
 * {@link PrecookedOptions} with `id` optional on the shorthand branch — the wrapper supplies
 * {@link TEST_ID}. Spelled as a union rather than `Omit<PrecookedOptions, "id">`, which would
 * collapse the handle-XOR-options exclusivity the real type exists to enforce.
 */
type TestPrecookedOptions =
  | PrecookedOptions
  | (Omit<Extract<PrecookedOptions, { bundles: readonly PrecookedBundleConfig[] }>, "id"> & {
      id?: DefinePrecookedBundlesOptions["id"];
    });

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
  const mine = publishedManifests().filter((file) => dirname(file).startsWith(cacheDir));
  return { ...process.env, [MANIFEST_ENV]: JSON.stringify(mine) };
}

/**
 * Drop what this file published, for an `afterAll`: the variable outlives the file inside the worker
 * thread that ran it, and every later file would start with roots claimed by this one's fixtures.
 */
export function forgetPublishedManifests(): void {
  delete process.env[MANIFEST_ENV];
}
