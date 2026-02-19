import type { InlineConfig, ResolvedConfig, Rollup } from "vite";
import type { InvalidationGlobEntry } from "./utils/glob-hash";

/**
 * Extended external option for fuse builds.
 *
 * Accepts everything Rollup's `external` does **plus** two convenience forms:
 *
 * - **Negated strings** — prefix a specifier with `!` to force-bundle it even
 *   though bare specifiers are externalized by default.  For example,
 *   `"!date-fns"` embeds `date-fns` into the fused bundle.
 *
 * - **Record\<string, boolean\>** — an object whose keys are specifier
 *   prefixes and values are `true` (externalize) or `false` (bundle).
 *   For example, `{ react: true, "date-fns": false }` externalizes
 *   `react` (and any `react/*` deep import) while bundling `date-fns`.
 *
 * All other Rollup forms are supported unchanged:
 * `string`, `RegExp`, `(string | RegExp)[]`, and a callback
 * `(source, importer, isResolved) => boolean | void | null`.
 *
 * Bare specifiers (third-party dependencies in `node_modules`) are
 * **externalized by default**.  Use negated strings, a `false` record
 * entry, or a callback returning `false` to embed specific packages.
 */
export type FuseExternalOption =
  | string
  | RegExp
  | readonly (string | RegExp)[]
  | Readonly<Record<string, boolean>>
  | ((source: string, importer: string | undefined, isResolved: boolean) => boolean | undefined | null | undefined);

/**
 * Output module format for fused bundles.
 *
 * Uses the same values as Rollup's `ModuleFormat`:
 * - `"es"` — ECMAScript modules (`import`/`export`).
 * - `"cjs"` — CommonJS (`require`/`module.exports`).
 *
 * When omitted or `undefined`, the format is auto-detected from the
 * entry point file extension and the nearest `package.json` `type` field
 * (following Node.js resolution rules).
 */
export type FuseBundleFormat = "es" | "cjs";

/**
 * Processing mode for a package entry.
 *
 * - `"bundle"` — all source files are bundled into a single output using Vite's
 *   build API ($rollup/plugin-commonjs, tree-shaking, minification, etc.).
 *   Supports disk caching, subpath exports, and watch mode.
 *
 * - `"virtualize"` — files are individually intercepted and served through
 *   Vite's `resolveId`/`load` hooks from memory.  No bundling, no disk cache,
 *   no subpath proxy generation.  Useful for reducing filesystem I/O on
 *   frequently-accessed packages or local source packages that don't benefit
 *   from bundling.
 *
 * @default "bundle"
 */
export type FusePackageMode = "bundle" | "virtualize";

/** Options for {@link ViteFuse}. */
export interface ViteFuseOptions {
  /** Package configurations to fuse. */
  packages: FusePackageConfig[];

  /** Disable the plugin entirely (pass-through mode). @default false */
  disabled?: boolean | undefined;

  /**
   * Shared Vite build config applied to every bundle.
   * Per-package {@link FusePackageConfig.viteOptions | viteOptions}
   * are deep-merged on top of this when both are specified.
   */
  viteOptions?: InlineConfig | undefined;

  /**
   * Controls disk caching of build outputs.
   * - `true` — enable caching.
   * - `false` — disable disk caching entirely; bundles are built in-memory
   *   with no disk I/O and always rebuilt on each run.
   * - `undefined` (default) — auto-detect: enabled locally, **disabled in CI**
   *   (GitHub Actions, TeamCity, or any environment with `CI=true`).
   */
  cache?: boolean | undefined;

  /**
   * Custom directory for storing fuse output files (`.mjs`).
   *
   * - **Absolute path** — used as-is.
   * - **Relative path** — resolved from `node_modules/.cache/` under the
   *   project root. For example, `"my-app"` resolves to
   *   `<root>/node_modules/.cache/my-app`.
   * - **Omitted** — defaults to {@link cacheDir} when set, otherwise
   *   `node_modules/.cache/vite-fuse` under the project root.
   *
   * The outFile path doubles as the stable Vite module identifier (even
   * when {@link writeOutFiles} is `false` and no file exists on disk).
   *
   * Use different directories when multiple plugin instances need isolated
   * output storage (e.g. SSR vs. client builds).
   */
  outDir?: string | undefined;

