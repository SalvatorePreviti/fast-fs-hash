import type { InlineConfig, ResolvedConfig, Rollup } from "vite";
import type { FusePackageConfig } from "./configuration-types";

export type { FusePackageConfig, ViteFuseOptions } from "./configuration-types";

// ── Subpath export types ─────────────────────────────────────────────────

/**
 * Metadata for a resolved subpath export of a bundled package.
 *
 * Each entry maps a subpath import specifier (e.g., `"lodash-es/merge"`)
 * to its resolved entry point and the namespace key used in the bundle.
 * Export names are populated during the build and used to generate proxy modules.
 *
 * The main entry (".") is always the first element in the subpaths array
 * and has an empty `namespaceKey`. Its proxy uses explicit named re-exports
 * from the bundle rather than namespace destructuring.
 */
export interface SubpathExportInfo {
  /** The full import specifier (e.g., `"lodash-es/merge"`). */
  readonly specifier: string;
  /** Pre-computed virtual module ID (`"\0vite-fuse:" + specifier`). Used by `resolveId()` to avoid per-import string allocation. */
  readonly virtualId: string;
  /** Resolved absolute path to the subpath entry point. */
  readonly entryPoint: string;
  /** Namespace key in the bundle (e.g., `"__vf$0"`). `""` for the main entry. */
  readonly namespaceKey: string;
  /** Named exports discovered during the build. Populated after build completes. */
  exportNames: string[];
  /** Whether this subpath has a default export. Populated after build completes. */
  hasDefaultExport: boolean;
  /**
   * Export names that have individual prefixed re-exports in the bundle,
   * enabling live ESM bindings through `export { ... } from` syntax.
   * Populated during the build via Rollup's module analysis.
   * Exports not in this set fall back to namespace destructuring.
   */
  liveBindingExports: string[];
}

// ── Plugin types ─────────────────────────────────────────────────────────

/** Options bag threaded through the build pipeline. */
export interface BuildPackageOptions {
  root: string;
  sharedViteOptions: InlineConfig | undefined;
  resolvedConfig: ResolvedConfig | null;
}

/**
 * Result of processing output chunks: concatenated code, sourcemap, bundle stats,
 * and input file paths for cache validation.
 * @internal
 */
export interface ProcessChunksResult {
  /** Concatenated code from all output chunks (`null` if no chunks produced code). */
  code: string | null;
  /** Sourcemap for the concatenated code, or `null` if unavailable. */
  map: Rollup.SourceMapInput | null;
  /** Total code size in bytes across all output chunks. */
  size: number;
  /** Total number of modules included in all chunks. */
  modules: number;
  /**
   * Sorted absolute paths of non-virtual input files from the bundle.
   * Used exclusively for cache validation (mtime/size checks).
   * `null` when caching is disabled, since input files are not needed.
   */
  inputFiles: string[] | null;
}

/** Return type of {@link ViteFuse.loadBundle}. */
export interface LoadBundleResult {
  code: string;
  map?: Rollup.SourceMapInput | undefined;
}

/**
 * Internal bundle data stored on {@link FusedPackage}.
 * Includes build stats and optional cache metadata so all per-build data lives in one object.
 * @internal
 */
export interface FusedBundleData {
  /** Bundle code. */
  code: string;
  /** Optional sourcemap for the bundle code. */
  map?: Rollup.SourceMapInput | undefined;
  /** Size of the output bundle in bytes. */
  bundleSize: number;
  /** Number of source modules included in the bundle. */
  moduleCount: number;
  /**
   * Sorted absolute paths of non-virtual input files from the bundle.
   * Used exclusively for cache validation (mtime/size checks).
   * `null` when caching is disabled or when loaded from a cache hit
   * (the cache already validated its own input files).
   */
  inputFiles: string[] | null;
}

/**
 * Read-only information about a resolved package, passed to build callbacks.
 * Implemented internally by the plugin's package tracking class.
 */
export interface FusePackageInfo {
  /** Logical name of the package. */
  readonly name: string;
  /** Resolved entry point path. */
  readonly entryPoint: string;
  /** Import specifiers that resolve to this bundle. */
  readonly specifiers: readonly string[];
  /** Absolute path to the output bundle file, also used as the stable Vite module identifier. */
  readonly outFile: string;
  /** The original package configuration. */
  readonly config: FusePackageConfig;
}
