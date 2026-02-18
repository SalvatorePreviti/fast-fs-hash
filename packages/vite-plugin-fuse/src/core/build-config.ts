/**
 * Vite build configuration assembly and output processing for fused packages.
 *
 * Extracted from {@link FusedPackage} to keep the class focused on
 * lifecycle, resolution, and state management.
 * @internal
 */

import path from "node:path";
import type { InlineConfig, Plugin, Rollup } from "vite";
import { mergeConfig } from "vite";
import { eventTypes } from "../events";
import type { BuildPackageOptions, LoadBundleResult, ProcessChunksResult } from "../types";
import { deduplicateSorted } from "../utils/utils";
import type { FusedPackage } from "./FusedPackage";

const MULTI_ENTRY_ID = "\0vite-fuse:multi-entry";

/**
 * Mutable container populated by the `generateBundle` plugin with the
 * sorted input file paths from the build.  Passed to {@link FuseCache.writeBundle}
 * for cache metadata construction without storing transient data on the package.
 * @internal
 */
export interface BuildCapture {
  inputFiles: string[] | null;
}

/**
 * Builds the final Vite config for a package build.
 *
 * Layers base → inherited → shared → per-package, then injects the subpath
 * bundling plugin when needed.
 *
 * Returns the config together with a {@link BuildCapture} that the
 * `generateBundle` plugin will populate with input file paths.
 */
export function buildPackageConfig(
  pkg: FusedPackage,
  options: BuildPackageOptions,
  useWatch: boolean
): { config: InlineConfig; capture: BuildCapture } {
  const capture: BuildCapture = { inputFiles: null };
  let config = buildBaseConfig(pkg, options, useWatch, capture);
  if (options.resolvedConfig) {
    const rc = options.resolvedConfig;
    const inherited: InlineConfig = { mode: rc.mode };
    if (rc.define) {
      inherited.define = rc.define;
    }
    const { resolve } = rc;
    inherited.resolve = {
      alias: resolve.alias as never,
      conditions: resolve.conditions,
      dedupe: resolve.dedupe,
      extensions: resolve.extensions,
      mainFields: resolve.mainFields,
      preserveSymlinks: resolve.preserveSymlinks,
    };
    // Inherit build target so the fused bundle matches the parent's transpilation level.
    const rcBuild = rc.build;
    if (rcBuild?.target) {
      inherited.build = { target: rcBuild.target };
    }
    // Inherit parent's external dependencies so fused sub-builds respect them.
    // Function externals are skipped — use per-package viteOptions for those.
    const parentExternal = rcBuild?.rollupOptions?.external;
    if (parentExternal != null && typeof parentExternal !== "function") {
      const arr = Array.isArray(parentExternal) ? parentExternal : [parentExternal];
      inherited.build = { ...inherited.build, rollupOptions: { external: arr } };
    }
    // Inherit CSS target for consistent CSS processing across fused bundles.
    if (rcBuild?.cssTarget) {
      inherited.build = { ...inherited.build, cssTarget: rcBuild.cssTarget };
    }
    // Inherit esbuild options (JSX factory/fragment, target, etc.).
    if (rc.esbuild) {
      inherited.esbuild = rc.esbuild;
    }
    // Inherit JSON import settings.
    if (rc.json) {
      inherited.json = rc.json;
    }
    config = mergeConfig(config, inherited);
  }
  if (options.sharedViteOptions) {
    config = mergeConfig(config, options.sharedViteOptions);
  }
  if (pkg.config.viteOptions) {
    config = mergeConfig(config, pkg.config.viteOptions);
  }

  // Inject subpath bundling plugin when the package has subpath exports or a main proxy.
  const si = pkg.subpathInfo;
  if (si && si.subpaths.length > 0) {
    const plugins: Plugin[] = Array.isArray(config.plugins) ? [...(config.plugins as Plugin[])] : [];
    plugins.push(si.plugin);
    config = { ...config, plugins };
  }

  return { config, capture };
}

/**
 * Builds the base Vite config for a package build.
 * Sets up Rollup options, output format, minification, and the
 * `generateBundle` capture plugin.
 */
