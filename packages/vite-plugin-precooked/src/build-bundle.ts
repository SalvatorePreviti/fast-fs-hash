/**
 * Per-bundle rolldown build pipeline.
 *
 *   - {@link expandSubpaths} adds extra `pkg/sub` entries discovered
 *     from each entry's `package.json` `exports` field (subject to the
 *     bundle's `subpaths` option).
 *   - {@link buildBundle} runs the actual rolldown build: assembles
 *     plugins (merge + externals + intrinsics), composes the user's
 *     handle-level + per-bundle configurers on top of the defaults,
 *     and writes the artifact + sibling map to disk. Returns the
 *     {@link BuiltBundle} consumed by the cache layer.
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

/**
 * For each entry, walk to its package.json, enumerate the keys of its
 * `exports` field, and (subject to the bundle's `subpaths` option) add
 * additional specifier→entryPath pairs for every declared subpath.
 *
 * Resolution of each subpath to its on-disk file is delegated to rolldown's
 * `ResolverFactory`, which honors `exports` conditions, `imports` maps,
 * symlinks, and the rest of the Node resolution algorithm. We only read
 * `package.json` to enumerate the *keys* of `exports` — the resolver tells
 * us where each one points.
 *
 * Returns a new bundle config with the expanded entries map. The original
 * caller-provided entries always take precedence over discovered ones.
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
  const tasks: Array<Promise<void>> = [];

  const entries = config.entries;
  const specifiers = Object.keys(entries);
  for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
    const specifier = specifiers[i] as string;
    const entryPath = entries[specifier] as string;
    const pkg = readNearestPackageJson(entryPath);
    if (!pkg || typeof pkg.json.exports !== "object" || pkg.json.exports === null) {
      continue;
    }
    const exportsField = pkg.json.exports as Record<string, unknown>;
    const exportKeys = Object.keys(exportsField);
    for (let j = 0, kLen = exportKeys.length; j < kLen; ++j) {
      const exportKey = exportKeys[j] as string;
      if (exportKey === "." || exportKey.charCodeAt(0) !== 46 || exportKey.charCodeAt(1) !== 47) {
        // Not "./..."  (46 = '.', 47 = '/').
        continue;
      }
      const subpathSuffix = exportKey.slice(2);
      if (allowList && !allowList.has(subpathSuffix)) {
        continue;
      }
      const subSpecifier = `${specifier}/${subpathSuffix}`;
      if (subSpecifier in expanded) {
        // Caller-provided entry wins.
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
  /** Handle-level transitive-packages default; per-bundle wins when both are set. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /**
   * Absolute path where the merged bundle file is written. The sibling
   * `${file}.map` is written alongside it (rolldown's default convention).
   * Workers `import()` this path directly (vitest externalizes any
   * `.mjs` under `node_modules/`), bypassing the SSR transform pipeline.
   */
  file: string;
  /**
   * Per-build memoizing package.json reader. Caller controls lifetime
   * (one reader per `buildBundle` call) so a watch-mode rebuild gets
   * fresh `package.json` reads after a user edits one.
   */
  readNearestPackageJson: ReadNearestPackageJson;
}

