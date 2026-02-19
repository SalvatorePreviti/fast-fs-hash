/**
 * Vite build configuration assembly and output processing for fused packages.
 *
 * Extracted from {@link FusedPackage} to keep the class focused on
 * lifecycle, resolution, and state management.
 * @internal
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { initSync as initCjsLexer, parse as parseCjsExports } from "cjs-module-lexer";
import type { InlineConfig, Plugin, Rollup } from "vite";
import { mergeConfig } from "vite";
import { eventTypes } from "../events";
import type { BuildPackageOptions, FuseExternalOption, LoadBundleResult, ProcessChunksResult } from "../types";
import { deduplicateSorted } from "../utils/utils";
import type { FusedPackage } from "./FusedPackage";

const MULTI_ENTRY_ID = "\0vite-fuse:multi-entry";

// ── External option compilation ──────────────────────────────────────

/**
 * A compiled external checker.  Returns `true` (external), `false` (bundle),
 * or `undefined` (no opinion — fall through to default / next layer).
 */
type ExternalChecker = (source: string, importer: string | undefined, isResolved: boolean) => boolean | undefined;

/**
 * Compiles a {@link FuseExternalOption} into a fast checker function.
 *
 * Strings with a `"!"` prefix populate the "bundle" set.
 * `Record<string, boolean>` entries populate bundle (`false`) or external
 * (`true`) sets.  Strings, RegExps, and arrays are split into positive /
 * negative sets for O(1) or O(n-regexps) lookups.  Functions are kept as-is.
 *
 * Returns `null` when the option is empty / undefined.
 */
function compileExternal(option: FuseExternalOption | undefined): ExternalChecker | null {
  if (option == null) {
    return null;
  }

  // Callback — wrap so it returns `undefined` instead of void/null.
  if (typeof option === "function") {
    return (source, importer, isResolved) => {
      const r = option(source, importer, isResolved);
      return r === true ? true : r === false ? false : undefined;
    };
  }

  // Record<string, boolean>
  if (typeof option === "object" && !Array.isArray(option) && !(option instanceof RegExp)) {
    const bundleExact = new Set<string>();
    const externalExact = new Set<string>();
    for (const [key, val] of Object.entries(option)) {
      (val ? externalExact : bundleExact).add(key);
    }
    if (bundleExact.size === 0 && externalExact.size === 0) {
      return null;
    }
    return (source) => {
      // Check exact and prefix match (e.g. "react" matches "react/jsx-runtime").
      const bare = source[0] !== "." && source[0] !== "/" && source[0] !== "\0";
      if (bare) {
        const pkgName =
          source[0] === "@" ? source.slice(0, source.indexOf("/", source.indexOf("/") + 1)) : source.split("/")[0];
        if (bundleExact.has(pkgName)) {
          return false;
        }
        if (externalExact.has(pkgName)) {
          return true;
        }
      }
      if (bundleExact.has(source)) {
        return false;
      }
      if (externalExact.has(source)) {
        return true;
      }
      return undefined;
    };
  }

  // Normalise single string / RegExp into an array for uniform handling.
  const items: readonly (string | RegExp)[] = Array.isArray(option) ? option : [option];
  if (items.length === 0) {
    return null;
  }

  const bundleExact = new Set<string>();
  const externalExact = new Set<string>();
  const regexps: RegExp[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      if (item[0] === "!") {
        bundleExact.add(item.slice(1));
      } else {
        externalExact.add(item);
      }
    } else {
      regexps.push(item);
    }
  }

  return (source) => {
    if (bundleExact.has(source)) {
      return false;
    }
    if (externalExact.has(source)) {
      return true;
    }
    for (const re of regexps) {
      if (re.test(source)) {
        return true;
      }
    }
    return undefined;
  };
}

/**
 * Builds the final Rollup `external` callback for a package build.
 *
 * Layers:
 * 1. Per-package {@link FuseExternalOption} (highest priority).
 * 2. Global {@link FuseExternalOption}.
 * 3. Default: bare specifiers are **externalized**.
 *
 * Virtual modules (`\0`), relative / absolute imports, and already-resolved
 * ids are never externalized by the default layer — only by explicit user
 * entries.
 */