  /**
   * Custom directory for storing `.fuse` binary cache files.
   *
   * - **Absolute path** — used as-is.
   * - **Relative path** — resolved from `node_modules/.cache/` under the
   *   project root.
   * - **Omitted** — defaults to {@link outDir} when set, otherwise
   *   `node_modules/.cache/vite-fuse` under the project root.
   *
   * When cache is disabled (`cache: false`), this directory is still used
   * for resolving cache-clear operations.
   */
  cacheDir?: string | undefined;

  /**
   * Write the `.mjs` (and `.mjs.map`) module files to disk alongside the
   * binary `.fuse` cache file.
   *
   * When `false` (default), only the `.fuse` binary is written; the
   * `.mjs` outFile path is virtual and served entirely through Vite's
   * plugin hooks (`resolveId` → `load`). This is faster and produces
   * fewer disk writes.
   *
   * Enable this when external tooling, dynamic `import()`, or `require()`
   * needs to read the bundle file directly outside of Vite's pipeline.
   *
   * @default false
   */
  writeOutFiles?: boolean | undefined;

  /**
   * Eagerly build all packages at initialization instead of lazily on first import.
   *
   * When `true`, a background prebuild of every package starts immediately
   * after {@link ViteFuse.init | init()}.
   * Concurrency is limited to the number of available CPU cores.
   *
   * Per-package {@link FusePackageConfig.prebuild | prebuild} takes precedence
   * over this value — set it to `false` on specific packages to exclude them
   * from prebuilding even when this global flag is `true`.
   *
   * @default false
   */
  prebuildAll?: boolean | undefined;

  /**
   * Glob patterns whose matched file contents are hashed into the cache key.
   *
   * When any file matching these patterns changes, every cached `.fuse`
   * bundle is automatically invalidated — no manual cache deletion required.
   *
   * Resolved lazily on first cache access. The matched files are sorted
   * and their contents are read in parallel, then fed into an MD5 hash
   * that is mixed into every package’s cache key.
   *
   * Each entry is either a plain glob string or an object with
   * `include` (glob or array of globs) and an optional `exclude`
   * callback `(absolutePath: string) => boolean`.
   * Relative patterns are resolved from the project root.
   *
   * Typical use: point at your own source folders so that changes to
   * local packages automatically bust the fuse cache.
   *
   * @example
   * ```ts
   * // Simple string patterns
   * cacheInvalidationGlobs: ["packages/my-lib/src/**"]
   *
   * // With exclude
   * cacheInvalidationGlobs: [{
   *   include: "packages/my-lib/src/**",
   *   exclude: (p) => p.endsWith(".test.ts"),
   * }]
   * ```
   *
   * @default undefined
   */
  cacheInvalidationGlobs?: InvalidationGlobEntry[] | undefined;

  /**
   * Gzip compression level for `.fuse` cache files.
   *
   * - `0` — no compression (fastest writes, largest files).
   * - `1` — best speed (default). Good balance for local cache files
   *   where write latency matters more than disk usage.
   * - `9` — best compression (smallest files, slowest writes).
   *
   * Accepts any `zlib` compression level from `0` to `9`.
   * Per-package {@link FusePackageConfig.cacheCompressionLevel | cacheCompressionLevel}
   * overrides this value for individual packages.
   *
   * @default 1
   */
  cacheCompressionLevel?: number | undefined;

  /**
   * Default external option applied to every fuse build.
   *
   * Accepts everything Rollup's `external` does **plus** two convenience
   * forms unique to vite-fuse:
   *
   * - **Negated strings** — `"!date-fns"` → embed `date-fns`.
   * - **Record\<string, boolean\>** — `{ react: true, "date-fns": false }`.
   *
   * Bare specifiers (third-party packages from `node_modules`) are
   * **externalized by default**.  See {@link FuseExternalOption} for details.
   *
   * Per-package {@link FusePackageConfig.external | external} takes
   * precedence when set (merged with this global value).
   *
   * @see https://rollupjs.org/configuration-options/#external
   * @default undefined
   */
  external?: FuseExternalOption | undefined;