function buildBaseConfig(
  pkg: FusedPackage,
  options: BuildPackageOptions,
  useWatch: boolean,
  capture: BuildCapture
): InlineConfig {
  const outFile = pkg.outFile;
  const basename = path.basename(outFile);
  const outDir = path.dirname(outFile);
  const entries = pkg.entryPoints;
  const isMultiEntry = entries.length > 1;

  const plugins: Plugin[] = [];
  let resolvedEntry: string;
  if (isMultiEntry) {
    resolvedEntry = MULTI_ENTRY_ID;
    plugins.push({
      name: "vf-multi-entry",
      enforce: "pre",
      resolveId(id) {
        return id === MULTI_ENTRY_ID ? MULTI_ENTRY_ID : null;
      },
      load(id) {
        return id === MULTI_ENTRY_ID ? entries.map((e) => `export * from ${JSON.stringify(e)};`).join("\n") : null;
      },
    });
  } else {
    resolvedEntry = pkg.entryPoint;
  }

  const output: Record<string, unknown> = {
    entryFileNames: basename,
    inlineDynamicImports: true,
    freeze: false,
  };

  const rollupOptions: Record<string, unknown> = {
    treeshake: false,
    external: pkg.config.external ?? [],
    output,
  };

  const buildConfig: Record<string, unknown> = {
    outDir,
    emptyOutDir: false,
    copyPublicDir: false,
    reportCompressedSize: false,
    sourcemap: true,
    minify: "esbuild",
    rollupOptions,
    watch: useWatch ? {} : null,
  };

  if (isMultiEntry) {
    rollupOptions.input = resolvedEntry;
    rollupOptions.preserveEntrySignatures = "exports-only";
    output.format = "es";
  } else {
    buildConfig.lib = { entry: resolvedEntry, formats: ["es"], fileName: () => basename };
  }

  // platform: "node" → use Vite's SSR build mode which automatically
  // externalizes Node.js builtins and uses node resolve conditions.
  // noExternal: true ensures the package itself is still fully bundled.
  const isNodePlatform = pkg.config.platform === "node";
  if (isNodePlatform) {
    buildConfig.ssr = true;
  }

  // Captures code/map, bundle stats, and input file paths from the build
  // output. Also detects conflicting exports for multi-entry builds.
  // Fires on every build (including watch rebuilds), populating
  // `bundleResult` before any disk write occurs.
  plugins.push({
    name: "vf-build",
    generateBundle(_, bundle) {
      captureBuildOutput(
        pkg,
        bundle as Record<string, Rollup.OutputChunk | Rollup.OutputAsset>,
        this as unknown as Rollup.PluginContext,
        isMultiEntry,
        capture
      );
    },
  });

  return {
    configFile: false,
    root: options.root,
    logLevel: "warn",
    publicDir: false,
    plugins,
    ssr: isNodePlatform ? { noExternal: true } : undefined,
    esbuild: { minifyIdentifiers: false, minifyWhitespace: true, minifySyntax: true },
    build: buildConfig,
  } as InlineConfig;
}

/**
 * Captures code, sourcemap, bundle stats, and input file paths from the
 * Rollup output bundle. Called by the internal `generateBundle` hook on
 * every build (including watch rebuilds).
 */
function captureBuildOutput(
  pkg: FusedPackage,
  bundle: Record<string, Rollup.OutputChunk | Rollup.OutputAsset>,
  pluginContext: Rollup.PluginContext,
  isMultiEntry: boolean,
  capture: BuildCapture
): void {
  const chunks = Object.values(bundle);
  const result = processChunks(chunks as (Rollup.OutputChunk | Rollup.OutputAsset)[], pkg.owner.cacheEnabled);
  if (result.loadResult) {
    pkg.bundleResult = {
      loadResult: result.loadResult,
      bundleSize: result.bundleSize,
      moduleCount: result.moduleCount,
    };
    capture.inputFiles = result.inputFiles;
  }

  // Detect conflicting exports across multi-entry points.
  if (isMultiEntry) {
    detectConflictingExports(pkg, pluginContext);
  }
}

/**
 * Processes output chunks, extracting code/map, bundle stats, and input file paths.
 * @param chunks Output chunks from Rollup.
 * @param collectInputFiles When `true`, collects and sorts non-virtual input file paths for cache validation.
 */
export function processChunks(
  chunks: (Rollup.OutputChunk | Rollup.OutputAsset)[],
  collectInputFiles: boolean
): ProcessChunksResult {
  let bundleSize = 0;
  let moduleCount = 0;
  let loadResult: LoadBundleResult | null = null;
  const inputFiles: string[] | null = collectInputFiles ? [] : null;
  for (let i = 0, len = chunks.length; i < len; ++i) {
    const outputChunk = chunks[i];
    if (outputChunk.type !== "chunk") {
      continue;
    }
    const { code, map, modules: chunkModules } = outputChunk;
    if (code) {
      bundleSize += Buffer.byteLength(code, "utf8");
      if (loadResult === null) {
        loadResult = { code, map: (map as Rollup.SourceMapInput | null) ?? null };
      }
    }
    if (chunkModules) {
      moduleCount += processModules(chunkModules, inputFiles);
    }
  }
  if (inputFiles) {
    deduplicateSorted(inputFiles);
  }
  return {
    bundleSize,
    moduleCount,
    loadResult,
    inputFiles,
  };
}

/** Counts modules and collects resolved non-virtual input file paths, stripping query suffixes. */
function processModules(chunkModules: Record<string, Rollup.RenderedModule>, inputFiles: string[] | null): number {
  let count = 0;
  for (const key in chunkModules) {
    ++count;
    if (inputFiles && key.charCodeAt(0) !== 0) {
      const qmark = key.indexOf("?");
      inputFiles.push(path.resolve(qmark >= 0 ? key.slice(0, qmark) : key));
    }
  }
  return count;
}

/**
 * Checks for conflicting named exports across multi-entry points and
 * emits a {@link eventTypes.ConflictingExportEvent} for each duplicate.
 */
function detectConflictingExports(pkg: FusedPackage, pluginContext: Rollup.PluginContext): void {
  const owner = pkg.owner;
  const entries = pkg.entryPoints;
  const exportSources = new Map<string, string>();
  for (let i = 0, len = entries.length; i < len; ++i) {
    const entry = entries[i];
    const moduleExports = pluginContext.getModuleInfo(entry)?.exports;
    if (!moduleExports) {
      continue;
    }
    for (const exp of moduleExports) {
      if (exp === "default") {
        continue;
      }
      const existing = exportSources.get(exp);
      if (existing !== undefined) {
        pkg.emit(new eventTypes.ConflictingExportEvent(owner, pkg, exp, existing, entry));
      } else {
        exportSources.set(exp, entry);
      }
    }
  }
}
