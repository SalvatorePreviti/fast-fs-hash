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
import type * as RolldownExperimentalNs from "rolldown/experimental";
import type {
  BuiltBundle,
  PrecookedBundleConfig,
  RolldownConfigure,
  SubpathsOption,
  TransitivePackagesOption,
} from "./index.ts";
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
  getResolver: () => Promise<RolldownExperimentalNs.ResolverFactory>,
  readNearestPackageJson: ReadNearestPackageJson
): Promise<PrecookedBundleConfig> {
  const subpathsOpt: SubpathsOption = config.subpaths ?? false;
  if (subpathsOpt === false) {
    return config;
  }

  const resolver = await getResolver();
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
        resolver.async(pkg.dir, subSpecifier).then((result) => {
          if (!result.error && result.path) {
            expanded[subSpecifier] = result.path;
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
   * Absolute path where the merged bundle file is written. The sibling
   * `${file}.map` is written alongside it. Workers `import()` this path
   * directly (vitest externalizes any `.mjs` under `node_modules/`),
   * bypassing the SSR transform pipeline.
   */
  file: string;
  /** Per-build memoizing package.json reader. */
  readNearestPackageJson: ReadNearestPackageJson;
}

export async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, file, readNearestPackageJson } = opts;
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
    output: {
      format: "esm",
      // Sibling source map; V8 finds it via `//# sourceMappingURL=`.
      sourcemap: true,
      // Drop `sourcesContent` — position remap (file:line:col in stack
      // frames) only needs `mappings`. Vitest reads original source
      // from disk for code-frame display. ~50% map-size cut.
      sourcemapExcludeSources: true,
      // Single merged chunk → no cross-chunk live-binding plumbing.
      externalLiveBindings: false,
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
  if (Array.isArray(outputOptions)) {
    throw new Error(
      `vite-plugin-precooked: bundle "${config.name}" must return a single OutputOptions object, not an array`
    );
  }

  // Pin rolldown's output to exactly `file` so resolveId can return it
  // verbatim and Node imports it directly. Sibling map gets `.map`.
  const finalOutputOptions = { ...outputOptions, dir: dirname(file), entryFileNames: basename(file) };

  const { rolldown } = await loadRolldown();
  const bundle = await rolldown(inputOptions);
  const { output } = await bundle.write(finalOutputOptions);
  await bundle.close();

  const entryModuleIds = findEntryModuleIds(output);
  if (!entryModuleIds) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk`);
  }
  backfillSubpathInfo(specifiers, entries, entryIndexByPath, subpathInfo);

  // Real source files rolldown consumed (skip the synthetic `\0` ids)
  // so the watch hook can match changed files against the input set.
  const inputFiles = new Set<string>();
  for (let i = 0, len = entryModuleIds.length; i < len; ++i) {
    const id = entryModuleIds[i] as string;
    if (id.charCodeAt(0) !== 0) {
      inputFiles.add(id);
    }
  }

  return { name: config.name, file, subpaths: subpathInfo, inputFiles };
}

/** Return the entry chunk's `moduleIds`, or undefined if no entry chunk. */
function findEntryModuleIds(
  output: ReadonlyArray<{ type: string; isEntry?: boolean; moduleIds?: string[] }>
): readonly string[] | undefined {
  for (let i = 0, len = output.length; i < len; ++i) {
    const item = output[i] as (typeof output)[number];
    if (item.type === "chunk" && item.isEntry) {
      return item.moduleIds ?? [];
    }
  }
  return undefined;
}

const EMPTY_SUBPATH_EXPORTS: SubpathInfo["exports"] = [];

/**
 * Defensive backfill: ensure every declared specifier has a SubpathInfo
 * entry even if the merge plugin's buildEnd didn't populate it (covers
 * user configurers that replace our plugins entirely).
 */
function backfillSubpathInfo(
  specifiers: readonly string[],
  entries: Readonly<Record<string, string>>,
  entryIndexByPath: ReadonlyMap<string, number>,
  subpathInfo: Map<string, SubpathInfo>
): void {
  for (let i = 0, len = specifiers.length; i < len; ++i) {
    const specifier = specifiers[i] as string;
    if (subpathInfo.has(specifier)) {
      continue;
    }
    const entryIndex = entryIndexByPath.get(entries[specifier] as string) ?? 0;
    subpathInfo.set(specifier, { exports: EMPTY_SUBPATH_EXPORTS, entryIndex, hasDefault: false, wildcards: false });
  }
}
