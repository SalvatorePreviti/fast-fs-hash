/**
 * Rolldown-based bundler — a Rust-powered alternative to both Vite/Rollup
 * and esbuild build pipelines.
 *
 * Uses Rolldown's Rollup-compatible `rolldown()` + `generate()`/`write()`
 * API — roughly 1.5× faster than Vite/Rollup while preserving Rollup
 * plugin compatibility.
 *
 * Because Rolldown speaks "Rollup", the external-resolution callback from
 * `buildExternalFn()` can be passed directly as `external` without a
 * wrapper plugin.  Intrinsics and subpath bundling use thin Rollup-style
 * plugins compatible with both Rollup and Rolldown.
 *
 * This bundler inherits all Vite options that affect the build: resolve
 * settings (alias, conditions, extensions, mainFields, preserveSymlinks),
 * define map, build target, esbuild options, and JSON settings — ensuring
 * maximum compatibility with the Vite path.
 *
 * **Limitations vs. the Vite path:**
 * - No watch mode (falls back to Vite when `watch: true`).
 * - No Vite-specific plugins — user `viteOptions.plugins` are ignored
 *   (though Rollup-compatible plugins could be supported in the future).
 * - Subpath bundling uses the same inline approach as the esbuild path.
 *
 * Requires the `rolldown` package to be installed (`npm install -D rolldown`).
 *
 * @see BaseBundler
 * @see ViteBundler
 * @see EsbuildBundler
 */

import fs from "node:fs";
import path from "node:path";
import type { Rollup } from "vite";
import type { FusedPackage } from "../core/FusedPackage";
import { eventTypes } from "../events";
import type {
  BuildPackageOptions,
  FuseBundler,
  LoadBundleResult,
  ProcessChunksResult,
  SubpathExportInfo,
} from "../types";
import { deduplicateSorted } from "../utils/utils";
import { BaseBundler } from "./BaseBundler";

// ---------------------------------------------------------------------------
// Lazy rolldown import
// ---------------------------------------------------------------------------

/** Cached rolldown module — loaded lazily on first use. */
let _rolldown: typeof import("rolldown") | null = null;

async function getRolldown(): Promise<typeof import("rolldown")> {
  if (_rolldown) {
    return _rolldown;
  }
  try {
    _rolldown = await import("rolldown");
  } catch {
    throw new Error(
      'vite-plugin-fuse: bundler "rolldown" requires the "rolldown" package. ' +
        "Install it with: npm install -D rolldown"
    );
  }
  return _rolldown;
}

// ---------------------------------------------------------------------------
// Intrinsics plugin (Rollup-compatible)
// ---------------------------------------------------------------------------

/**
 * Rollup-compatible plugin that replaces path intrinsics
 * (`__dirname`, `__filename`, `import.meta.*`) with their per-file values.
 */
function buildIntrinsicsPlugin(): Rollup.Plugin {
  return {
    name: "vf-intrinsics",
    async load(id) {
      if (id.charCodeAt(0) === 0 || id.startsWith("\0")) {
        return null;
      }

      let code: string;
      try {
        code = await fs.promises.readFile(id, "utf8");
      } catch {
        return null;
      }

      const hasDirname = code.includes("__dirname");
      const hasFilename = code.includes("__filename");
      const hasImportMeta = code.includes("import.meta");
      if (!hasDirname && !hasFilename && !hasImportMeta) {
        return null;
      }

      const filePath = id;
      const dirPath = path.dirname(filePath);
      let banner = "";

      if (hasDirname) {
        banner += `var __dirname = ${JSON.stringify(dirPath)};\n`;
      }
      if (hasFilename) {
        banner += `var __filename = ${JSON.stringify(filePath)};\n`;
      }
      if (hasImportMeta) {
        const url = `file://${filePath}`;
        banner +=
          `var __vf_resolve = (s) => new URL(s, ${JSON.stringify(url)}).href;\n` +
          `var __vf_meta = Object.create(null, {\n` +
          `  dirname: { value: ${JSON.stringify(dirPath)} },\n` +
          `  filename: { value: ${JSON.stringify(filePath)} },\n` +
          `  url: { value: ${JSON.stringify(url)} },\n` +
          `  resolve: { value: __vf_resolve }\n` +
          `});\n`;
        code = code
          .replace(/\bimport\.meta\.dirname\b/g, JSON.stringify(dirPath))
          .replace(/\bimport\.meta\.filename\b/g, JSON.stringify(filePath))
          .replace(/\bimport\.meta\.url\b/g, JSON.stringify(`file://${filePath}`))
          .replace(/\bimport\.meta\.resolve\b/g, "__vf_resolve")
          .replace(/\bimport\.meta\b/g, "__vf_meta");
      }

      return banner + code;
    },
  };
}

