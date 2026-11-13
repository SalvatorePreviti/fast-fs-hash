import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { RolldownOptions } from "rolldown";

import type {
  BuiltBundle,
  PrecookedAlias,
  PrecookedBundleConfig,
  PrecookedRolldownOptions,
  PrecookedTarget,
  ResolvedConditions,
  ResolvedSourceMaps,
  RolldownConfigure,
  SubpathsOption,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import type { SiblingPackage } from "./dependency-graph.ts";
import { INTRINSICS_DEFINE } from "./intrinsics.ts";
import { loadRolldown } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { buildMergePlugin, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { importSpecifier, relativeUnder } from "./path-utils.ts";
import {
  buildAliasPlugin,
  buildEmptyCssPlugin,
  buildExternalsPlugin,
  buildIntrinsicsPlugin,
  buildNativeAddonPlugin,
  buildRuntimeSourcesPlugin,
  RUNTIME_GLOBAL,
  buildResolutionPlugin,
  cjsResolutionPredicate,
} from "./plugins.ts";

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
  readNearestPackageJson: ReadNearestPackageJson,
): Promise<PrecookedBundleConfig> {
  const subpathsOpt: SubpathsOption = config.subpaths ?? false;
  if (subpathsOpt === false) {
    return config;
  }

  const allowList = Array.isArray(subpathsOpt) ? subpathsOpt : null;
  const allowSet = allowList ? new Set(allowList) : null;
  const expanded: Record<string, string> = { ...config.entries };
  const tasks: Promise<void>[] = [];
  const entries = config.entries;
  const specifiers = Object.keys(entries);
  // Seeded with caller entries so they win and neither pass re-resolves them.
  const queued = new Set<string>(Object.keys(expanded));

  const queueResolve = (importerDir: string, subSpecifier: string): void => {
    if (queued.has(subSpecifier)) {
      return;
    }
    queued.add(subSpecifier);
    tasks.push(
      resolveSubpath(importerDir, subSpecifier).then((resolved) => {
        if (resolved) {
          expanded[subSpecifier] = resolved;
        }
      }),
    );
  };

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
      // Skip "." (root), non-"./" keys, and `*` patterns — a literal `*` can't
      // be resolved; concrete pattern subpaths arrive via the allow-list pass.
      if (
        exportKey === "." ||
        exportKey.charCodeAt(0) !== DOT ||
        exportKey.charCodeAt(1) !== SLASH ||
        exportKey.includes("*")
      ) {
        continue;
      }
      const subpathSuffix = exportKey.slice(2);
      if (allowSet && !allowSet.has(subpathSuffix)) {
        continue;
      }
      queueResolve(pkg.dir, specifier + "/" + subpathSuffix);
    }
  }

  // Allow-list pass: resolve each named suffix against every entry's package.
  // Unlike the export-key scan this covers `./*` PATTERN exports (the resolver
  // expands them) and packages with no `exports` field — but only for suffixes
  // the user named, so a broad `./*` can't bloat the merged chunk.
  if (allowList) {
    for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
      const specifier = specifiers[i] as string;
      const entryPath = entries[specifier] as string;
      const pkg = readNearestPackageJson(entryPath);
      const importerDir = pkg ? pkg.dir : dirname(entryPath);
      for (let k = 0, aLen = allowList.length; k < aLen; ++k) {
        queueResolve(importerDir, specifier + "/" + (allowList[k] as string));
      }
    }
  }

  await Promise.all(tasks);
  return { ...config, entries: expanded };
}

