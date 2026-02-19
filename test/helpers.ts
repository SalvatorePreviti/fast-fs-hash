/** Shared test utilities and fixture paths. */

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
import { resolveConfig } from "vite";
import { expect } from "vitest";
import { ViteFuse } from "../packages/vite-plugin-fuse/src/index";
import type { FusePackageConfig, ViteFuseOptions } from "../packages/vite-plugin-fuse/src/types";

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

/** Creates a minimal package config with an entry point. Subpaths are disabled by default. */
export function pkg(name: string, entryPoint?: string): FusePackageConfig {
  return { name, subpaths: false, entryPoint: entryPoint ?? `./${name}.js` };
}

/** Creates a package config pointing at the simple-pkg fixture. Subpath support is enabled by default. */
export function simplePkg(overrides?: Partial<FusePackageConfig>): FusePackageConfig {
  return {
    name: "simple-pkg",
    entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
    subpaths: true,
    subpathsPackageExports: true,
    ...overrides,
  };
}

/** Creates a package config pointing at the cjs-subpath-pkg fixture. Subpath support is enabled by default. */
export function cjsSubpathPkg(overrides?: Partial<FusePackageConfig>): FusePackageConfig {
  return {
    name: "cjs-subpath-pkg",
    entryPoint: path.join(CJS_SUBPATH_DIR, "index.cts"),
    subpaths: true,
    subpathsPackageExports: true,
    ...overrides,
  };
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

/**
 * A test wrapper around ViteFuse that exposes both the class instance
 * (with directly-callable public methods) and the thin Vite plugin adapter.
 */
export interface TestPlugin {
  readonly instance: ViteFuse;
  readonly vitePlugin: Plugin;
  readonly name: string;
  readonly enforce: string;
  init(rootOrConfig?: string | ResolvedConfig): void;
  applyUserConfig(config: UserConfig): void;
  attachServer(srv: ViteDevServer | unknown): void;
  resolveImport(source: string, importer?: string): string | null | Promise<string | null>;
  loadBundle(
    id: string
  ):
    | { code: string; map?: Rollup.SourceMapInput | undefined }
    | null
    | Promise<{ code: string; map?: Rollup.SourceMapInput | undefined } | null>;
  dispose(): void;
  /** Returns the outFile path for the first package (convenience for tests). */
  getOutFile(packageName?: string): string;
  /** Returns the moduleId for the first package (convenience for tests). */
  getModuleId(packageName?: string): string;
  /** Returns the .fuse cache file path for a package, or `null` when caching is disabled. */
  getCacheFile(packageName?: string): string | null;
  /** Returns the bundle code from memory for a package. */
  getCode(packageName?: string): string;
}

/** Creates a ViteFuse instance and returns a test-friendly wrapper. */
export function createPlugin(opts: ViteFuseOptions): TestPlugin {
  // Auto-derive cacheInvalidationGlobs from absolute entry points when not explicitly set.
  if (!opts.cacheInvalidationGlobs && opts.packages) {
    const globs: string[] = [];
    for (const p of opts.packages) {
      const entries = Array.isArray(p.entryPoint) ? p.entryPoint : p.entryPoint ? [p.entryPoint] : [];
      for (const e of entries) {
        if (path.isAbsolute(e)) {
          globs.push(path.join(path.dirname(e), "**"));
        }
      }
    }
    if (globs.length > 0) {
      opts = { ...opts, cacheInvalidationGlobs: globs };
    }
  }

  const instance = new ViteFuse(opts);
  instance.logger.logLevel = "silent";
  instance.CI = false;
  const vitePlugin = instance.plugin;

  /** O(1) package lookup via specifierMap, falls back to first package. */
  const findPkg = (packageName?: string) => {
    if (packageName) {
      const p = instance.specifierMap.get(packageName);
      if (!p) {
        throw new Error(`Package "${packageName}" not found`);
      }
      return p;
    }
    const pkgs = instance.packages;
    if (pkgs.length === 0) {
      throw new Error("No packages resolved");
    }
    return pkgs[0];
  };

  return {
    instance,
    vitePlugin,
    get name() {
      return vitePlugin.name;
    },
    get enforce() {
      return vitePlugin.enforce ?? "pre";
    },
    applyUserConfig: (config) => instance.applyUserConfig(config),
    init: (rootOrConfig?) => instance.init(rootOrConfig),
    attachServer: (srv) => instance.attachServer(srv as ViteDevServer),
    resolveImport: (source) => instance.resolveImport(source),
    loadBundle: (id) => instance.loadBundle(id),
    dispose: () => instance.dispose(),
    getOutFile: (packageName?) => findPkg(packageName).outFile,
    getModuleId: (packageName?) => findPkg(packageName).moduleId,
    getCacheFile: (packageName?) => findPkg(packageName).cacheFile,
    getCode: (packageName?) => findPkg(packageName).bundleResult?.loadResult?.code ?? "",
  };
}

/** Creates a UserConfig with an alias list (avoids `as any` in tests). */
export function configWithAliases(aliases: Array<{ find: string | RegExp; replacement: string }>): UserConfig {
  return { resolve: { alias: aliases } };
}

/** Creates a UserConfig with a record-style alias (avoids `as any` in tests). */
export function configWithRecordAliases(aliases: Record<string, string>): UserConfig {
  return { resolve: { alias: aliases } };
}