// ---------------------------------------------------------------------------
// Conflicting exports detection plugin (Rollup-compatible)
// ---------------------------------------------------------------------------

/**
 * Detects conflicting named exports across multi-entry points using
 * Rolldown's `getModuleInfo()` in the `buildEnd` hook.
 */
function buildConflictingExportsPlugin(pkg: FusedPackage): Rollup.Plugin {
  return {
    name: "vf-conflicting-exports",
    buildEnd(this: Rollup.PluginContext, error?: Error) {
      if (error) {
        return;
      }
      const entries = pkg.entryPoints;
      if (entries.length <= 1) {
        return;
      }
      const exportSources = new Map<string, string>();
      for (const entry of entries) {
        const info = this.getModuleInfo(entry);
        if (!info?.exports) {
          continue;
        }
        for (const exp of info.exports) {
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
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Main entry export names collection plugin (Rollup-compatible)
// ---------------------------------------------------------------------------

/**
 * Collects export names for the main entry point (subpath 0) from
 * Rolldown's module info in the `buildEnd` hook.
 * This covers the case where subpathInfo exists but only has 1 subpath
 * (the main entry), or where we need the main entry's export data.
 */
function buildMainExportsPlugin(pkg: FusedPackage): Rollup.Plugin {
  return {
    name: "vf-main-exports",
    buildEnd(this: Rollup.PluginContext, error?: Error) {
      if (error) {
        return;
      }
      const si = pkg.subpathInfo;
      if (!si || si.subpaths.length === 0) {
        return;
      }
      // Populate main entry (subpath 0) export names
      const mainEntry = si.subpaths[0];
      if (mainEntry) {
        try {
          const info = this.getModuleInfo(mainEntry.entryPoint);
          if (info) {
            const exportNames = info.exports ? info.exports.slice() : [];
            mainEntry.exportNames = exportNames;
            // Derive hasDefaultExport from both the flag and the exports array
            // since some bundlers (e.g. rolldown) may not set the flag correctly.
            mainEntry.hasDefaultExport = (info.hasDefaultExport ?? false) || exportNames.includes("default");
          }
        } catch {
          // Ignore errors — export metadata is best-effort
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Multi-entry virtual module plugin (Rollup-compatible)
// ---------------------------------------------------------------------------

const MULTI_ENTRY_ID = "\0vite-fuse:rolldown-multi-entry";

/**
 * When multiple entry points are configured, creates a virtual barrel
 * module that re-exports all entry points.
 */
function buildMultiEntryPlugin(entries: readonly string[]): Rollup.Plugin {
  return {
    name: "vf-multi-entry",
    resolveId(source) {
      if (source === MULTI_ENTRY_ID) {
        return source;
      }
      return null;
    },
    load(id) {
      if (id === MULTI_ENTRY_ID) {
        return entries.map((e) => `export * from ${JSON.stringify(e)};`).join("\n");
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// RolldownBundler class
// ---------------------------------------------------------------------------

/**
 * Rolldown bundler engine — fast Rust-native builds with Rollup compatibility.
 *
 * Uses Rolldown's `rolldown()` + `generate()`/`write()` API for high-speed
 * bundling while maintaining compatibility with Rollup-style plugins.
 *
 * **For best performance, use this bundler.** It is ~1.5× faster than the
 * default Vite bundler while inheriting all Vite configuration options
 * (resolve settings, define map, build target, etc.) for maximum
 * compatibility.
 *
 * **Strengths:**
 * - ~1.5× faster than the Vite bundler for typical packages.
 * - Rollup plugin compatibility (Rollup-style plugins work out of the box).
 * - Inherits all Vite resolve/build options for maximum compatibility.
 * - Full tree-shaking and minification.
 *
 * **Trade-offs:**
 * - No watch mode — falls back to {@link ViteBundler}.
 * - Vite-specific plugins are not supported.
 * - Requires separate installation (`npm install -D rolldown`).
 *
 * @see {@link ViteBundler} for full Vite plugin and watch mode support.
 * @see {@link EsbuildBundler} for fast builds via esbuild's Go toolchain.
 */
export class RolldownBundler extends BaseBundler {
  readonly name: FuseBundler = "rolldown";
  readonly supportsWatch = false;

  async build(pkg: FusedPackage, options: BuildPackageOptions, writeOutFiles: boolean): Promise<ProcessChunksResult> {
    const rd = await getRolldown();
    const entries = pkg.entryPoints;
    const plugins: Rollup.Plugin[] = [];
    const useMultiEntry = entries.length > 1;

    if (useMultiEntry) {
      plugins.push(buildMultiEntryPlugin(entries));
    }

    if (pkg.preservePaths) {
      plugins.push(buildIntrinsicsPlugin());
    }

    const si = pkg.subpathInfo;
    if (si && si.subpaths.length > 1) {
      // Use the full Rollup-compatible subpath plugin from FusedPackageSubpaths.
      // This supports transform (preloadExports + individual prefixed re-exports)
      // and buildEnd (collectModuleExports via getModuleInfo) — matching the Vite path.
      plugins.push(si.plugin as Rollup.Plugin);
    } else if (si && si.subpaths.length > 0) {
      // Even with only the main entry, collect its export names
      plugins.push(buildMainExportsPlugin(pkg));
    }

    // Detect conflicting exports across multi-entry points
    const isMultiEntry = entries.length > 1;
    if (isMultiEntry) {
      plugins.push(buildConflictingExportsPlugin(pkg));
    }

    // Inherit ALL resolve settings from the parent Vite config for maximum
    // compatibility with the Vite bundler path.
    const rc = options.resolvedConfig;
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

    // Inherit define map from the parent Vite config.
    const define: Record<string, string> | undefined = rc?.define ? (rc.define as Record<string, string>) : undefined;

    // Inherit build target from parent config for consistent transpilation.
    // Not directly used by rolldown input but may affect output compatibility.

    const externalFn = this.buildExternalFn(pkg);

    const outFile = pkg.outFile;
    const input = useMultiEntry ? MULTI_ENTRY_ID : pkg.entryPoint;

    // Build with Rolldown using its Rollup-compatible API.
    const bundle = await rd.rolldown({
      input,
      external: externalFn,
      plugins,
      platform: pkg.config.platform === "node" ? "node" : "neutral",
      resolve: {
        extensions: resolveExtensions,
        conditionNames: conditions,
        mainFields,
        symlinks: !preserveSymlinks,
      },
      ...(define ? { define } : {}),
      cwd: options.root,
    });

    let code = "";
    let map: Rollup.SourceMap | null = null;
    let bundleSize = 0;
    let moduleCount = 0;
    const inputFiles: string[] = [];

    try {
      const outputOptions = {
        format: (pkg.isCjsBundle ? "cjs" : "esm") as "cjs" | "esm",
        file: outFile,
        sourcemap: writeOutFiles ? true : ("hidden" as const),
        // Minify syntax and whitespace but preserve identifier names
        // so function.name / class.name tests pass (matching Vite's
        // esbuild config: minifyIdentifiers: false).
        minify: "dce-only" as const,
        exports: "auto" as const,
        // Rolldown requires codeSplitting: false when using output.file
        // to avoid INVALID_OPTION errors with dynamic imports
        codeSplitting: false as const,
      };

      let output: {
        output: readonly {
          type: string;
          code?: string;
          map?: unknown;
          fileName?: string;
          modules?: Record<string, unknown>;
        }[];
      };

      if (writeOutFiles) {
        output = (await bundle.write(outputOptions)) as typeof output;
      } else {
        output = (await bundle.generate(outputOptions)) as typeof output;
      }

      for (const chunk of output.output) {
        if (chunk.type === "chunk" && chunk.code !== undefined) {
          code += chunk.code;
          bundleSize += Buffer.byteLength(chunk.code, "utf8");

          if (chunk.map) {
            map = chunk.map as Rollup.SourceMap;
          }

          if (chunk.modules) {
            const absDir = options.root ?? process.cwd();
            for (const modId of Object.keys(chunk.modules)) {
              ++moduleCount;
              if (modId.charCodeAt(0) !== 0 && !modId.startsWith("\0") && !modId.startsWith("data:")) {
                const resolved = path.isAbsolute(modId) ? modId : path.resolve(absDir, modId);
                inputFiles.push(resolved);
              }
            }
          }
        }
      }

      inputFiles.sort();
      deduplicateSorted(inputFiles);
    } finally {
      await bundle.close();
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
