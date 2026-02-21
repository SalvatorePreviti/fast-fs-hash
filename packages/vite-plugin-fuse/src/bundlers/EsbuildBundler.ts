/**
 * esbuild-based bundler — an alternative to the Vite/Rollup build pipeline
 * for faster builds when the full Vite plugin ecosystem is not needed.
 *
 * Uses esbuild's `build()` API directly to produce a single-file bundle.
 * Roughly 1.5× faster than Vite's `build()` for typical Node.js library
 * packages because it skips Rollup's multi-pass pipeline, Vite's ~25
 * internal plugins, PostCSS config resolution, and per-file transform
 * chains.
 *
 * **Limitations vs. the Vite path:**
 * - No watch mode (falls back to Vite when `watch: true`).
 * - No Vite/Rollup plugin support — user `viteOptions.plugins` are ignored.
 * - Subpath bundling uses a simpler approach (no Rollup `getModuleInfo`).
 * - CJS named-export interop differs — esbuild wraps CJS differently than
 *   `@rollup/plugin-commonjs`.
 *
 * Requires the `esbuild` package to be installed (`npm install -D esbuild`).
 *
 * @see BaseBundler
 * @see ViteBundler
 * @see RolldownBundler
 */

import fs from "node:fs";
import path from "node:path";
import type * as esbuild from "esbuild";
import type { Rollup } from "vite";
import type { FusedPackage } from "../core/FusedPackage";
import { eventTypes } from "../events";
import type { BuildPackageOptions, LoadBundleResult, ProcessChunksResult, SubpathExportInfo } from "../types";
import { deduplicateSorted, isIdentifier } from "../utils/utils";
import { BaseBundler } from "./BaseBundler";

// ---------------------------------------------------------------------------
// Lazy esbuild import (static, shared across all instances)
// ---------------------------------------------------------------------------

/** Cached esbuild module — loaded lazily on first use, shared via static field. */
let _esbuild: typeof import("esbuild") | null = null;

async function getEsbuild(): Promise<typeof import("esbuild")> {
  if (_esbuild) {
    return _esbuild;
  }
  try {
    _esbuild = await import("esbuild");
  } catch {
    throw new Error(
      'vite-plugin-fuse: bundler "esbuild" requires the "esbuild" package. ' + "Install it with: npm install -D esbuild"
    );
  }
  return _esbuild;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Maps a file extension to the corresponding esbuild loader. */
function getEsbuildLoader(ext: string): esbuild.Loader {
  switch (ext) {
    case ".tsx":
      return "tsx";
    case ".ts":
    case ".mts":
    case ".cts":
      return "ts";
    case ".jsx":
      return "jsx";
    default:
      return "js";
  }
}

// ---------------------------------------------------------------------------
// esbuild plugins
// ---------------------------------------------------------------------------

/**
 * Builds an esbuild external-resolution plugin that uses a list of
 * compiled regexes to decide which imports are external.
 *
 * The list is `[internalRegex, ...externalPatterns]` from
 * {@link FusedPackage.externalList}.
 * Bare specifiers are external by default unless they match an internal rule.
 * Relative and absolute imports are only externalised when they match
 * an explicit external pattern.
 */
function buildExternalPlugin(externalList: readonly (string | RegExp)[]): esbuild.Plugin {
  return {
    name: "vf-external",
    setup(build) {
      const isExternal = (p: string): boolean => {
        for (let i = 0, len = externalList.length; i < len; ++i) {
          const entry = externalList[i];
          if (typeof entry === "string" ? p === entry || p.startsWith(entry + "/") : entry.test(p)) return true;
        }
        return false;
      };

      // Bare specifiers (not starting with . or /)
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === "entry-point") {
          return null;
        }
        return isExternal(args.path) ? { path: args.path, external: true } : null;
      });

      // Relative / absolute paths — only externalised when matching
      // an explicit external pattern.
      build.onResolve({ filter: /^[./]/ }, (args) => {
        if (args.kind === "entry-point") {
          return null;
        }
        return isExternal(args.path) ? { path: args.path, external: true } : null;
      });
    },
  };
}

/**
 * Builds an esbuild onLoad plugin that replaces path intrinsics
 * (`__dirname`, `__filename`, `import.meta.*`) with their per-file values.
 */
