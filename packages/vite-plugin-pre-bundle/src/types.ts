import type { InlineConfig } from "vite";

/**
 * Sourcemap shape accepted by Vite/Rollup's `load()` hook.
 * Matches Rollup's `ExistingRawSourceMap` plus the union variants
 * it accepts. Defined locally to avoid a direct `rollup` import.
 */
export interface ExistingRawSourceMap {
  file?: string | undefined;
  mappings: string;
  names: string[];
  sourceRoot?: string | undefined;
  sources: string[];
  sourcesContent?: string[] | undefined;
  version: number;
  x_google_ignoreList?: number[] | undefined;
}

/** Sourcemap input accepted by Vite/Rollup's `load()` hook. */
export type SourceMapInput = ExistingRawSourceMap | string | null | { mappings: "" };

/** Return type of {@link VitePreBundle.loadBundle}. */
export interface LoadBundleResult {
  code: string;
  map?: SourceMapInput | undefined;
}

/**
 * Logger interface for the pre-bundle plugin.
 * Both methods are optional — omit either to suppress that log level.
 */
export interface PreBundleLogger {
  info?(msg: string): void;
  warn?(msg: string): void;
}

/** Result passed to the {@link VitePreBundleOptions.onBuildEnd} callback. */
export interface PreBundleBuildResult {
  /** Absolute path to the output bundle file. */
  outfile: string;
  /** Build duration in milliseconds. */
  elapsed: number;
  /** Size of the output bundle file in bytes. */
  bundleSize: number;
  /** Number of source modules included in the bundle. */
  moduleCount: number;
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
   * Custom logger for plugin messages.
   * - When `false` or `null`, all logging is suppressed.
   * - When omitted, uses Vite's built-in logger (prefixed with `[pre-bundle]`).
   * - When provided, uses the given logger directly.
   */
  logger?: PreBundleLogger | false | null | undefined;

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

  /** Per-package Vite build config (deep-merged on top of shared `viteOptions`). */
  viteOptions?: InlineConfig | undefined;
}
