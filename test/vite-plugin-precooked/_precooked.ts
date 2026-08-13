import { basename } from "node:path";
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
