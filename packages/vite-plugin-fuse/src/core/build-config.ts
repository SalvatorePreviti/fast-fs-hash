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
import { createIntrinsicsPlugin } from "./intrinsics";

const MULTI_ENTRY_ID = "virtual:vite-fuse:multi-entry";

/** Extensions that are always CommonJS regardless of package.json "type" field. */
const CJS_EXTENSIONS = new Set([".cjs", ".cts"]);

/** Extensions that are always ESM regardless of package.json "type" field. */
const ESM_EXTENSIONS = new Set([".mjs", ".mts"]);

/**
 * Determines whether a resolved entry point is a CommonJS module.
 *
 * Detection follows Node.js rules:
 * - `.cjs` / `.cts` -> always CJS
 * - `.mjs` / `.mts` -> always ESM
 * - Otherwise -> CJS unless the nearest `package.json` has `"type": "module"`
 *
 * When `packageType` is provided (from a pre-read `package.json`), the
 * filesystem walk is skipped for ambiguous extensions like `.js` / `.ts`.
 */
export function isCjsEntry(entryPoint: string, packageType?: string | undefined): boolean {
  const ext = path.extname(entryPoint).toLowerCase();
  if (CJS_EXTENSIONS.has(ext)) {
    return true;
  }
  if (ESM_EXTENSIONS.has(ext)) {
    return false;
  }
  // .js, .ts, .jsx, .tsx, etc. -> CJS unless package.json "type" is "module"
  return packageType !== "module";
}

/**
 * Returns `true` if tree-shaking is explicitly enabled in the given Vite config options.
 * Checks `build.rollupOptions.treeshake`. When tree-shaking is active, subpath
 * bundling is skipped because the single-bundle approach conflicts with Rollup's
 * per-module analysis.
 */
export function hasTreeShake(opts: InlineConfig | undefined): boolean {
  const treeshake = opts?.build?.rollupOptions?.treeshake;
  return treeshake != null && treeshake !== false;
}

/**
 * Mutable container populated by the `generateBundle` plugin with the
 * sorted input file paths from the build.  Returned to the cache layer
 * for input-file hashing without storing transient data on the package.
 * @internal
 */
export interface BuildCapture {
  inputFiles: string[] | null;
}