function buildIntrinsicsPlugin(esb: typeof import("esbuild")): esbuild.Plugin {
  return {
    name: "vf-intrinsics",
    setup(build) {
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        const code = await fs.promises.readFile(args.path, "utf8");

        const hasDirname = code.includes("__dirname");
        const hasFilename = code.includes("__filename");
        const hasImportMeta = code.includes("import.meta");
        if (!hasDirname && !hasFilename && !hasImportMeta) {
          return null;
        }

        const filePath = args.path;
        const dirPath = path.dirname(filePath);
        const define: Record<string, string> = {};
        let banner = "";

        if (hasDirname) {
          define.__dirname = JSON.stringify(dirPath);
        }
        if (hasFilename) {
          define.__filename = JSON.stringify(filePath);
        }
        if (hasImportMeta) {
          const url = `file://${filePath}`;
          define["import.meta.dirname"] = JSON.stringify(dirPath);
          define["import.meta.filename"] = JSON.stringify(filePath);
          define["import.meta.url"] = JSON.stringify(url);
          define["import.meta.resolve"] = "__vf_resolve";
          define["import.meta"] = "__vf_meta";

          banner =
            `var __vf_resolve = (s) => new URL(s, ${JSON.stringify(url)}).href,` +
            `__vf_meta = { dirname: ${JSON.stringify(dirPath)}, filename: ${JSON.stringify(filePath)}` +
            `, url: ${JSON.stringify(url)}, resolve: __vf_resolve };\n`;
        }

        const loader = getEsbuildLoader(path.extname(filePath).toLowerCase());

        const result = await esb.transform(code, {
          define,
          sourcemap: true,
          sourcefile: filePath,
          target: "esnext",
          minify: false,
          loader,
        });

        if (result.code === code || result.code === `${code}\n`) {
          return null;
        }

        return {
          contents: banner + result.code,
          loader,
        };
      });
    },
  };
}

/**
 * Builds re-export suffix lines for a single subpath entry point.
 * Generates individual prefixed re-exports for live ESM bindings
 * AND `export * as __vf$N` for the namespace fallback — matching
 * the Vite path's `FusedPackageSubpaths.buildReexportLines()`.
 */
function buildReexportLines(sub: SubpathExportInfo): string {
  const entryRef = JSON.stringify(sub.entryPoint);
  const nsKey = sub.namespaceKey;
  let result = "";

  let liveNamedExports = "";
  let hasLiveDefault = false;
  const bindings = sub.liveBindingExports;
  for (let i = 0, len = bindings.length; i < len; ++i) {
    const n = bindings[i];
    if (n === "default") {
      hasLiveDefault = true;
    } else if (isIdentifier(n)) {
      if (liveNamedExports.length > 0) {
        liveNamedExports += ", ";
      }
      liveNamedExports += n + " as " + nsKey + "$" + n;
    }
  }

  if (liveNamedExports.length > 0) {
    result += "export { " + liveNamedExports + " } from " + entryRef + ";\n";
  }
  if (hasLiveDefault) {
    result += "export { default as " + nsKey + "$default } from " + entryRef + ";\n";
  }
  result += "export * as " + nsKey + " from " + entryRef + ";\n";

  return result;
}

/**
 * Discovers the exports of each subpath entry by running a lightweight
 * esbuild build per entry (bundle: true, write: false, metafile: true).
 * Populates `liveBindingExports`, `exportNames`, and `hasDefaultExport`
 * on each subpath so the main build can generate individual prefixed
 * re-exports for live ESM bindings.
 */
