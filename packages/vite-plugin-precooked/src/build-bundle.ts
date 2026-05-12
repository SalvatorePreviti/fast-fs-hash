/**
 * Per-bundle rolldown build pipeline.
 *
 *   - {@link expandSubpaths} adds extra `pkg/sub` entries discovered from
 *     each entry's `package.json` `exports` field.
 *   - {@link buildBundle} runs the actual rolldown build: assembles
 *     plugins, composes the user's configurers on top of the defaults,
 *     and writes the artifact + sibling map to disk.
 */

import { basename, dirname } from "node:path";
import type { RolldownOptions } from "rolldown";
import type {
  BuiltBundle,
  PrecookedBundleConfig,
  RolldownConfigure,
  SubpathsOption,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { INTRINSICS_DEFINE } from "./intrinsics.ts";
import { loadRolldown } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { buildMergePlugin } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { buildExternalsPlugin, buildIntrinsicsPlugin } from "./plugins.ts";

// Char codes for the "./" subpath prefix check (avoids substring alloc).
const DOT = 46;
const SLASH = 47;

/**
 * For each entry, walk to its package.json, enumerate the keys of its
 * `exports` field, and (subject to the bundle's `subpaths` option) add
 * specifier→entryPath pairs for every declared subpath. Resolution to
 * an on-disk path is delegated to rolldown's `ResolverFactory` (honors
 * `exports` conditions, `imports` maps, symlinks, …).
 *
 * Caller-provided entries always take precedence over discovered ones.
 */
export async function expandSubpaths(
  config: PrecookedBundleConfig,
  resolveSubpath: (importerDir: string, specifier: string) => Promise<string | undefined>,
  readNearestPackageJson: ReadNearestPackageJson
): Promise<PrecookedBundleConfig> {
  const subpathsOpt: SubpathsOption = config.subpaths ?? false;
  if (subpathsOpt === false) {
    return config;
  }

  const allowList = Array.isArray(subpathsOpt) ? new Set(subpathsOpt) : null;
  const expanded: Record<string, string> = { ...config.entries };
  const tasks: Promise<void>[] = [];
  const entries = config.entries;
  const specifiers = Object.keys(entries);

  for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
    const specifier = specifiers[i] as string;
    const pkg = readNearestPackageJson(entries[specifier] as string);
    if (!pkg) {
      continue;
    }
    const exportsField = pkg.json.exports;
    if (typeof exportsField !== "object" || exportsField === null) {
      continue;
    }
    const exportKeys = Object.keys(exportsField as Record<string, unknown>);
    for (let j = 0, kLen = exportKeys.length; j < kLen; ++j) {
      const exportKey = exportKeys[j] as string;
      // Skip "." (root) and anything not starting with "./".
      if (exportKey === "." || exportKey.charCodeAt(0) !== DOT || exportKey.charCodeAt(1) !== SLASH) {
        continue;
      }
      const subpathSuffix = exportKey.slice(2);
      if (allowList && !allowList.has(subpathSuffix)) {
        continue;
      }
      const subSpecifier = specifier + "/" + subpathSuffix;
      // Caller-provided entry wins.
      if (subSpecifier in expanded) {
        continue;
      }
      tasks.push(
        resolveSubpath(pkg.dir, subSpecifier).then((resolved) => {
          if (resolved) {
            expanded[subSpecifier] = resolved;
          }
        })
      );
    }
  }

  await Promise.all(tasks);
  return { ...config, entries: expanded };
}

export interface BuildBundleOptions {
  globalConfigure: RolldownConfigure | undefined;
  /** Handle-level transitive-packages default; per-bundle wins. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /**
   * Whether rolldown should emit a sibling `.map` file alongside the
   * bundle. Resolved by the handle from the per-bundle `sourceMaps`
   * (per-bundle wins) or the handle-level default. The plugin's
   * worker-side remapper is independent of this flag.
   */
  emitSourceMap: boolean;
  /**
   * Absolute path where the merged bundle file is written. The sibling
   * `${file}.map` is written alongside it. Workers `import()` this path
   * directly (vitest externalizes any `.mjs` under `node_modules/`),
   * bypassing the SSR transform pipeline.
   */
  file: string;
  /** Per-build memoizing package.json reader. */
  readNearestPackageJson: ReadNearestPackageJson;
  /**
   * Extra absolute paths to fold into the result's `inputFiles` set so
   * the watcher reacts to changes in them too. The fingerprint already
   * captures their content; this just expands the watch surface.
   * Typically: per-bundle `extraInputFiles` + handle-level project
   * markers (root package.json, tsconfig.json, …). Pass `null` to skip.
   */
  watchExtras: readonly string[] | null;
}