function buildExternalFn(
  pkgExternal: FuseExternalOption | undefined,
  globalExternal: FuseExternalOption | undefined
): Rollup.ExternalOption {
  const pkgCheck = compileExternal(pkgExternal);
  const globalCheck = compileExternal(globalExternal);

  return (source: string, importer: string | undefined, isResolved: boolean) => {
    // Virtual modules / relative / absolute / already-resolved — these are
    // part of the package being bundled.  Only explicit user entries apply.
    if (source[0] === "\0" || source[0] === "." || source[0] === "/" || isResolved) {
      const r1 = pkgCheck?.(source, importer, isResolved);
      if (r1 !== undefined) {
        return r1;
      }
      const r2 = globalCheck?.(source, importer, isResolved);
      if (r2 !== undefined) {
        return r2;
      }
      return undefined;
    }

    // Bare specifier — per-package wins, then global, then default external.
    const r1 = pkgCheck?.(source, importer, isResolved);
    if (r1 !== undefined) {
      return r1;
    }
    const r2 = globalCheck?.(source, importer, isResolved);
    if (r2 !== undefined) {
      return r2;
    }
    return true; // default: externalize bare specifiers
  };
}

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

  // Build the merged external function: per-package > global > default (externalize bare specifiers).
  const external = buildExternalFn(pkg.config.external, pkg.owner.options.external);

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
    // Inherit parent's external dependencies so fused sub-builds respect them.
    const parentExternal = rcBuild?.rollupOptions?.external;
    if (parentExternal != null) {
      inherited.build = { ...inherited.build, rollupOptions: { external: parentExternal } };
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

  // Replace __dirname/__filename in CJS sources with their actual resolved
  // paths before @rollup/plugin-commonjs processes them.  Without this,
  // all modules in the bundle share a single __dirname derived from the
  // output file's import.meta.url.  With this, each module retains its
  // original source directory/file path — making the plugin transparent.
  plugins.push({
    name: "vf-dirname",
    enforce: "pre",
    transform(code, id) {
      const hasDirname = code.includes("__dirname");
      const hasFilename = code.includes("__filename");
      if (!hasDirname && !hasFilename) {
        return null;
      }
      const qIdx = id.indexOf("?");
      const filePath = qIdx >= 0 ? id.slice(0, qIdx) : id;
      if (!path.isAbsolute(filePath)) {
        return null;
      }
      let result = code;
      if (hasDirname) {
        result = result.replace(/(?<!\.\s*)\b__dirname\b/g, JSON.stringify(path.dirname(filePath)));
      }
      if (hasFilename) {
        result = result.replace(/(?<!\.\s*)\b__filename\b/g, JSON.stringify(filePath));
      }
      return result !== code ? { code: result, map: null } : null;
    },
  });

  const output: Record<string, unknown> = {
    entryFileNames: basename,
    inlineDynamicImports: true,
    freeze: false,
  };

  const rollupOptions: Record<string, unknown> = {
    treeshake: false,
    external,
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
    // Use "auto" so @rollup/plugin-commonjs only wraps CJS modules that have
    // cyclic dependencies.  The default (true) wraps everything in a require
    // wrapper which disables syntheticNamedExports, breaking
    // `import { foo } from "cjs-pkg"` patterns.
    commonjsOptions: { strictRequires: "auto" as const },
  };

  rollupOptions.input = resolvedEntry;
  rollupOptions.preserveEntrySignatures = "allow-extension";
  output.format = "es";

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
      // Add named re-exports for CJS modules before capturing output.
      // @rollup/plugin-commonjs wraps CJS in a facade that only exports
      // `default`.  We detect this pattern via syntheticNamedExports on the
      // original module and rewrite the entry chunk to also export the
      // individual named bindings — matching Vite's own CJS interop.
      addCjsNamedReexports(
        bundle as Record<string, Rollup.OutputChunk | Rollup.OutputAsset>,
        this as unknown as Rollup.PluginContext
      );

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
    // Extend Vite's default resolve.extensions with .cts and .cjs so that
    // TypeScript CJS (.cts) and plain CJS (.cjs) files are resolved and
    // transformed by esbuild automatically.
    resolve: { extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"] },
    ssr: isNodePlatform ? { noExternal: true } : undefined,
    esbuild: { include: /\.[cm]?[jt]sx?$/, minifyIdentifiers: false, minifyWhitespace: true, minifySyntax: true },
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
 * Adds named re-exports to CJS entry chunks that only export `default`.
 *
 * `@rollup/plugin-commonjs` wraps CJS modules in a facade
 * (`?commonjs-entry`) that only explicitly exports `default`.
 * Named properties from `module.exports` are available as synthetic
 * named exports within the Rollup graph, but they don't appear in the
 * final output — breaking `import { foo } from "cjs-pkg"` patterns.
 *
 * {@link discoverCjsExportNames} statically analyses the original CJS
 * source with `cjs-module-lexer` — the same lexer Node.js uses internally
 * for CJS named export detection, without executing the code.
 *
 * {@link addCjsNamedReexports} detects that pattern and appends explicit
 * named re-exports: `const{a:__vfx_a,...}=DEF;export{__vfx_a as a,...};`
 * using `__vfx_`-prefixed aliases to avoid shadowing module-level declarations.
 */

/**
 * Statically discover named exports from a CJS source file using
 * `cjs-module-lexer`.  Follows one level of re-exports when the entry
 * itself has none (e.g. `react/index.js` → `./cjs/react.development.js`).
 * Returns only valid JS identifier names, excluding `default` and `__esModule`.
 */
function discoverCjsExportNames(filePath: string): string[] {
  initCjsLexer();
  const source = readFileSync(filePath, "utf8");
  let { exports: cjsExports, reexports } = parseCjsExports(source);

  if (cjsExports.length === 0 && reexports.length > 0) {
    const dir = path.dirname(filePath);
    for (let i = 0, len = reexports.length; i < len; ++i) {
      try {
        const reSource = readFileSync(path.resolve(dir, reexports[i]), "utf8");
        const reParsed = parseCjsExports(reSource);
        cjsExports = cjsExports.concat(reParsed.exports);
      } catch {
        // Can't resolve/parse reexport → skip.
      }
    }
  }

  return cjsExports.filter(
    (k) => k !== "default" && k !== "__esModule" && /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(k)
  );
}

/**
 * Post-processes the Rollup bundle to add explicit named re-exports for
 * CJS entry chunks.  `@rollup/plugin-commonjs` wraps CJS in a facade that
 * only exports `default`; this function appends
 * `const{name:__vfx_name,...}=VAR; export{__vfx_name as name,...};`
 * using static analysis from `cjs-module-lexer` (no code execution).
 *
 * Uses `__vfx_`-prefixed aliases to avoid shadowing module-level
 * declarations already in the chunk scope.
 */
function addCjsNamedReexports(
  bundle: Record<string, Rollup.OutputChunk | Rollup.OutputAsset>,
  ctx: Rollup.PluginContext
): void {
  for (const key in bundle) {
    const chunk = bundle[key];
    if (chunk.type !== "chunk" || !chunk.isEntry) {
      continue;
    }

    // Only process chunks whose sole export is `default`.
    const { exports: chunkExports, facadeModuleId } = chunk;
    if (!facadeModuleId || chunkExports.length !== 1 || chunkExports[0] !== "default") {
      continue;
    }

    // Detect @rollup/plugin-commonjs facade: `?commonjs-entry` suffix.
    const cjsSuffix = "?commonjs-entry";
    if (!facadeModuleId.endsWith(cjsSuffix)) {
      continue;
    }

    // Verify the original CJS module has syntheticNamedExports.
    const origId = facadeModuleId.slice(0, -cjsSuffix.length);
    const origInfo = ctx.getModuleInfo(origId);
    if (!origInfo?.syntheticNamedExports) {
      continue;
    }

    let exportNames: string[];
    try {
      exportNames = discoverCjsExportNames(origId);
    } catch {
      continue;
    }
    if (exportNames.length === 0) {
      continue;
    }

    // Locate the `export{VAR as default}` statement and append named re-exports.
    const match = /export\{(\w+) as default\}/.exec(chunk.code);
    if (!match) {
      continue;
    }

    const defaultVar = match[1];
    const aliases = exportNames.map((n) => `${n}:__vfx_${n}`);
    const aliasedExports = exportNames.map((n) => `__vfx_${n} as ${n}`);
    const suffix = `\nconst{${aliases.join(",")}}=${defaultVar};export{${aliasedExports.join(",")}};`;

    // Append before the sourceMappingURL comment if present.
    const smIdx = chunk.code.lastIndexOf("//# sourceMappingURL=");
    if (smIdx >= 0) {
      chunk.code = `${chunk.code.slice(0, smIdx)}${suffix}\n${chunk.code.slice(smIdx)}`;
    } else {
      chunk.code += suffix;
    }
  }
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