async function discoverSubpathExports(
  esb: typeof import("esbuild"),
  subpaths: readonly SubpathExportInfo[],
  config: {
    externalPlugin: esbuild.Plugin;
    resolveExtensions: string[];
    conditions: string[];
    mainFields: string[];
    preserveSymlinks: boolean;
    platform: "node" | "neutral";
    target: string | string[];
    root: string;
  }
): Promise<void> {
  for (let i = 1; i < subpaths.length; ++i) {
    const sub = subpaths[i];
    try {
      const result = await esb.build({
        entryPoints: [sub.entryPoint],
        bundle: true,
        write: false,
        metafile: true,
        format: "esm",
        outdir: "/tmp/vf-analysis",
        platform: config.platform,
        logLevel: "silent",
        resolveExtensions: config.resolveExtensions,
        conditions: config.conditions,
        mainFields: config.mainFields,
        preserveSymlinks: config.preserveSymlinks,
        plugins: [config.externalPlugin],
        target: config.target,
        absWorkingDir: config.root,
      });

      if (result.metafile) {
        for (const outputKey of Object.keys(result.metafile.outputs)) {
          const output = result.metafile.outputs[outputKey];
          if (output.entryPoint) {
            const exports = output.exports ?? [];
            sub.liveBindingExports = exports.slice();
            sub.exportNames = exports.slice();
            sub.hasDefaultExport = exports.includes("default");
            break;
          }
        }
      }
    } catch {
      // If analysis fails, leave exports empty — proxy will use fallback
    }
  }
}

/**
 * Populates exportNames and hasDefaultExport on each subpath from the
 * main build's metafile output exports. Uses the `__vf$N$name` prefix
 * convention to identify per-subpath exports.
 */
function populateExportNamesFromMetafile(metafile: esbuild.Metafile, subpaths: SubpathExportInfo[]): void {
  for (const outputKey of Object.keys(metafile.outputs)) {
    const output = metafile.outputs[outputKey];
    const exports = output.exports;
    if (!exports || exports.length === 0) {
      continue;
    }

    // Main entry (subpath 0): all exports minus __vf$ prefixed internals
    const mainExports: string[] = [];
    let mainHasDefault = false;
    for (const exp of exports) {
      if (exp === "default") {
        mainHasDefault = true;
        mainExports.push(exp);
      } else if (!exp.startsWith("__vf$")) {
        mainExports.push(exp);
      }
    }
    if (subpaths[0]) {
      subpaths[0].exportNames = mainExports;
      subpaths[0].hasDefaultExport = mainHasDefault;
    }

    // Per-subpath exports: parse __vf$N$name patterns
    for (let i = 1; i < subpaths.length; ++i) {
      const sub = subpaths[i];
      const prefix = sub.namespaceKey + "$";
      const subExports: string[] = [];
      let hasDefault = false;
      for (const exp of exports) {
        if (exp.startsWith(prefix)) {
          const name = exp.slice(prefix.length);
          if (name === "default") {
            hasDefault = true;
          }
          subExports.push(name);
        }
      }
      if (subExports.length > 0) {
        sub.exportNames = subExports;
        sub.hasDefaultExport = hasDefault;
      }
    }
    break; // only process the first output with exports
  }
}

/**
 * Detects conflicting exports across multi-entry points using
 * lightweight esbuild analysis builds for each entry.
 * Emits a ConflictingExportEvent for each duplicate export name.
 */
async function detectConflictingExportsEsbuild(
  esb: typeof import("esbuild"),
  pkg: FusedPackage,
  config: {
    externalPlugin: esbuild.Plugin;
    resolveExtensions: string[];
    conditions: string[];
    mainFields: string[];
    preserveSymlinks: boolean;
    platform: "node" | "neutral";
    target: string | string[];
    root: string;
  }
): Promise<void> {
  const entries = pkg.entryPoints;
  if (entries.length <= 1) {
    return;
  }

  const exportSources = new Map<string, string>();
  for (const entry of entries) {
    try {
      const result = await esb.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        metafile: true,
        format: "esm",
        outdir: "/tmp/vf-conflict-analysis",
        platform: config.platform,
        logLevel: "silent",
        resolveExtensions: config.resolveExtensions,
        conditions: config.conditions,
        mainFields: config.mainFields,
        preserveSymlinks: config.preserveSymlinks,
        plugins: [config.externalPlugin],
        target: config.target,
        absWorkingDir: config.root,
      });

      if (result.metafile) {
        for (const outputKey of Object.keys(result.metafile.outputs)) {
          const output = result.metafile.outputs[outputKey];
          if (output.entryPoint && output.exports) {
            for (const exp of output.exports) {
              if (exp === "default") {
                continue;
              }
              const existing = exportSources.get(exp);
              if (existing !== undefined) {
                pkg.emit(new eventTypes.ConflictingExportEvent(pkg.owner, pkg, exp, existing, entry));
              } else {
                exportSources.set(exp, entry);
              }
            }
            break;
          }
        }
      }
    } catch {
      // Analysis failure for one entry should not block others
    }
  }
}

