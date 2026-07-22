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
 * Expands each entry's package.json `exports` into `specifier/subpath →
 * path` pairs (filtered by the `subpaths` option). Caller entries win.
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
   * Extra absolute paths folded into `built.inputFiles` so the watcher reacts
   * to them (per-bundle `extraInputFiles` + project markers). `null` to skip.
   */
  watchExtras: readonly string[] | null;
}

export async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, sourceMaps, file, readNearestPackageJson, watchExtras } = opts;
  const emitSourceMap = sourceMaps.mode !== "none";
  const { name, entries, transitivePackages: perBundleTransitive, rolldown: perBundleRolldown } = config;
  const preservePaths = config.preservePaths !== false;
  // One rolldown bundle whose input is a synthetic module re-exporting every
  // entry; per-specifier proxies (lazy, in the load hook) re-export their own names.
  const specifiers = Object.keys(entries);
  const internalSpecifiers = new Set<string>(specifiers);
  // `\0` tells rollup-style plugins to leave the id alone; `virtual:precook:`
  // matches the user-facing proxy ids.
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
  const moduleSubpaths = new Map<string, SubpathInfo>();

  // "hidden" drops the //# sourceMappingURL= directive so vite doesn't warn
  // "outside its package" on every load; our worker setup reads <file>.map
  // directly. Only external consumers (devtools, Sentry) need the directive.
  const sourcemap = !emitSourceMap ? false : sourceMaps.includeSourceMappingURL ? true : "hidden";

  // Run one rolldown pass re-exporting `passEntryPaths` from the single merged
  // input. `write` persists the .mjs; pass 1 of the two-pass build only needs
  // the reachable module list, so it generates without touching disk.
  const runPass = async (
    passEntryPaths: readonly string[],
    passIndexByPath: ReadonlyMap<string, number>,
    passSubpathInfo: Map<string, SubpathInfo>,
    passModuleSubpaths: Map<string, SubpathInfo> | undefined,
    write: boolean
  ): Promise<readonly string[]> => {
    const plugins: RolldownOptions["plugins"] = [
      buildMergePlugin({
        entries,
        mergedInputId,
        uniqueEntryPaths: passEntryPaths,
        entryIndexByPath: passIndexByPath,
        subpathInfo: passSubpathInfo,
        moduleSubpaths: passModuleSubpaths,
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
        // Mirrors vite's dep-cache; `comments.annotation` left so `@__PURE__` survives.
        comments: { legal: false, annotation: true, jsdoc: false },
        // Mangles the merged↔entries cross-file re-exports; the hand-written proxy is unaffected.
        minifyInternalExports: true,
        // Top-level `var` evaluates faster than let/const in long-lived workers; safe on Node 22+.
        topLevelVar: true,
        minify: {
          // keepNames: error.stack stays readable when source maps are off.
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
    // Pin output to exactly `file` so resolveId returns it verbatim and Node imports it directly.
    const finalOutputOptions = { ...outputOptions, dir: dirname(file), entryFileNames: basename(file) };
    const { rolldown } = await loadRolldown();
    const bundle = await rolldown(inputOptions);
    // close() in finally so a write failure doesn't leak the native instance.
    let output: Awaited<ReturnType<typeof bundle.write>>["output"];
    try {
      const result = write ? await bundle.write(finalOutputOptions) : await bundle.generate(finalOutputOptions);
      output = result.output;
    } finally {
      await bundle.close();
    }
    const entryModuleIds = findEntryModuleIds(output);
    if (!entryModuleIds) {
      throw new Error(`vite-plugin-precooked: bundle "${name}" produced no entry chunk`);
    }
    return entryModuleIds;
  };

  // The package's own bundled source files (skip the synthetic `\0` merged id
  // and any externalized transitive deps).
  const sourceModulesOf = (ids: readonly string[]): string[] => {
    const out: string[] = [];
    for (let i = 0, len = ids.length; i < len; ++i) {
      const id = ids[i] as string;
      if (id.charCodeAt(0) !== 0) {
        out.push(id);
      }
    }
    return out;
  };

  const cherryPick = config.subpaths !== undefined && config.subpaths !== false;

  // Pass 1: declared entries, tree-shaken. Under cherry-pick we only need the
  // reachable module list, so this pass generates instead of writing.
  let sourceModules = sourceModulesOf(
    await runPass(uniqueEntryPaths, entryIndexByPath, subpathInfo, cherryPick ? undefined : moduleSubpaths, !cherryPick)
  );

  if (cherryPick) {
    // Pass 2: add every reachable module as a re-exported entry so a deep import
    // resolves through the shared chunk. Still one input → one chunk; still
    // tree-shaken (unreachable files never entered pass 1's graph).
    const passEntryPaths = uniqueEntryPaths.slice();
    const passIndexByPath = new Map(entryIndexByPath);
    for (let i = 0, len = sourceModules.length; i < len; ++i) {
      const m = sourceModules[i] as string;
      if (!passIndexByPath.has(m)) {
        passIndexByPath.set(m, passEntryPaths.length);
        passEntryPaths.push(m);
      }
    }
    subpathInfo.clear();
    sourceModules = sourceModulesOf(await runPass(passEntryPaths, passIndexByPath, subpathInfo, moduleSubpaths, true));
  }

  const inputFiles = new Set<string>(sourceModules);
  if (watchExtras !== null) {
    for (let i = 0, len = watchExtras.length; i < len; ++i) {
      inputFiles.add(watchExtras[i] as string);
    }
  }

  return { name: config.name, file, subpaths: subpathInfo, moduleSubpaths, inputFiles, fromCache: false };
}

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