export interface BuildBundleOptions {
  globalConfigure: RolldownConfigure | undefined;
  /** Handle-level transitive-packages default; per-bundle wins. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Handle-level aliases; this bundle's own are appended after. */
  handleAliases: readonly PrecookedAlias[] | undefined;
  /** Normalized source-map config (mode + disk-emission knobs). */
  sourceMaps: ResolvedSourceMaps;
  /** Normalized extra export conditions, composed across handle and bundle. */
  conditions: ResolvedConditions;
  /** Target runtime — selects rolldown's platform and its export conditions. */
  target: PrecookedTarget;
  /** Absolute path for the merged bundle artifact. */
  file: string;
  /** This handle's cache directory — the root a cross-bundle proxy import is made relative to. */
  cacheDir: string;
  /** Portability boundary: an external under it is emitted relative to `file`, not absolutely. */
  projectRoot: string;
  /** Specifier -> owning bundle for every sibling NOT depended on; importing one throws. */
  siblingSpecifiers: ReadonlyMap<string, string> | undefined;
  /** Makes an undeclared cross-bundle import an edge rather than an error. See the externals plugin. */
  siblingEntry: ((specifier: string, owner: string) => Promise<string>) | undefined;
  /** Package -> owning sibling, for a specifier reaching inside one. See the externals plugin. */
  siblingPackages: ReadonlyMap<string, SiblingPackage> | undefined;
  /** Resolves a module inside a sibling's package to that sibling's proxy. See the externals plugin. */
  siblingModule: ((specifier: string, owner: string, file: string) => Promise<string | undefined>) | undefined;
  /** Reports a deep sibling import that had to be inlined — a second copy of that package. */
  onUndeclaredSubpath: ((specifier: string, owner: string, reason: string) => void) | undefined;
  readNearestPackageJson: ReadNearestPackageJson;
  /** Files whose modules read and run their current text at run time (see `buildRuntimeSourcesPlugin`); empty: none. */
  runtimeSources: ReadonlySet<string>;
  /**
   * Extra absolute paths folded into `built.inputFiles` so the watcher reacts
   * to them (per-bundle `extraInputFiles` + project markers). `null` to skip.
   */
  watchExtras: readonly string[] | null;
}

/** `\0` tells rollup-style plugins to leave the id alone; `virtual:precook:`
 *  matches the user-facing proxy ids. */
const MERGED_INPUT_PREFIX = `\0${VIRTUAL_PREFIX}merged:`;

/** The worker runtime, imported by a node artifact's own prologue for the stack remap. A path, not a bare
 *  specifier: `cacheDir` is configurable and need not sit under a `node_modules` that can reach this
 *  package. */
const SETUP_IMPL = fileURLToPath(new URL("./precooked-runtime.mjs", import.meta.url));

/** {@link SETUP_IMPL} as the prologue imports it from outside `projectRoot` (a linked checkout, another
 *  node_modules root). */
const SETUP_SPECIFIER = importSpecifier(SETUP_IMPL);

/** Shared so every bundle's two minify sections point at the same object. */
const KEEP_NAMES = { function: true, class: true } as const;

/** Relative when this package sits under the consumer's root, which a normal install does — same rule
 *  as the externals. A linked checkout is outside it, where absolute is the only stable answer. */
const setupIntro = (allExternal: boolean, outDir: string, projectRoot: string): string =>
  `import { installPrecookedSourceMaps as __precookedInstall } from ${JSON.stringify(
    relativeUnder(projectRoot, outDir, SETUP_IMPL) ?? SETUP_SPECIFIER,
  )};\n__precookedInstall(${allExternal});\n`;

/** The prologue compiling the stubbed ES runtime sources before the artifact's code runs; empty for none. */
const runtimeSourcesIntro = (stubbed: ReadonlySet<string>, prepared: ReadonlySet<string>): string =>
  stubbed.size === 0
    ? ""
    : `import * as __precookedRuntime from ${JSON.stringify(SETUP_SPECIFIER)};\n` +
      `await __precookedRuntime.precookedPrepareRuntimeSources(${JSON.stringify([...prepared])});\n` +
      `globalThis[${JSON.stringify(RUNTIME_GLOBAL)}] = __precookedRuntime;\n`;