/**
 * Builds an esbuild plugin that appends subpath re-export lines to the
 * main entry point. Generates individual prefixed re-exports for live
 * ESM bindings when liveBindingExports is populated.
 */
function buildSubpathPlugin(entryPoint: string, subpaths: readonly SubpathExportInfo[]): esbuild.Plugin {
  return {
    name: "vf-subpath-bundling",
    setup(build) {
      build.onLoad({ filter: /.*/ }, async (args) => {
        if (args.path !== entryPoint) {
          return null;
        }
        const code = await fs.promises.readFile(args.path, "utf8");

        let suffix = "";
        for (let i = 1, len = subpaths.length; i < len; ++i) {
          const sub = subpaths[i];
          if (sub.liveBindingExports.length > 0) {
            // Full re-exports with individual prefixed bindings
            suffix += buildReexportLines(sub);
          } else {
            // Fallback: namespace-only re-export
            const entryRef = JSON.stringify(sub.entryPoint);
            suffix += `export * as ${sub.namespaceKey} from ${entryRef};\n`;
          }
        }
        if (suffix.length === 0) {
          return null;
        }

        return { contents: `${code}\n${suffix}`, loader: getEsbuildLoader(path.extname(args.path).toLowerCase()) };
      });
    },
  };
}

// ---------------------------------------------------------------------------
// EsbuildBundler class
// ---------------------------------------------------------------------------

/**
 * esbuild bundler engine — fast builds via esbuild's native Go toolchain.
 *
 * Bypasses the entire Vite/Rollup pipeline for significantly faster builds.
 * Ideal for packages that don't require Vite/Rollup plugins or watch mode.
 *
 * **Strengths:**
 * - ~1.5× faster than the Vite bundler for typical packages.
 * - Full tree-shaking and minification via esbuild.
 * - Inherits resolve settings (extensions, conditions, mainFields) and
 *   define map from the parent Vite config.
 *
 * **Trade-offs:**
 * - No watch mode — falls back to {@link ViteBundler}.
 * - No Vite/Rollup plugin support — `viteOptions.plugins` are ignored.
 * - CJS interop differs from Rollup's `@rollup/plugin-commonjs`.
 *
 * Requires the `esbuild` package (`npm install -D esbuild`).
 *
 * @see {@link ViteBundler} for full Vite plugin compatibility.
 * @see {@link RolldownBundler} for fast builds with Rollup plugin compat.
 */
export class EsbuildBundler extends BaseBundler {
  public override readonly supportsWatch = false;