export async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, emitSourceMap, file, readNearestPackageJson, watchExtras } = opts;
  // One rolldown bundle whose only input is a synthetic merged module
  // re-exporting from every declared entry. Output: one merged chunk.
  // Per-specifier proxies (lazy in the vite plugin's load hook) re-
  // export only the names each specifier owns.
  const entries = config.entries;
  const specifiers = Object.keys(entries);
  const internalSpecifiers = new Set<string>(specifiers);
  const mergedInputId = "\0precooked-merged:" + config.name;
  // Multiple specifiers pointing at the same entry path share an index.
  const uniqueEntryPaths: string[] = [];
  const entryIndexByPath = new Map<string, number>();
  for (let i = 0, len = specifiers.length; i < len; ++i) {
    const entryPath = entries[specifiers[i] as string] as string;
    if (!entryIndexByPath.has(entryPath)) {
      entryIndexByPath.set(entryPath, uniqueEntryPaths.length);
      uniqueEntryPaths.push(entryPath);
    }
  }

  const subpathInfo = new Map<string, SubpathInfo>();
  const preservePaths = config.preservePaths !== false;

  const plugins: RolldownOptions["plugins"] = [
    buildMergePlugin({
      entries,
      mergedInputId,
      uniqueEntryPaths,
      entryIndexByPath,
      subpathInfo,
      readNearestPackageJson,
    }),
    buildExternalsPlugin({
      internalSpecifiers,
      perBundle: config.transitivePackages,
      handleLevel: handleTransitivePackages,
    }),
  ];
  if (preservePaths) {
    plugins.push(buildIntrinsicsPlugin());
  }

  const defaults: RolldownOptions = {
    input: mergedInputId,
    platform: "node",
    logLevel: "warn",
    plugins,
    // Smart constant inlining: rolldown inlines `export const FOO = 1`
    // values at usage sites *only* in branch conditions
    // (`if`/`?:`/`||`/`&&`/`??`) where it's likely to enable further
    // DCE. The "all" mode is more aggressive but can bloat bundles
    // when the same constant is referenced many times; "smart" is the
    // size-neutral-to-positive choice. One pass is enough — multi-pass
    // only helps when one inlining unlocks another (rare for the
    // node-package bundles we target).
    optimization: { inlineConst: { mode: "smart", pass: 1 } },
    output: {
      format: "esm",
      // Sibling source map; V8 finds it via `//# sourceMappingURL=`.
      // Disabled when `sourceMaps: false`/`"none"` for smaller bundles
      // and faster builds — at the cost of bundled coordinates in
      // `error.stack`.
      sourcemap: emitSourceMap,
      // Drop `sourcesContent` — position remap (file:line:col in stack
      // frames) only needs `mappings`. Vitest reads original source
      // from disk for code-frame display. ~50% map-size cut.
      sourcemapExcludeSources: true,
      // Single merged chunk → no cross-chunk live-binding plumbing.
      externalLiveBindings: false,
      // Minify the internal cross-source-file re-exports between the
      // synthetic merged module and entry modules. The proxy module's
      // public surface (the slot names we emit through `generateProxyCode`)
      // is unaffected because the proxy is a separate ESM string we
      // hand-write, not part of rolldown's output graph. Net effect:
      // smaller merged chunk, no impact on the user-facing API surface.
      minifyInternalExports: true,
      // `var` at top-level scope: rolldown's docs flag this as a
      // runtime-perf improvement in some environments. Bundles execute
      // in long-lived vitest workers; every microsecond at top-level
      // eval multiplies across worker boots. Safe in v1's Node 22+
      // target (no scoping semantics depend on let/const-at-module-top).
      topLevelVar: true,
      // Full minify, but **preserve function/class names** so
      // error.stack remains readable without source maps.
      minify: {
        compress: { keepNames: { function: true, class: true } },
        mangle: { keepNames: { function: true, class: true } },
        codegen: { removeWhitespace: true },
      },
    },
  };
  if (preservePaths) {
    defaults.transform = { define: { ...INTRINSICS_DEFINE } };
  }

  let resolved = defaults;
  if (globalConfigure) {
    resolved = globalConfigure(resolved);
  }
  if (config.rolldown) {
    resolved = config.rolldown(resolved);
  }

  const { output: outputOptions, ...inputOptions } = resolved;
  // Pin rolldown's output to exactly `file` so resolveId can return it
  // verbatim and Node imports it directly. Sibling map gets `.map`.
  const finalOutputOptions = { ...outputOptions, dir: dirname(file), entryFileNames: basename(file) };

  const { rolldown } = await loadRolldown();
  const bundle = await rolldown(inputOptions);
  // `bundle.close()` runs in `finally` so `bundle.write()` failures
  // (disk full, EPERM, user-configurer errors) don't leak the rolldown
  // instance — each leak pins native handles + a worker thread.
  const { output } = await (async () => {
    try {
      return await bundle.write(finalOutputOptions);
    } finally {
      await bundle.close();
    }
  })();

  const entryModuleIds = findEntryModuleIds(output);
  if (!entryModuleIds) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk`);
  }

  // Real source files rolldown consumed (skip the synthetic `\0` ids)
  // plus any `watchExtras` (per-bundle extraInputFiles + project
  // markers) — fold them into a single Set in one pass so the caller
  // doesn't have to allocate-and-copy after the build returns.
  const inputFiles = new Set<string>();
  for (let i = 0, len = entryModuleIds.length; i < len; ++i) {
    const id = entryModuleIds[i] as string;
    if (id.charCodeAt(0) !== 0) {
      inputFiles.add(id);
    }
  }
  if (watchExtras !== null) {
    for (let i = 0, len = watchExtras.length; i < len; ++i) {
      inputFiles.add(watchExtras[i] as string);
    }
  }

  return { name: config.name, file, subpaths: subpathInfo, inputFiles, fromCache: false };
}

/** Return the entry chunk's `moduleIds`, or undefined if no entry chunk. */
function findEntryModuleIds(
  output: ReadonlyArray<{ type: "chunk" | "asset"; isEntry?: boolean | undefined; moduleIds?: string[] | undefined }>
): readonly string[] | undefined {
  for (let i = 0, len = output.length; i < len; ++i) {
    const item = output[i] as (typeof output)[number];
    if (item.type === "chunk" && item.isEntry) {
      return item.moduleIds ?? [];
    }
  }
  return undefined;
}
