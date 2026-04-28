/** Shared test utilities and fixture paths. */

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { InlineConfig, ResolvedConfig, UserConfig } from "vite";
import { resolveConfig } from "vite";
import { expect } from "vitest";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/fused-package/FusedPackage";
import type { FusedPackageOptions } from "../../packages/vite-plugin-fuse/src/fused-package/types";
import { ViteFuse } from "../../packages/vite-plugin-fuse/src/index";
import type { ViteFuseOptions } from "../../packages/vite-plugin-fuse/src/vite-fuse/types";

export const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures");

/** Temporary directory for test build output and caches. Gitignored. */
export const TMP_DIR = path.join(path.resolve(import.meta.dirname), "tmp");
export const SIMPLE_PKG_DIR = path.join(FIXTURES_DIR, "simple-pkg");
export const CHUNKY_PKG_DIR = path.join(FIXTURES_DIR, "chunky-pkg");
export const CJS_SUBPATH_DIR = path.join(FIXTURES_DIR, "cjs-subpath-pkg");
export const BENCH_VITEST_PLUGIN_DIR = path.join(FIXTURES_DIR, "bench-vitest-plugin");

/** Root directory for integration test builds. */
export const TEST_ROOT = path.resolve(import.meta.dirname);
mkdirSync(TMP_DIR, { recursive: true });

/** Asserts a value is truthy and returns it typed as non-null. Use instead of `!` assertions. */
export function assertDefined<T>(value: T, _msg = "Expected value to be defined"): NonNullable<T> {
  expect(value).toBeTruthy();
  return value as NonNullable<T>;
}

/** Returns `true` when `filePath` is non-null and the file exists on disk. */
export function fileExists(filePath: string | null | undefined): boolean {
  return filePath != null && existsSync(filePath);
}

/** Creates a minimal package instance with an entry point. Subpaths are disabled for test isolation. */
export function pkg(name: string, entryPoint?: string): FusedPackage {
  return new FusedPackage({ name, subpaths: false, entryPoint: entryPoint ?? `./${name}.js` });
}

/** Creates a package instance pointing at the simple-pkg fixture. Subpath support is enabled by default. */
export function simplePkg(overrides?: Partial<FusedPackageOptions>): FusedPackage {
  return new FusedPackage({
    name: "simple-pkg",
    entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
    subpaths: true,

    ...overrides,
  });
}

/** Creates a package instance pointing at the cjs-subpath-pkg fixture. Subpath support is enabled by default. */
export function cjsSubpathPkg(overrides?: Partial<FusedPackageOptions>): FusedPackage {
  return new FusedPackage({
    name: "cjs-subpath-pkg",
    entryPoint: path.join(CJS_SUBPATH_DIR, "index.cts"),
    subpaths: true,

    ...overrides,
  });
}

/**
 * Resolves a real Vite config using Vite's own `resolveConfig()`.
 * No config files are loaded — produces a clean default config.
 */
export async function resolveViteConfig(
  root: string,
  command: "build" | "serve" = "build",
  overrides?: InlineConfig
): Promise<ResolvedConfig> {
  return resolveConfig({ root, configFile: false, logLevel: "silent", ...overrides }, command);
}

/** Options for {@link createPlugin} — ViteFuseOptions plus per-package defaults. */
export interface CreatePluginOptions extends ViteFuseOptions {
  /** Applied as default `outDir` on each package that doesn't already have one. */
  outDir?: string;
  /** Applied as default `cacheDir` on each package that doesn't already have one. */
  cacheDir?: string;
  /** Applied as default `cache` on each package that doesn't already have one. */
  cache?: boolean;
}

/** Creates a ViteFuse instance pre-configured for tests (silent by default, cache enabled). */
export function createPlugin(opts: CreatePluginOptions): ViteFuse {
  const { outDir, cacheDir, cache, ...viteFuseOpts } = opts;
  // Apply per-package defaults from the test helper options
  for (const b of viteFuseOpts.bundles ?? []) {
    b.silent = true;
    b.options.cache ??= cache ?? true;
    if (outDir) {
      b.options.outDir ??= outDir;
    }
    if (cacheDir) {
      b.options.cacheDir ??= cacheDir;
    }
  }
  return new ViteFuse({ silent: true, ...viteFuseOpts });
}

//  - Test convenience helpers

/** O(1) package lookup via specifierMap, falls back to first package. */
export function findPkg(plugin: ViteFuse, packageName?: string): FusedPackage {
  if (packageName) {
    const p = plugin.specifierMap.get(packageName);
    if (!p) {
      throw new Error(`Package "${packageName}" not found`);
    }
    return p;
  }
  const first = plugin.packages[0];
  if (!first) {
    throw new Error("No packages resolved");
  }
  return first;
}

/** Returns the outFile path for a package (defaults to first). */
export function getOutFile(plugin: ViteFuse, packageName?: string): string {
  return findPkg(plugin, packageName).outFile;
}

/** Returns the moduleId for a package (defaults to first). */
export function getModuleId(plugin: ViteFuse, packageName?: string): string {
  return findPkg(plugin, packageName).moduleId;
}

/** Returns the .fuse cache file path, or `null` when caching is disabled. */
export function getCacheFile(plugin: ViteFuse, packageName?: string): string | null {
  return findPkg(plugin, packageName).cacheFile;
}

/** Returns the bundle code from memory for a package. */
export function getCode(plugin: ViteFuse, packageName?: string): string {
  return findPkg(plugin, packageName).bundleResult?.loadResult?.code ?? "";
}

/** Creates a UserConfig with an alias list (avoids `as any` in tests). */
export function configWithAliases(aliases: Array<{ find: string | RegExp; replacement: string }>): UserConfig {
  return { resolve: { alias: aliases } };
}

/** Creates a UserConfig with a record-style alias (avoids `as any` in tests). */
export function configWithRecordAliases(aliases: Record<string, string>): UserConfig {
  return { resolve: { alias: aliases } };
}