  public override async build(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    writeOutFiles: boolean
  ): Promise<ProcessChunksResult> {
    const esb = await getEsbuild();
    const entries = pkg.entryPoints;
    const plugins: esbuild.Plugin[] = [];

    // Inherit resolve settings from the parent Vite config when available.
    const rc = options.resolvedConfig;

    const externalList: (string | RegExp)[] = [...pkg.externalList];

    // Fallback: when NEITHER global nor per-package `external` is set,
    // inherit the host Vite config's build.rollupOptions.external.
    if (pkg.config.external == null && pkg.owner.options.external == null && rc) {
      const hostExternal = rc.build?.rollupOptions?.external;
      if (hostExternal != null) {
        if (typeof hostExternal === "string") {
          externalList.push(hostExternal);
        } else if (hostExternal instanceof RegExp) {
          externalList.push(hostExternal);
        } else if (Array.isArray(hostExternal)) {
          for (const entry of hostExternal) {
            if (typeof entry === "string" || entry instanceof RegExp) {
              externalList.push(entry);
            }
          }
        }
      }
    }

    const externalPlugin = buildExternalPlugin(externalList);
    plugins.push(externalPlugin);

    if (pkg.preservePaths) {
      plugins.push(buildIntrinsicsPlugin(esb));
    }

    const resolveExtensions = rc?.resolve?.extensions ?? [
      ".mjs",
      ".js",
      ".mts",
      ".ts",
      ".jsx",
      ".tsx",
      ".json",
      ".cts",
      ".cjs",
    ];
    const conditions = rc?.resolve?.conditions ?? [];
    const mainFields = rc?.resolve?.mainFields ?? ["module", "main"];
    const preserveSymlinks = rc?.resolve?.preserveSymlinks ?? false;
    const define: Record<string, string> | undefined = rc?.define ? (rc.define as Record<string, string>) : undefined;
    const target = (rc?.build?.target as string | string[] | undefined) ?? "esnext";
    const platform: "node" | "neutral" = pkg.config.platform === "node" ? "node" : "neutral";
    const root = options.root ?? process.cwd();

    // Shared config for lightweight analysis builds (subpath discovery + conflict detection).
    const analysisConfig = {
      externalPlugin,
      resolveExtensions,
      conditions,
      mainFields,
      preserveSymlinks,
      platform,
      target,
      root,
    };

    const si = pkg.subpathInfo;
    if (si && si.subpaths.length > 1) {
      // Discover subpath exports via lightweight analysis builds
      await discoverSubpathExports(esb, si.subpaths, analysisConfig);
      plugins.push(buildSubpathPlugin(pkg.resolvedEntryPoint, si.subpaths));
    }

    const entryConfig: Partial<esbuild.BuildOptions> =
      entries.length > 1
        ? {
            stdin: {
              contents: entries.map((e) => `export * from ${JSON.stringify(e)};`).join("\n"),
              resolveDir: root,
              loader: "js" as const,
            },
          }
        : { entryPoints: [pkg.entryPoint] };

    const outFile = pkg.outFile;

    const result = await esb.build({
      ...entryConfig,
      bundle: true,
      platform,
      format: pkg.isCjsBundle ? "cjs" : "esm",
      outfile: outFile,
      write: writeOutFiles,
      metafile: true,
      sourcemap: writeOutFiles ? true : "external",
      minify: true,
      minifySyntax: true,
      minifyWhitespace: true,
      minifyIdentifiers: false,
      keepNames: true,
      treeShaking: true,
      target,
      logLevel: "warning",
      resolveExtensions,
      conditions,
      mainFields,
      preserveSymlinks,
      ...(define ? { define } : {}),
      plugins,
      absWorkingDir: root,
    });

    // Populate exportNames from the main build's metafile
    if (result.metafile && si && si.subpaths.length > 0) {
      populateExportNamesFromMetafile(result.metafile, si.subpaths);
    }

    // Detect conflicting exports across multi-entry points
    if (entries.length > 1) {
      await detectConflictingExportsEsbuild(esb, pkg, analysisConfig);
    }

    // Extract output
    let code = "";
    let map: Rollup.SourceMap | null = null;
    let bundleSize = 0;

    if (!writeOutFiles && result.outputFiles) {
      for (const file of result.outputFiles) {
        if (file.path.endsWith(".map")) {
          try {
            map = JSON.parse(file.text) as Rollup.SourceMap;
          } catch {
            map = null;
          }
        } else {
          code = file.text;
          bundleSize = file.contents.byteLength;
        }
      }
    } else if (writeOutFiles) {
      try {
        code = await fs.promises.readFile(outFile, "utf8");
        bundleSize = Buffer.byteLength(code, "utf8");
      } catch {
        /* empty */
      }
      const mapPath = `${outFile}.map`;
      try {
        const mapText = await fs.promises.readFile(mapPath, "utf8");
        map = JSON.parse(mapText) as Rollup.SourceMap;
      } catch {
        map = null;
      }
    }

    // Extract input files and module count from metafile.
    let moduleCount = 0;
    const inputFiles: string[] = [];
    if (result.metafile) {
      for (const relPath of Object.keys(result.metafile.inputs)) {
        ++moduleCount;
        if (relPath.charCodeAt(0) !== 0 && !relPath.startsWith("<") && !relPath.startsWith("data:")) {
          const qmark = relPath.indexOf("?");
          const cleanPath = qmark >= 0 ? relPath.slice(0, qmark) : relPath;
          inputFiles.push(path.resolve(root, cleanPath));
        }
      }
      inputFiles.sort();
      deduplicateSorted(inputFiles);
    }

    const loadResult: LoadBundleResult | null = code ? { code, map } : null;

    return {
      bundleSize,
      moduleCount,
      loadResult,
      inputFiles: pkg.owner.cacheEnabled ? inputFiles : null,
    };
  }
}