  /**
   * Default output module format for all fused bundles.
   *
   * - `"es"` — ECMAScript modules (`import`/`export`).
   * - `"cjs"` — CommonJS (`require`/`module.exports`).
   * - `undefined` — auto-detect from each package's entry point extension
   *   and `package.json` `type` field.
   *
   * Per-package {@link FusePackageConfig.format | format} takes precedence.
   *
   * @default undefined
   */
  format?: FuseBundleFormat | undefined;

  /**
   * Default processing mode for all packages.
   *
   * - `"bundle"` (default) — packages are bundled into single output files.
   * - `"virtualize"` — packages are served from memory without bundling.
   *
   * Per-package {@link FusePackageConfig.mode | mode} takes precedence.
   *
   * @see {@link FusePackageMode} for detailed descriptions.
   * @default "bundle"
   */
  mode?: FusePackageMode | undefined;
}

/** Configuration for a single package to fuse. */
export interface FusePackageConfig {
  /**
   * Logical name used for the output filename and logging.
   * Also used as the import specifier when {@link aliases} is not provided.
   */
  name: string;

  /**
   * Processing mode for this package.
   *
   * - `"bundle"` — all source files are bundled into a single output.
   * - `"virtualize"` — files are individually served from memory without bundling.
   *   Bundle-only options ({@link subpaths}, {@link external}, {@link viteOptions},
   *   {@link cacheCompressionLevel}, {@link format}) are ignored in this mode.
   * - `undefined` — inherits {@link ViteFuseOptions.mode | the global mode}
   *   (default `"bundle"`).
   *
   * @see {@link FusePackageMode} for detailed descriptions.
   * @default undefined
   */
  mode?: FusePackageMode | undefined;

  /**
   * Controls subpath export support for this package.
   *
   * - `true` — enables subpath resolution. When combined with
   *   {@link subpathsPackageExports | subpathsPackageExports: true}, discovers
   *   **all** subpath exports from the package's `package.json` `exports`
   *   field (e.g. `"./utils"`, `"./math"`) and generates per-subpath proxy
   *   modules with live ESM bindings. Without `subpathsPackageExports`, only
   *   the main entry gets a proxy.
   *
   * - `false` — subpath imports are **not** resolved to virtual proxies.
   *   They fall through to the main bundle or Vite's normal resolution.
   *
   * - `string[]` — only the listed subpath suffixes are treated as subpath
   *   exports (e.g. `["utils", "math"]` enables `"pkg/utils"` and
   *   `"pkg/math"`). The `package.json` `exports` field is still read to
   *   resolve entry points for each listed subpath. Other subpaths fall
   *   through like `false`.
   */
  subpaths: boolean | string[];

  /**
   * Whether to parse the package's `package.json` `exports` field for
   * automatic subpath discovery.
   *
   * Only effective when {@link subpaths} is `true`. When `subpaths` is a
   * `string[]`, the exports field is always consulted to resolve entry
   * points for the explicitly listed subpaths.
   *
   * - `true` — reads the `exports` field and generates virtual proxy modules
   *   for every discovered subpath export.
   * - `false` (default) — does **not** read the `exports` field.
   *   Only the main entry gets a proxy when `subpaths: true`.
   *
   * @default false
   */
  subpathsPackageExports?: boolean | undefined;

  /**
   * Path(s) to the entry point(s).
   *
   * - `string` — a single entry point.
   * - `string[]` — multiple entry points whose exports are **merged** into
   *   a single output bundle. An error is logged if two entries export the
   *   same name.
   *
   * If omitted, the bare package name is used so resolution follows
   * `package.json` `module`/`exports` fields, preserving proper ESM named
   * exports.
   */
  entryPoint?: string | string[] | undefined;

  /**
   * Additional import specifiers that should resolve to this bundle.
   * When provided, **only these** specifiers are matched (not {@link name}).
   * When omitted, {@link name} is used as the sole specifier.
   */
  aliases?: string[] | undefined;

