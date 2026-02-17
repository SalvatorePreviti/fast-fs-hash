/** Shared test utilities and fixture paths. */

import path from "node:path";
import type { InlineConfig, Plugin, ResolvedConfig, UserConfig, ViteDevServer } from "vite";
import { resolveConfig } from "vite";
import { expect } from "vitest";
import { VitePreBundle } from "../packages/vite-plugin-pre-bundle/src/index";
import type {
  PreBundlePackageConfig,
  SourceMapInput,
  VitePreBundleOptions,
} from "../packages/vite-plugin-pre-bundle/src/types";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

/** Root directory for integration test builds. */
export const TEST_ROOT = path.resolve(import.meta.dirname);

/** Asserts a value is truthy and returns it typed as non-null. Use instead of `!` assertions. */
export function assertDefined<T>(value: T, _msg = "Expected value to be defined"): NonNullable<T> {
  expect(value).toBeTruthy();
  return value as NonNullable<T>;
}

/** Creates a minimal package config with an entry point. */
export function pkg(name: string, entryPoint?: string): PreBundlePackageConfig {
  return { name, entryPoint: entryPoint ?? `./${name}.js` };
}

/** Creates a package config pointing at the simple-pkg fixture. Subpath support is enabled by default. */
export function simplePkg(overrides?: Partial<PreBundlePackageConfig>): PreBundlePackageConfig {
  return { name: "simple-pkg", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.js"), subpaths: true, ...overrides };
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
 * A test wrapper around VitePreBundle that exposes both the class instance
 * (with directly-callable public methods) and the thin Vite plugin adapter.
 */
export interface TestPlugin {
  readonly instance: VitePreBundle;
  readonly vitePlugin: Plugin;
  readonly name: string;
  readonly enforce: string;
  init(root?: string): void;
  applyUserConfig(config: UserConfig): void;
  applyResolvedConfig(cfg: ResolvedConfig): void;
  attachServer(srv: ViteDevServer | unknown): void;
  resolveImport(source: string, importer?: string): string | null | Promise<string | null>;
  loadBundle(
    id: string
  ):
    | { code: string; map?: SourceMapInput | undefined }
    | null
    | Promise<{ code: string; map?: SourceMapInput | undefined } | null>;
  dispose(): void;
  /** Returns the outfile path for the first package (convenience for tests). */
  getOutfile(packageName?: string): string;
}

/** Creates a VitePreBundle instance and returns a test-friendly wrapper. */
export function createPlugin(opts: VitePreBundleOptions): TestPlugin {
  const instance = new VitePreBundle(opts);
  instance.logger.logLevel = "silent";
  const vitePlugin = instance.plugin;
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
    init: (root?) => instance.init(root),
    applyResolvedConfig: (cfg) => instance.applyResolvedConfig(cfg),
    attachServer: (srv) => instance.attachServer(srv as ViteDevServer),
    resolveImport: (source) => instance.resolveImport(source),
    loadBundle: (id) => instance.loadBundle(id),
    dispose: () => instance.dispose(),
    getOutfile: (packageName?) => {
      const pkgs = instance.packages;
      if (packageName) {
        const p = pkgs.find((p) => p.name === packageName);
        if (!p) {
          throw new Error(`Package "${packageName}" not found`);
        }
        return p.outfile;
      }
      if (pkgs.length === 0) {
        throw new Error("No packages resolved");
      }
      return pkgs[0].outfile;
    },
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
