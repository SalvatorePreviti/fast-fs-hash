import { basename, dirname } from "node:path";
import type { RolldownOptions } from "rolldown";
import type {
  BuiltBundle,
  PrecookedBundleConfig,
  ResolvedSourceMaps,
  RolldownConfigure,
  SubpathsOption,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { INTRINSICS_DEFINE } from "./intrinsics.ts";
import { loadRolldown } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { buildMergePlugin, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { buildExternalsPlugin, buildIntrinsicsPlugin } from "./plugins.ts";

// Char codes for the "./" subpath prefix check (avoids substring alloc).
const DOT = 46;
const SLASH = 47;

/**
 * For each entry, enumerate its package.json `exports` keys and add
 * `specifier/subpath → entryPath` pairs (filtered by the bundle's
 * `subpaths` option). Caller-provided entries always win. Resolution
 * is delegated to rolldown's `ResolverFactory`.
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
  /** Normalized source-map config (mode + disk-emission knobs). */
  sourceMaps: ResolvedSourceMaps;
  /** Absolute path for the merged bundle artifact. */
  file: string;
  readNearestPackageJson: ReadNearestPackageJson;
  /**
   * Extra absolute paths folded into `built.inputFiles` so the watcher
   * reacts to them too. Typically: per-bundle `extraInputFiles` +
   * project markers. `null` to skip.
   */
  watchExtras: readonly string[] | null;
}

export async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, sourceMaps, file, readNearestPackageJson, watchExtras } = opts;
  const emitSourceMap = sourceMaps.mode !== "none";
  // Hoist config fields the body reads multiple times.
  const { name, entries, transitivePackages: perBundleTransitive, rolldown: perBundleRolldown } = config;
  const preservePaths = config.preservePaths !== false;
  // One rolldown bundle, input = synthetic merged module re-exporting
  // every entry. Per-specifier proxies (built lazily by the plugin's
  // load hook) re-export only the names each specifier owns.
  const specifiers = Object.keys(entries);
  const internalSpecifiers = new Set<string>(specifiers);
  // `\0` prefix + `virtual:` convention: the null byte tells rollup-style
  // plugins to leave the id alone, the `virtual:precook:` namespace
  // matches the user-facing proxy ids served by the precooked plugin.
  const mergedInputId = "\0" + VIRTUAL_PREFIX + "merged:" + name;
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
      perBundle: perBundleTransitive,
      handleLevel: handleTransitivePackages,
    }),
  ];
  if (preservePaths) {
    plugins.push(buildIntrinsicsPlugin());
  }

  // `"hidden"` suppresses the `//# sourceMappingURL=` comment. Otherwise
  // vite reads our map on every load and warns "points to a source file
  // outside its package" for each original source — our worker setup
  // file reads `<file>.map` directly so the directive is only useful to
  // external consumers (devtools, Sentry) that have to opt back in.
  const sourcemap = !emitSourceMap ? false : sourceMaps.includeSourceMappingURL ? true : "hidden";

  const defaults: RolldownOptions = {
    input: mergedInputId,
    platform: "node",
    logLevel: "warn",
    plugins,
    optimization: { inlineConst: { mode: "smart", pass: 1 }, pifeForModuleWrappers: true },
    output: {
      format: "esm",
      sourcemap,
      sourcemapExcludeSources: !sourceMaps.includeSourcesContent,
      externalLiveBindings: false,
      // Mirrors vite's dep-cache (`legalComments: "none"`).
      // `comments.annotation` left so `@__PURE__` markers survive.
      comments: { legal: false, annotation: true, jsdoc: false },
      // Mangles the merged↔entries cross-file re-exports. Proxy
      // surface (hand-written ESM string) is unaffected.
      minifyInternalExports: true,
      // Top-level `var` is faster than `let`/`const` at evaluation in
      // long-lived vitest workers; safe under Node 22+.
      topLevelVar: true,
      minify: {
        // `keepNames`: error.stack stays readable when source maps are off.
        compress: { keepNames: { function: true, class: true } },
        mangle: { keepNames: { function: true, class: true }, toplevel: true },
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
  if (perBundleRolldown) {
    resolved = perBundleRolldown(resolved);
  }

  const { output: outputOptions, ...inputOptions } = resolved;
  // Pin rolldown's output to exactly `file` so resolveId can return it
  // verbatim and Node imports it directly. Sibling map gets `.map`.
  const finalOutputOptions = { ...outputOptions, dir: dirname(file), entryFileNames: basename(file) };

  const { rolldown } = await loadRolldown();
  const bundle = await rolldown(inputOptions);
  // bundle.close() in finally so write() failures don't leak the
  // native rolldown instance (pins handles + a worker thread).
  let writeResult: Awaited<ReturnType<typeof bundle.write>>;
  try {
    writeResult = await bundle.write(finalOutputOptions);
  } finally {
    await bundle.close();
  }
  const { output } = writeResult;

  const entryModuleIds = findEntryModuleIds(output);
  if (!entryModuleIds) {
    throw new Error(`vite-plugin-precooked: bundle "${name}" produced no entry chunk`);
  }

  // Source files rolldown consumed (skip synthetic `\0` ids) + any
  // watchExtras, in one allocation.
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