export async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, sourceMaps, conditions, target, file, watchExtras } = opts;
  const readNearestPackageJson = opts.readNearestPackageJson;
  const emitSourceMap = sourceMaps.mode !== "none";
  const { name, entries, transitivePackages: perBundleTransitive, rolldown: perBundleRolldown } = config;
  const preservePaths = config.preservePaths !== false;
  // One rolldown bundle whose input is a synthetic module re-exporting every
  // entry; per-specifier proxies (lazy, in the load hook) re-export their own names.
  const mergedInputId = MERGED_INPUT_PREFIX + name;

  const subpathInfo = new Map<string, SubpathInfo>();
  const moduleSubpaths = new Map<string, SubpathInfo>();
  // `subpaths` opts into cherry-pick: the merge plugin walks the reachable graph
  // in the single build and exposes every module (Reading B).
  const cherryPick = config.subpaths !== undefined && config.subpaths !== false;
  // Populated by the externals plugin during the build; the merge walk consults
  // it to skip externals (`this.load` on an external hangs).
  const externalIds = new Set<string>();

  // "hidden" drops the //# sourceMappingURL= directive so vite doesn't warn
  // "outside its package" on every load; our worker setup reads <file>.map
  // directly. Only external consumers (devtools, Sentry) need the directive.
  const sourcemap = !emitSourceMap ? false : sourceMaps.includeSourceMappingURL ? true : "hidden";

  // Handle-level first, then this bundle's — the bundle's own alias wins a tie by matching earlier.
  const aliases = [...(opts.handleAliases ?? []), ...(config.aliases ?? [])];
  const plugins: RolldownOptions["plugins"] = [
    buildMergePlugin({
      entries,
      mergedInputId,
      subpathInfo,
      moduleSubpaths: cherryPick ? moduleSubpaths : undefined,
      externalIds,
      readNearestPackageJson,
    }),
    buildExternalsPlugin({
      name,
      entries,
      aliases,
      target,
      outDir: dirname(file),
      cacheDir: opts.cacheDir,
      projectRoot: opts.projectRoot,
      siblingSpecifiers: opts.siblingSpecifiers,
      siblingEntry: opts.siblingEntry,
      onImport: config.onImport,
      siblingPackages: opts.siblingPackages,
      siblingModule: opts.siblingModule,
      onUndeclaredSubpath: opts.onUndeclaredSubpath,
      perBundle: perBundleTransitive,
      handleLevel: handleTransitivePackages,
      externalIds,
      readNearestPackageJson,
    }),
    buildNativeAddonPlugin(externalIds),
  ];
  /** The runtime sources this build stubbed, and the ES ones the artifact's prologue compiles before its code runs. */
  const stubbedSources = new Set<string>();
  const preparedSources = new Set<string>();
  if (opts.runtimeSources.size > 0) {
    plugins.unshift(buildRuntimeSourcesPlugin(opts.runtimeSources, stubbedSources, preparedSources));
  }
  if (aliases.length > 0) {
    // Ahead of the merge plugin, as vite's alias plugin runs ahead of resolution.
    plugins.unshift(buildAliasPlugin(aliases));
  }
  const cjsResolution = cjsResolutionPredicate(config.cjsResolution);
  if (conditions.names.length > 0 || cjsResolution) {
    plugins.push(buildResolutionPlugin({ target, conditions, cjsResolution }));
  }
  if (config.css === "empty") {
    plugins.push(buildEmptyCssPlugin());
  }
  // Loaded up front so the intrinsics plugin can prepend its banner through
  // rust's MagicString: the sourcemap then stays exact on line 1, where a plain
  // concat with `map: null` loses column fidelity.
  const { rolldown, RolldownMagicString } = await loadRolldown();
  if (preservePaths) {
    plugins.push(buildIntrinsicsPlugin(RolldownMagicString));
  }
  const defaults: PrecookedRolldownOptions = {
    input: mergedInputId,
    // Moves source-map generation for the intrinsics banner onto a rust
    // background thread. Experimental: rolldown may change it in a minor, but a
    // user `configure` that drops it only loses the parallelism — the plugin
    // still returns a valid MagicString.
    experimental: { nativeMagicString: true },
    // Drives rolldown's export conditions (and the `browser` package.json field),
    // so a package's browser variant is what client runtimes get. The intrinsics
    // runtime is already universal (self-detects `process`) and needs no switch.
    platform: target,
    // Rolldown's default relativizes an absolute external whose source was relative — against the
    // ARTIFACT's dir, not the importer's, so a native addon silently resolves to nothing. Externals
    // are named by absolute path here precisely so the artifact can live anywhere.
    makeAbsoluteExternalsRelative: false,
    // A stylesheet as its text: a real module, so the build tracks it as an input like any source.
    ...(config.css === "inline" ? { moduleTypes: { ".css": "text" as const } } : {}),
    logLevel: "warn",
    plugins,
    optimization: { inlineConst: { mode: "smart", pass: 1 }, pifeForModuleWrappers: true },
    output: {
      format: "esm",
      sourcemap,
      // Installs the stack remap from the artifact itself. A vitest setup file cannot: vitest builds
      // `inlineFiles` from `setupFiles` and checks it BEFORE `server.deps.external`, so one would be
      // fetched and transformed by vite once per test file. The artifact is already external, loads
      // once per realm, and loads exactly when there is something to remap. Node-only — a browser
      // artifact has no `createRequire`/`process` to remap with.
      ...(emitSourceMap && target === "node"
        ? {
            intro: () =>
              setupIntro(sourceMaps.mode === "all-external", dirname(file), opts.projectRoot) +
              runtimeSourcesIntro(stubbedSources, preparedSources),
          }
        : opts.runtimeSources.size > 0
          ? { intro: () => runtimeSourcesIntro(stubbedSources, preparedSources) }
          : {}),
      // `polyfillRequire` is deliberately LEFT ON. Rolldown's fallback is anchored at the artifact,
      // so the intrinsics transform points a file's computed `require` at the file's own — but it is
      // not a redundant safety net, it is the only `require` some modules get: `preservePaths: false`
      // installs no banner at all, and a literal `require("x")` rolldown cannot resolve (an optional
      // dep in a try/catch) stays a runtime call the transform leaves alone. Turning it off cost
      // a large suite 580 workers, every one of them "require is not defined".
      // One merged chunk is the invariant: this inlines internal `import()`
      // instead of splitting into sibling chunks (each a fresh worker disk read
      // + parse, defeating the point); external dynamic imports stay external.
      codeSplitting: false,
      sourcemapExcludeSources: !sourceMaps.includeSourcesContent,
      externalLiveBindings: false,
      // Mirrors vite's dep-cache; `comments.annotation` left so `@__PURE__` survives.
      comments: { legal: false, annotation: true, jsdoc: false },
      // Mangles the merged↔entries cross-file re-exports; the hand-written proxy is unaffected.
      minifyInternalExports: true,
      minify: {
        // keepNames, always — including for `vendor`. Mangling them saves ~0.4ms per worker on a 3 MB
        // artifact and rewrites every `Function.prototype.name` in it: a precooked jsdom reports
        // `el.constructor.name === "d"`, and the tests that branch on a DOM constructor's name fail.
        compress: { keepNames: KEEP_NAMES, joinVars: true, unused: true },
        mangle: { keepNames: KEEP_NAMES, toplevel: true },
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
  const bundle = await rolldown(inputOptions);
  // close() in finally so a write failure doesn't leak the native instance.
  let output: Awaited<ReturnType<typeof bundle.write>>["output"];
  try {
    output = (await bundle.write(finalOutputOptions)).output;
  } finally {
    await bundle.close();
  }
  const entryChunk = findEntryChunk(output);
  if (!entryChunk) {
    throw new Error(`vite-plugin-precooked: bundle "${name}" produced no entry chunk`);
  }
  const entryModuleIds = entryChunk.moduleIds ?? [];

  // The package's own bundled source files (skip the synthetic `\0` merged id).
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

  return {
    name: config.name,
    file,
    // `chunk.map`, not the `sourceMaps` setting: a chunk with no mapped content produces neither,
    // whatever was asked for. Tracking a `.map` nothing wrote is a cache that can never hit.
    sourceMapFile: entryChunk.map != null ? file + ".map" : undefined,
    subpaths: subpathInfo,
    moduleSubpaths,
    inputFiles,
    fromCache: false,
  };
}

/** One output entry, narrowed to what this module reads off it. */
interface OutputEntry {
  type: "chunk" | "asset";
  isEntry?: boolean | undefined;
  moduleIds?: string[] | undefined;
  map?: unknown;
}

function findEntryChunk(output: readonly OutputEntry[]): OutputEntry | undefined {
  for (let i = 0, len = output.length; i < len; ++i) {
    const item = output[i] as OutputEntry;
    if (item.type === "chunk" && item.isEntry) {
      return item;
    }
  }
  return undefined;
}