export async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, file, readNearestPackageJson } = opts;
  // Build a single rolldown bundle whose only input is a virtual module
  // that re-exports from every declared entry. Output is one merged chunk
  // containing all sources. Per-specifier proxies (generated lazily by the
  // vite plugin's load hook) re-export only the names each specifier owns.
  const specifiers = Object.keys(config.entries);
  const internalSpecifiers = new Set<string>(specifiers);
  const mergedInputId = `\0precooked-merged:${config.name}`;
  // Multiple specifiers pointing at the same entry path share an index.
  const uniqueEntryPaths: string[] = [];
  const entryIndexByPath = new Map<string, number>();
  for (let i = 0, len = specifiers.length; i < len; ++i) {
    const entryPath = config.entries[specifiers[i] as string] as string;
    if (!entryIndexByPath.has(entryPath)) {
      entryIndexByPath.set(entryPath, uniqueEntryPaths.length);
      uniqueEntryPaths.push(entryPath);
    }
  }

  const subpathInfo = new Map<string, SubpathInfo>();
  const preservePaths = config.preservePaths !== false;

  const mergePlugin = buildMergePlugin({
    entries: config.entries,
    mergedInputId,
    uniqueEntryPaths,
    entryIndexByPath,
    subpathInfo,
    readNearestPackageJson,
  });

  const externalsPlugin = buildExternalsPlugin({
    internalSpecifiers,
    perBundle: config.transitivePackages,
    handleLevel: handleTransitivePackages,
  });

  const plugins: RolldownOptions["plugins"] = preservePaths
    ? [mergePlugin, externalsPlugin, buildIntrinsicsPlugin()]
    : [mergePlugin, externalsPlugin];

  const defaults: RolldownOptions = {
    input: mergedInputId,
    platform: "node",
    logLevel: "warn",
    plugins,
    output: {
      format: "esm",
      // Emit a sibling `<bundle>.<fp>.precook.mjs.map`. Workers that
      // load the bundle via Node's native ESM loader find it through
      // the `//# sourceMappingURL=` comment rolldown appends.
      sourcemap: true,
      // Drop `sourcesContent` from the map. Position remap (file:line:col
      // in stack frames) only needs `mappings`; vitest's code-frame
      // display reads original source content from disk via
      // `readFileSync(frame.file)`. For jsdom-class bundles this halves
      // the map size with no behavioral cost.
      sourcemapExcludeSources: true,
      // ESM live bindings across chunks are unnecessary — we emit one
      // merged chunk per bundle. Disabling lets rolldown emit more
      // compact re-export forms.
      externalLiveBindings: false,
      // Full minify (DCE + simplifications + mangle + whitespace
      // removal) with **function and class names preserved**. The
      // mangler still shortens locals (huge size win on jsdom-class
      // bundles), but `error.stack` keeps showing the original
      // function/class names — debugging a thrown error doesn't
      // require source maps just to read the frame name. Override
      // via the `rolldown` configurer to disable or tighten further.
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

  // Pin rolldown's output to <dir>/<basename>: we want the bundle file
  // at exactly `file` so the plugin can return that abs path from
  // `resolveId` and Node imports it directly. The sibling map is named
  // `<basename>.map` by rolldown's default — V8 finds it via the
  // `//# sourceMappingURL=<basename>.map` comment rolldown appends.
  const outputDir = dirname(file);
  const baseName = basename(file);
  const finalOutputOptions = {
    ...outputOptions,
    dir: outputDir,
    entryFileNames: baseName,
  };

  const { rolldown } = await loadRolldown();
  const bundle = await rolldown(inputOptions);
  // `bundle.write()` emits the entry chunk + its source map to disk
  // directly. We still need the returned `output` to read the entry
  // chunk's `moduleIds` for the watcher's input-file set.
  const { output } = await bundle.write(finalOutputOptions);
  await bundle.close();

  const entryChunk = findEntryChunk(output);
  if (!entryChunk) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk`);
  }
  backfillSubpathInfo(specifiers, config.entries, entryIndexByPath, subpathInfo);

  // Capture every real source file rolldown consumed (skipping the
  // synthetic merged virtual id) so the watch hook can match changed
  // files against the bundle's input set.
  const inputFiles = new Set<string>();
  const ids = entryChunk.moduleIds;
  for (let i = 0, len = ids.length; i < len; ++i) {
    const id = ids[i] as string;
    if (id.charCodeAt(0) !== 0) {
      inputFiles.add(id);
    }
  }

  return {
    name: config.name,
    file,
    subpaths: subpathInfo,
    inputFiles,
  };
}

/**
 * Find the single emitted entry chunk in rolldown's output. With one input
 * we expect exactly one entry chunk; if a custom configurer added more
 * inputs we take the first entry chunk seen.
 */
function findEntryChunk(
  output: ReadonlyArray<{ type: string; isEntry?: boolean; moduleIds?: string[] }>
): { moduleIds: readonly string[] } | undefined {
  for (let i = 0, len = output.length; i < len; ++i) {
    const item = output[i] as (typeof output)[number];
    if (item.type === "chunk" && item.isEntry) {
      return { moduleIds: item.moduleIds ?? [] };
    }
  }
  return undefined;
}

/**
 * Make sure every declared specifier has an entry in `subpathInfo` even if
 * the merge plugin's buildEnd didn't see its module (defensive — covers
 * user-supplied rolldown configurers that bypass the merge plugin).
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
    const entryPath = entries[specifier];
    const entryIndex = (entryPath !== undefined ? entryIndexByPath.get(entryPath) : undefined) ?? 0;
    subpathInfo.set(specifier, { exports: [], entryIndex, hasDefault: false, wildcards: false });
  }
}
