import type { InlineConfig, ResolvedConfig, Rollup } from "vite";

// ── Re-exported Rollup types (via Vite's `Rollup` namespace) ─────────────

/** Rollup's watcher for incremental rebuilds. */
export type RollupWatcher = Rollup.RollupWatcher;

/** Rollup's build output containing chunks and assets. */
export type RollupOutput = Rollup.RollupOutput;

/** A code chunk in the Rollup output. */
export type OutputChunk = Rollup.OutputChunk;

/** A non-code asset in the Rollup output. */
export type OutputAsset = Rollup.OutputAsset;

/** Raw sourcemap shape accepted by Rollup/Vite. */
export type ExistingRawSourceMap = Rollup.ExistingRawSourceMap;

/** Sourcemap input accepted by Vite/Rollup's `load()` hook. */
export type SourceMapInput = Rollup.SourceMapInput;

// ── Subpath export types ─────────────────────────────────────────────────

/**
 * Metadata for a resolved subpath export of a bundled package.
 *
 * Each entry maps a subpath import specifier (e.g., `"react/jsx-runtime"`)
 * to its resolved entry point and the namespace key used in the bundle.
 * Export names are populated during the build and used to generate proxy modules.
 *
 * The main entry (".") is also represented as a SubpathExportInfo with
 * {@link isMainEntry} set to `true`. Its proxy uses `export *` from the
 * bundle rather than namespace destructuring.
 */
export interface SubpathExportInfo {
  /** The full import specifier (e.g., `"react/jsx-runtime"`). */
  readonly specifier: string;
  /** Resolved absolute path to the subpath entry point. */
  readonly entryPoint: string;
  /** Namespace key in the bundle (e.g., `"__vpb$0"`). `""` for the main entry. */
  readonly namespaceKey: string;
  /** Whether this is the main entry point ("."). Main entries use `export *` proxies. */
  readonly isMainEntry: boolean;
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

/** Result of processing output chunks: total code size and module count. */
export interface ProcessChunksResult {
  size: number;
  modules: number;
}

/** Return type of {@link VitePreBundle.loadBundle}. */
export interface LoadBundleResult {
  code: string;
  map?: SourceMapInput | undefined;
}

/**
 * Read-only information about a resolved package, passed to build callbacks.
 * Implemented internally by the plugin's package tracking class.
 */
export interface PreBundlePackageInfo {
  /** Logical name of the package. */
  readonly name: string;
  /** Resolved entry point path. */
  readonly entryPoint: string;
  /** Import specifiers that resolve to this bundle. */
  readonly specifiers: readonly string[];
  /** Absolute path to the output bundle file. */
  readonly outfile: string;
  /** The original package configuration. */
  readonly config: PreBundlePackageConfig;
}

/** Options for {@link VitePreBundle}. */
export interface VitePreBundleOptions {
  /** Package configurations to pre-bundle. */
  packages: PreBundlePackageConfig[];

  /** Disable the plugin entirely (pass-through mode). @default false */
  disabled?: boolean | undefined;

  /**
   * Shared Vite build config applied to every bundle.
   * Per-package {@link PreBundlePackageConfig.viteOptions | viteOptions}
   * are deep-merged on top of this when both are specified.
   */
  viteOptions?: InlineConfig | undefined;

  /**
   * Controls disk caching of build outputs.
   * - `string` — custom directory for storing built bundles.
   * - `true` — enable caching in the default directory
   *   (`node_modules/.cache/vite-pre-bundle` under the project root).
   * - `false` — disable disk caching; bundles are always rebuilt.
   * - `undefined` (default) — auto-detect: enabled locally, **disabled in CI**
   *   (GitHub Actions, TeamCity, or any environment with `CI=true`).
   */
  cacheDir?: string | boolean | undefined;

  /**
   * Optional prefix prepended to cached bundle filenames.
   * Useful when multiple plugin instances share the same cache directory
   * to prevent filename collisions.
   *
   * @example `"my-app-"` → output files like `my-app-react.mjs`
   */
  cachePrefix?: string | undefined;
}

/** Configuration for a single package to pre-bundle. */
export interface PreBundlePackageConfig {
  /**
   * Logical name used for the output filename and logging.
   * Also used as the import specifier when {@link aliases} is not provided.
   */
  name: string;

  /**
   * Explicit path to the entry point. If omitted, the bare package name is
   * used so resolution follows `package.json` `module`/`exports` fields,
   * preserving proper ESM named exports.
   */
  entryPoint?: string | undefined;

  /**
   * Additional import specifiers that should resolve to this bundle.
   * When provided, **only these** specifiers are matched (not {@link name}).
   * When omitted, {@link name} is used as the sole specifier.
   */
  aliases?: string[] | undefined;

  /** Packages to mark as external in the bundle. Supports globs. */
  external?: string[] | undefined;

  /**
   * Mark this package as having mutable source code. When Vite/Vitest is
   * running in watch mode, the plugin uses Vite's build watch mode for
   * incremental rebuilds and registers source files with Vite's watcher.
   * Watch mode is auto-detected — this flag is ignored outside of watch mode.
   */
  watch?: boolean | undefined;

  /**
   * Enable subpath export support for this package.
   *
   * When `true`, the plugin discovers subpath exports from the package's
   * `package.json` `exports` field (e.g. `"./utils"`, `"./math"`) and
   * generates per-subpath proxy modules with live ESM bindings. This allows
   * `import { foo } from "pkg/utils"` to resolve to a lightweight proxy
   * that re-exports from the shared bundle, preserving mutable bindings
   * (`export let`, reassigned `export function`).
   *
   * When `false` (default), subpath imports are **not** resolved to virtual
   * proxies — they fall through to the main bundle or Vite's normal
   * resolution. This avoids the cost of eager module analysis during the
   * Rollup build.
   *
   * @default false
   */
  subpaths?: boolean | undefined;

  /** Per-package Vite build config (deep-merged on top of shared `viteOptions`). */
  viteOptions?: InlineConfig | undefined;
}