  /**
   * External option for this package's fuse build.
   *
   * Accepts everything Rollup's `external` does **plus** two convenience
   * forms unique to vite-fuse:
   *
   * - **Negated strings** — `"!date-fns"` → embed `date-fns`.
   * - **Record\<string, boolean\>** — `{ react: true, "date-fns": false }`.
   *
   * When set, **merged** with the global
   * {@link ViteFuseOptions.external | external} — per-package entries
   * take priority over global entries.
   *
   * Bare specifiers (third-party packages from `node_modules`) are
   * **externalized by default**.  See {@link FuseExternalOption} for details.
   *
   * @see https://rollupjs.org/configuration-options/#external
   * @default undefined — inherits the global setting.
   */
  external?: FuseExternalOption | undefined;

  /**
   * Mark this package as having mutable source code. When Vite/Vitest is
   * running in watch mode, the plugin uses Vite's build watch mode for
   * incremental rebuilds and registers source files with Vite's watcher.
   * Watch mode is auto-detected — this flag is ignored outside of watch mode.
   */
  watch?: boolean | undefined;

  /**
   * Target platform for the fused bundle.
   *
   * - `"node"` — optimizes for Node.js. Built-in modules (`fs`, `path`,
   *   etc.) are left external, `__filename`/`__dirname`/`require` are
   *   preserved, and `package.json` `exports` conditions resolve with
   *   node-appropriate entries. Use for CLI tools, servers, native
   *   addons, or libraries meant to run on Node.
   *
   * - `"browser"` — targets the browser (default Vite behavior). Node.js
   *   built-ins are replaced with browser-externalized stubs.
   *
   * - `undefined` — inherits from the host Vite config (typically browser).
   *
   * @default undefined
   */
  platform?: "node" | "browser" | undefined;

  /** Per-package Vite build config (deep-merged on top of shared `viteOptions`). */
  viteOptions?: InlineConfig | undefined;

  /**
   * Eagerly build this package at initialization instead of lazily on first import.
   *
   * - `true` — prebuild this package regardless of the global
   *   {@link ViteFuseOptions.prebuildAll | prebuildAll} setting.
   * - `false` — skip prebuilding for this package even when the global flag is `true`.
   * - `undefined` — inherits the global setting.
   *
   * @default undefined
   */
  prebuild?: boolean | undefined;

  /**
   * Gzip compression level for this package's `.fuse` cache file.
   *
   * - `0` — no compression (fastest writes, largest files).
   * - `1` — best speed. Good balance for local cache files where write
   *   latency matters more than disk usage.
   * - `9` — best compression (smallest files, slowest writes).
   *
   * Accepts any `zlib` compression level from `0` to `9`.
   * Overrides the global {@link ViteFuseOptions.cacheCompressionLevel | cacheCompressionLevel}
   * for this package only.
   *
   * @default undefined — inherits the global setting (default `1`).
   */
  cacheCompressionLevel?: number | undefined;

  /**
   * Output module format for this package's fused bundle.
   *
   * - `"es"` — ECMAScript modules (`import`/`export`).
   * - `"cjs"` — CommonJS (`require`/`module.exports`).
   * - `undefined` — inherits {@link ViteFuseOptions.format | the global format},
   *   or auto-detects from the entry point extension and `package.json` `type`.
   *
   * @default undefined
   */
  format?: FuseBundleFormat | undefined;
}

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
 */
export interface ProcessChunksResult {
  /** Total code size in bytes across all output chunks. */
  bundleSize: number;
  /** Total number of modules included in all chunks. */
  moduleCount: number;
  /**
   * Pre-built `{ code, map }` suitable as a Vite/Rollup `load` hook return value.
   * `null` when no chunks produced code.
   */
  loadResult: LoadBundleResult | null;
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
  map: Rollup.SourceMapInput | null;
}

/**
 * Bundle data stored on {@link FusedPackage}.
 * Includes build stats and optional cache metadata so all per-build data lives in one object.
 */
export interface FusedBundleData {
  /**
   * Pre-built `{ code, map }` object suitable as a Vite/Rollup `load` hook return value.
   * Avoids allocating a new object on every `loadBundle()` call.
   * `null` when `writeOutFiles` is enabled — code lives on disk, not in memory.
   */
  readonly loadResult: LoadBundleResult | null;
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
  readonly outFile: string;
  /** Module identifier used in Vite's resolveId/load pipeline (virtual when writeOutFiles is false). */
  readonly moduleId: string;
  /** The original package configuration. */
  readonly config: FusePackageConfig;
}
