import type { InlineConfig, ResolvedConfig, Rollup } from "vite";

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
 * Result of processing output chunks: total code size and module count.
 * @internal
 */
export interface ProcessChunksResult {
  size: number;
  modules: number;
  code: string | null;
  map: Rollup.SourceMapInput | null;
}

/** Return type of {@link ViteFuse.loadBundle}. */
export interface LoadBundleResult {
  code: string;
  map?: Rollup.SourceMapInput | undefined;
}

/**
 * Internal bundle data stored on {@link FusedPackage}. Extends {@link LoadBundleResult}
 * so it can be returned directly by `loadBundle()` without allocating a wrapper.
 * Includes build stats so all per-build data lives in one object.
 * @internal
 */
export interface FusedBundleData extends LoadBundleResult {
  /** Size of the output bundle in bytes. */
  bundleSize: number;
  /** Number of source modules included in the bundle. */
  moduleCount: number;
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
  /** Absolute path to the output bundle file. */
  readonly outfile: string;
  /** The original package configuration. */
  readonly config: import("./configuration-types").FusePackageConfig;
}