/**
 * Builds the final Vite config for a package build.
 *
 * Layers base -> inherited -> shared -> per-package via Vite's `mergeConfig`,
 * which deep-merges objects and concatenates arrays.
 *
 * Order matters: each `mergeConfig(A, B)` call treats B's values as
 * overrides — B's scalars replace A's, B's arrays are appended to A's,
 * and B's objects are recursively merged into A's.  This gives per-package
 * viteOptions the highest priority, then shared options, then inherited
 * parent config, with the base config as the lowest-priority defaults.
 *
 * After all merge passes, `resolve.extensions` is deduplicated (since array
 * concatenation may introduce duplicates across layers).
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

  // Use the per-package external list (internal regex + global/per-package external patterns).
  const external: (string | RegExp)[] = [...pkg.externalList];

  // Fallback: when NEITHER global (ViteFuseOptions.external) nor per-package
  // external is set, inherit the host Vite config's build.rollupOptions.external
  // (string/RegExp entries only — functions are ignored).  Setting either
  // global or per-package `external` (even to `[]`) disables this fallback.
  if (pkg.config.external == null && pkg.owner.options.external == null && options.resolvedConfig) {
    const hostExternal = options.resolvedConfig.build?.rollupOptions?.external;
    if (hostExternal != null) {
      if (typeof hostExternal === "string") {
        external.push(hostExternal);
      } else if (hostExternal instanceof RegExp) {
        external.push(hostExternal);
      } else if (Array.isArray(hostExternal)) {
        for (const entry of hostExternal) {
          if (typeof entry === "string" || entry instanceof RegExp) {
            external.push(entry);
          }
        }
      }
    }
  }

  let config = buildBaseConfig(pkg, options, useWatch, capture, external);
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
    // Inherit CSS target for consistent CSS processing across fused bundles.
    if (rcBuild?.cssTarget) {
      inherited.build = { ...inherited.build, cssTarget: rcBuild.cssTarget };
    }
    // Inherit esbuild options (JSX factory/fragment, etc.) but NOT `include` —
    // the base config's include regex already covers all module formats, and
    // inheriting the host's include (e.g. vitest sets it to `{}`) can break
    // processing of .cts/.mjs files in the inner build.
    if (rc.esbuild) {
      const { include: _include, ...esbuildRest } = rc.esbuild as Record<string, unknown>;
      if (Object.keys(esbuildRest).length > 0) {
        inherited.esbuild = esbuildRest as typeof rc.esbuild;
      }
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

  // Force-restore external after all mergeConfig passes.
  // mergeConfig may have merged or overwritten build.rollupOptions.external
  // from sharedViteOptions, per-package viteOptions, or host Vite config.
  // The plugin's computed external list is the sole source of truth —
  // users control external via per-package internal/external config,
  // not via Vite's build.rollupOptions.external.
  if (config.build?.rollupOptions) {
    (config.build.rollupOptions as Record<string, unknown>).external = external;
  }

  // Deduplicate resolve.extensions after all merge passes — mergeConfig
  // concatenates arrays, so inherited / shared / per-package layers can
  // introduce duplicates.
  if (config.resolve?.extensions) {
    config = {
      ...config,
      resolve: { ...config.resolve, extensions: [...new Set(config.resolve.extensions)] },
    };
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
  capture: BuildCapture,
  external: Rollup.ExternalOption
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

  // Replace __dirname/__filename and import.meta.* path intrinsics in source
  // files with their actual resolved paths before bundling.  Without this,
  // all modules in the bundle share a single __dirname derived from the
  // output file's import.meta.url.  With this, each module retains its
  // original source directory/file path — making the plugin transparent.
  //
  // Uses esbuild's parser-aware `define` feature for safe replacement
  // (won't match inside strings, comments, or template literals).
  //
  // Both CJS and ESM intrinsics are always replaced when enabled — a CJS
  // package may import ESM helpers (or vice-versa via @rollup/plugin-commonjs),
  // and Vite feeds all modules as ESM to transform hooks regardless of format.
  if (pkg.preservePaths) {
    plugins.push(createIntrinsicsPlugin());
  }

  const output: Record<string, unknown> = {
    entryFileNames: basename,
    // Skip live-binding wrappers for external imports — the fused bundle
    // does not observe external export mutations at runtime.
    externalLiveBindings: false,
  };

  const rollupOptions: Record<string, unknown> = {
    treeshake: false,
    external,
    output,
    // Tell rolldown to treat .cts/.mts as TypeScript — by default rolldown
    // treats them as CommonJS/ESM JS which can't parse TS export syntax.
    moduleTypes: { ".cts": "ts", ".mts": "ts" },
  };

  const buildConfig: Record<string, unknown> = {
    outDir,
    emptyOutDir: false,
    copyPublicDir: false,
    reportCompressedSize: false,
    sourcemap: true,
    minify: "esbuild",
    codeSplitting: false,
    rollupOptions,
    watch: useWatch ? {} : null,
    // Use "auto" so @rollup/plugin-commonjs only wraps CJS modules that have
    // cyclic dependencies.  The default (true) wraps everything in a require
    // wrapper which disables syntheticNamedExports, breaking
    // `import { foo } from "cjs-pkg"` patterns.
    commonjsOptions: { strictRequires: "auto" as const },
  };

  rollupOptions.input = resolvedEntry;
  rollupOptions.preserveEntrySignatures = "allow-extension";

  // Detect CJS entry and output CJS format — vitest's SSR runtime
  // provides module/exports/require globals for CJS code and automatically
  // maps named imports to module.exports properties.  No cjs-module-lexer
  // or post-processing needed.
  output.format = pkg.isCjsBundle ? "cjs" : "es";

  // platform: "node" -> use Vite's SSR build mode which automatically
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
    // Default resolve.extensions — extended by mergeConfig when the user provides
    // additional extensions via sharedViteOptions or per-package viteOptions.
    resolve: { extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"] },
    // SSR: noExternal ensures the package is fully bundled inside the SSR build.
    // User-provided ssr options are deep-merged on top by mergeConfig.
    ssr: isNodePlatform ? { noExternal: true } : undefined,
    // Default esbuild/OXC transform options — user overrides are deep-merged on top.
    // `minifyIdentifiers: false` preserves function/class names (`fn.name`)
    // because Vite forwards the esbuild config to the final minification pass.
    // Users can override via per-package or shared viteOptions if they want
    // full identifier mangling.
    // NOTE: do NOT set `include` here. In Vite 8 (rolldown), setting
    // esbuild.include overrides the OXC transform plugin's file filter, which
    // conflicts with rolldown's native `moduleTypes` handling for .cts/.mts files.
    esbuild: { minifyIdentifiers: false },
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
    if (inputFiles && key.charCodeAt(0) !== 0 && !key.startsWith("virtual:")) {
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
