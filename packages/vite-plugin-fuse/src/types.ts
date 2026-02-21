import type { InlineConfig, ResolvedConfig, Rollup } from "vite";
import type { InputOptions as RolldownInputOptions, OutputOptions as RolldownOutputOptions } from "rolldown";
import type { BuildOptions as EsbuildBuildOptions } from "esbuild";
import type { FuseFilterPattern } from ".";
import type { InvalidationGlobEntry } from "./utils/glob-hash";

export type { FuseFilterPattern, FuseFilterPatternItem } from "./core/externals";
export { compileExternalRegexFromInternal, escapeRegex } from "./core/externals";

/**
 * Vite inline config extended for fuse builds.
 *
 * This is currently an alias for Vite's {@link InlineConfig}.  It exists as a
 * named type so user configs can reference it explicitly:
 *
 * ```ts
 * import type { FuseViteConfig } from "vite-plugin-fuse";
 * const viteOverrides: FuseViteConfig = { build: { target: "esnext" } };
 * ```
 */
export type FuseViteConfig = InlineConfig;

/**
 * Output module format for fused bundles.
 *
 * Canonical values (matching Rollup's `ModuleFormat`):
 * - `"es"` — ECMAScript modules (`import`/`export`).
 * - `"cjs"` — CommonJS (`require`/`module.exports`).
 *
 * Convenience aliases (normalised internally):
 * - `"esm"` — alias for `"es"` (esbuild / everyday usage).
 * - `"commonjs"` — alias for `"cjs"` (Rollup / Node.js usage).
 *
 * When omitted or `undefined`, the format is auto-detected from the
 * entry point file extension and the nearest `package.json` `type` field
 * (following Node.js resolution rules).
 */
export type FuseBundleFormat = "es" | "cjs" | "esm" | "commonjs";

/**
 * Processing mode for a package entry.
 *
 * - `"bundle"` — all source files are bundled into a single output using Vite's
 *   build API.  Supports disk caching (`.fuse` files), output files (`.mjs`),
 *   subpath exports, and watch mode.
 *
 * - `"virtualize"` — runs the same Vite build pipeline as bundle mode but
 *   keeps everything in-memory.  No disk cache, no output files, no watch
 *   mode.  Aliases, resolve conditions, and the full Rollup transform
 *   pipeline are honoured.  Useful for local source packages or scenarios
 *   where persistent disk artefacts are undesirable.
 *
 * @default "bundle"
 */
export type FusePackageMode = "bundle" | "virtualize";

/**
 * Bundler engine for the fuse build.
 *
 * Four engines are supported, each with different trade-offs:
 *
 * - `"vite"` **(default)** — uses Vite's `build()` API (Rollup under the hood).
 *   Full compatibility with Vite/Rollup plugins, watch mode, subpath export
 *   metadata via Rollup's `getModuleInfo`, and all `viteOptions` overrides.
 *   This is the safest and most compatible choice.
 *
 * - `"esbuild"` — uses esbuild's `build()` API directly.  Roughly **1.5×
 *   faster** than the Vite path for typical packages because it bypasses
 *   Rollup's multi-pass pipeline and Vite's internal plugins.
 *   Does **not** support watch mode, Vite/Rollup plugins (`viteOptions.plugins`
 *   are ignored), or Rollup-specific features like `manualChunks`.
 *   Requires `esbuild` to be installed separately (`npm install -D esbuild`).
 *
 * - `"rolldown"` — **recommended for performance**.  Uses Rolldown's
 *   Rollup-compatible API — a Rust-native bundler roughly **1.5× faster**
 *   than Vite/Rollup while preserving Rollup plugin compatibility and
 *   inheriting all Vite configuration options (resolve settings, define map,
 *   build target, etc.).  Supports watch mode via Rolldown's native watcher.
 *   Produces the smallest output (full Oxc minification + dead-code elimination).
 *   Requires `rolldown` to be installed separately (`npm install -D rolldown`).
 *
 * When `watch: true` is set, bundlers that do not support watch mode
 * (currently only `"esbuild"`) automatically fall back to `"vite"`.
 *
 * @default "vite"
 */
export type FuseBundler = "vite" | "esbuild" | "rolldown";

// ── Plugin hook option types ─────────────────────────────────────────────

/**
 * Options passed to {@link ViteFuse.resolveImport}, matching Vite's
 * `resolveId` hook signature so subclass overrides receive the full context.
 *
 * @see https://vitejs.dev/guide/api-plugin#resolveId
 */
export interface FuseResolveOptions {
  /** Import attributes (e.g. `{ type: 'json' }` from `import … with { type: 'json' }`). */
  attributes?: Record<string, string> | undefined;
  /** Custom plugin-specific metadata. */
  custom?: Record<string, unknown> | undefined;
  /** `true` when resolving for server-side rendering. */
  ssr?: boolean | undefined;
  /** `true` when the import is the build entry point. */
  isEntry?: boolean | undefined;
}

/**
 * Options passed to {@link ViteFuse.loadBundle}, matching Vite's
 * `load` hook signature so subclass overrides receive the full context.
 *
 * @see https://vitejs.dev/guide/api-plugin#load
 */
export interface FuseLoadOptions {
  /** `true` when loading for server-side rendering. */
  ssr?: boolean | undefined;
}

// ── Shared options ───────────────────────────────────────────────────────

/**
 * Options shared between {@link ViteFuseOptions} (global defaults) and
 * {@link FusePackageConfig} (per-package overrides).
 *
 * When set on `ViteFuseOptions`, these act as defaults for all packages.
 * When set on `FusePackageConfig`, they override the corresponding global value.
 */
export interface FuseSharedOptions {
  /**
   * Processing mode.
   *
   * - `"bundle"` — source files are bundled into a single output.
   * - `"virtualize"` — files are served from memory without bundling.
   *   Bundle-only options ({@link viteOptions},
   *   {@link cacheCompressionLevel}, {@link format}) are ignored.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages (default `"bundle"`).
   * **Per-package ({@link FusePackageConfig}):** overrides the global mode.
   *
   * @see {@link FusePackageMode}
   * @default "bundle"
   */
  mode?: FusePackageMode | undefined;

  /**
   * Bundler engine used for the package build.
   *
   * - `"vite"` (default) — full Vite/Rollup pipeline.  Supports watch mode,
   *   Vite plugins, and all `viteOptions` overrides.
   * - `"esbuild"` — uses esbuild's `build()` API directly for ~1.5× faster
   *   builds.  Does **not** support watch mode or Vite/Rollup plugins.
   *   Falls back to `"vite"` when `watch: true`.
   *   Requires: `npm install -D esbuild`.
   * - `"rolldown"` — **recommended for performance**.  Uses Rolldown's
   *   Rust-native Rollup-compatible API for the fastest builds while
   *   inheriting all Vite configuration options.  Supports watch mode.
   *   Produces the smallest output (full Oxc minification).
   *   Requires: `npm install -D rolldown`.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global bundler.
   *
   * **Mode:** both — works in bundle and virtualize modes.
   *
   * @see {@link FuseBundler}
   * @default "vite"
   */
  bundler?: FuseBundler | undefined;

  /**
   * Output module format for the fused bundle.
   *
   * - `"es"` / `"esm"` — ECMAScript modules (`import`/`export`).
   * - `"cjs"` / `"commonjs"` — CommonJS (`require`/`module.exports`).
   * - `undefined` — auto-detect from entry point extension and
   *   `package.json` `type` field.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global format.
   *
   * **Mode:** bundle only — virtualized packages serve the original file as-is.
   *
   * @default undefined
   */
  format?: FuseBundleFormat | undefined;

  /**
   * Controls whether path-related module intrinsics (`__dirname`,
   * `__filename`, `import.meta.dirname`, `import.meta.filename`,
   * `import.meta.url`, `import.meta.resolve`) are replaced with their
   * original source-file values during bundling.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages (default `false`).
   * **Per-package ({@link FusePackageConfig}):** overrides the global setting.
   *
   * **Mode:** bundle only — virtualized packages serve the original file
   * and intrinsics already point to the correct paths.
   *
   * Disabled by default because the per-file transform adds
   * measurable overhead, and most packages do not rely on path intrinsics
   * pointing to their own source directory.
   *
   * @default false
   */
  preservePaths?: boolean | undefined;

  /**
   * Gzip compression level for `.fuse` cache files.
   *
   * - `0` — no compression (fastest writes, largest files).
   * - `1` — best speed (default). Good balance for local cache files
   *   where write latency matters more than disk usage.
   * - `9` — best compression (smallest files, slowest writes).
   *
   * Accepts any `zlib` compression level from `0` to `9`.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global level.
   *
   * **Mode:** bundle only — virtualized packages have no cache files.
   *
   * @default 1
   */
  cacheCompressionLevel?: number | undefined;

  /**
   * Vite build config applied to the fuse build.
   *
   * Used by all bundler engines as the base configuration — Vite resolve
   * settings, define map, build target, etc. are inherited from this.
   *
   * **Global ({@link ViteFuseOptions}):** shared base config for every bundle.
   * **Per-package ({@link FusePackageConfig}):** deep-merged on top of the
   * global config when both are specified.
   *
   * **Mode:** bundle only — ignored in virtualize mode.
   */
  viteOptions?: FuseViteConfig | undefined;

  /**
   * Rolldown-specific build options.
   *
   * Applied only when `bundler` is `"rolldown"`.  These are merged on top of
   * the options that vite-plugin-fuse computes internally — use this to
   * fine-tune rolldown's input/output behaviour (minification, tree-shaking,
   * comments, etc.) without losing the plugin's defaults.
   *
   * Requires `rolldown` to be installed (`npm install -D rolldown`).
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages using rolldown.
   * **Per-package ({@link FusePackageConfig}):** overrides the global config.
   *
   * **Mode:** bundle only — ignored in virtualize mode.
   */
  rolldownOptions?:
    | {
        /** Overrides for rolldown's input options (plugins, treeshake, etc.). */
        input?: Partial<RolldownInputOptions>;
        /** Overrides for rolldown's output options (minify, comments, banner, etc.). */
        output?: Partial<RolldownOutputOptions>;
      }
    | undefined;

  /**
   * Esbuild-specific build options.
   *
   * Applied only when `bundler` is `"esbuild"`.  These are merged on top of
   * the options that vite-plugin-fuse computes internally — use this to
   * fine-tune esbuild's behaviour (loader map, define, external patterns,
   * etc.) without losing the plugin's defaults.
   *
   * Requires `esbuild` to be installed (`npm install -D esbuild`).
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages using esbuild.
   * **Per-package ({@link FusePackageConfig}):** overrides the global config.
   *
   * **Mode:** bundle only — ignored in virtualize mode.
   */
  esbuildOptions?: Partial<EsbuildBuildOptions> | undefined;

  /**
   * Target platform for the fused bundle.
   *
   * - `"node"` — optimizes for Node.js. Built-in modules (`fs`, `path`,
   *   etc.) are left external, `__filename`/`__dirname`/`require` are
   *   preserved, and `package.json` `exports` conditions resolve with
   *   node-appropriate entries.
   * - `"browser"` — targets the browser (default Vite behavior). Node.js
   *   built-ins are replaced with browser-externalized stubs.
   * - `undefined` — inherits from the host Vite config (typically browser).
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global platform.
   *
   * **Mode:** both — platform affects resolution in both modes.
   *
   * @default undefined
   */
  platform?: "node" | "browser" | undefined;

  /**
   * Controls subpath export support.
   *
   * - `true` (default) — enables subpath resolution. Combined with
   *   {@link subpathsPackageExports}, discovers all subpath exports from
   *   `package.json` `exports` and generates per-subpath proxy modules.
   * - `false` — subpath imports fall through to Vite's normal resolution.
   *   **Tip:** disabling subpaths can noticeably improve build speed for
   *   large packages with many files, because it skips export-field
   *   parsing and proxy module generation.
   * - `string[]` — only the listed subpath suffixes are treated as exports.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global setting.
   *
   * **Mode:** bundle only — subpaths are not resolved in virtualize mode.
   *
   * @default true
   */
  subpaths?: boolean | string[] | undefined;

  /**
   * Whether to parse `package.json` `exports` for automatic subpath discovery.
   *
   * Only effective when {@link subpaths} is `true`. When `subpaths` is a
   * `string[]`, the exports field is always consulted for the listed subpaths.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global setting.
   *
   * **Mode:** bundle only — subpath discovery is not performed in virtualize mode.
   *
   * @default false
   */
  subpathsPackageExports?: boolean | undefined;

  /**
   * Additional import specifiers that should resolve to this bundle.
   * When provided, **only these** specifiers are matched (not the package name).
   * When omitted, the package name is used as the sole specifier.
   *
   * **Global ({@link ViteFuseOptions}):** default aliases for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global aliases.
   *
   * **Mode:** both — aliases apply in both bundle and virtualize modes.
   */
  aliases?: string[] | undefined;

  /**
   * Mark this package as having mutable source code. In watch mode, the
   * plugin uses Vite's build watch for incremental rebuilds and registers
   * source files with Vite's watcher.
   *
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global setting.
   *
   * **Mode:** bundle only — virtualized packages do not use Rollup watchers.
   *
   * @default false
   */
  watch?: boolean | undefined;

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
   * **Global ({@link ViteFuseOptions}):** default for all packages.
   * **Per-package ({@link FusePackageConfig}):** overrides the global setting.
   *
   * **Mode:** both — works in bundle and virtualize modes.
   *
   * @default false
   */
  writeOutFiles?: boolean | undefined;
}

/** Options for {@link ViteFuse}. */
export interface ViteFuseOptions extends FuseSharedOptions {
  /** Package configurations to fuse. */
  packages: FusePackageConfig[];

  /** Disable the plugin entirely (pass-through mode). @default false */
  disabled?: boolean | undefined;

  /**
   * Additional patterns to **force external** across **all** package builds.
   *
   * These patterns are merged into every package's external list alongside
   * the per-package {@link FusePackageConfig.external} patterns.  Use this
   * to apply project-wide external rules without repeating them in each
   * package config.
   *
   * **Path resolution:** relative paths (`"./foo"`, `"../bar"`) are
   * resolved against the project root.  Bare specifiers and absolute
   * paths are used as-is.
   *
   * **Merge behaviour:** global and per-package externals are combined
   * (unioned), never replaced.  To fully control a package's externals,
   * set this to `undefined` and use only per-package
   * {@link FusePackageConfig.external}.
   *
   * **Vite host fallback:** when **neither** global nor per-package
   * `external` is set, the host Vite config's
   * `build.rollupOptions.external` entries (strings and RegExps only)
   * are inherited as a convenience fallback.  Setting either global or
   * per-package `external` (even to `[]`) disables this fallback.
   *
   * - `string` — matches the specifier and all its subpaths.
   *   Relative paths are resolved against the project root.
   * - `RegExp` — externalise any specifier matching this pattern.
   *   May have flags except `g` (stateful).
   * - `(string | RegExp | null | false | undefined)[]` — mixed array;
   *   falsy items are silently ignored.
   * - `Record<string, boolean>` — `true` entries are treated as strings.
   *
   * **Mode:** bundle only — externals are not relevant in virtualize mode.
   *
   * @see {@link FuseFilterPattern}
   * @default undefined
   */
  external?: FuseFilterPattern | undefined;

  /**
   * Controls disk caching of build outputs.
   * - `true` — enable caching.
   * - `false` — disable disk caching entirely; bundles are built in-memory
   *   with no disk I/O and always rebuilt on each run.
   * - `undefined` (default) — auto-detect: enabled locally, **disabled in CI**
   *   (GitHub Actions, TeamCity, or any environment with `CI=true`).
   *
   * **Mode:** bundle only — virtualized packages are always served from memory.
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
   *
   * **Mode:** both — used by bundle and virtualize modes for output paths.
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
   *
   * **Mode:** bundle only — virtualized packages have no cache files.
   */
  cacheDir?: string | undefined;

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
   * **Mode:** bundle only — virtualized packages have no cache.
   *
   * @default undefined
   */
  cacheInvalidationGlobs?: InvalidationGlobEntry[] | undefined;
}

/** Configuration for a single package to fuse. */
export interface FusePackageConfig extends FuseSharedOptions {
  /**
   * Logical name used for the output filename and logging.
   * Also used as the import specifier when {@link aliases} is not provided.
   */
  name: string;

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
   *
   * **Mode:** both — required for both bundle and virtualize modes.
   */
  entryPoint?: string | string[] | undefined;

  /**
   * Packages / patterns to **bundle** (not externalise) during this
   * package's build.
   *
   * Bare specifiers are externalised by default. Use this option to
   * pull specific dependencies into this package's bundle.
   *
   * The package's own name and aliases are automatically added — you
   * do not need to list them here.
   *
   * - `string` — package name (e.g. `"date-fns"`). Matches the package
   *   and all its subpath imports.
   * - `RegExp` — include any specifier matching this pattern.
   *   Must have **no flags** (cannot merge into one regex).
   * - `(string | RegExp | null | false | undefined)[]` — mixed array;
   *   falsy items are silently ignored.
   * - `Record<string, boolean>` — `true` = internal, `false` = no-op.
   *
   * **Mode:** bundle only — externals are not relevant in virtualize mode.
   *
   * @see {@link FuseFilterPattern}
   * @default undefined
   */
  internal?: FuseFilterPattern | undefined;

  /**
   * Additional patterns to **force external** during this package's build.
   *
   * Can target any specifier including relative and absolute paths.
   * `external` takes priority over `internal` — each pattern is tested
   * independently as a separate regex in the bundler's external array.
   *
   * **Merge behaviour:** per-package externals are combined with the
   * global {@link ViteFuseOptions.external} patterns (union, not replace).
   * To use only per-package patterns, leave the global `external` unset.
   *
   * **Path resolution:** relative paths (`"./foo"`, `"../bar"`) are
   * resolved against the project root — the same behaviour as the
   * global option.
   *
   * **Vite host fallback:** when **neither** global
   * ({@link ViteFuseOptions.external}) nor per-package `external` is
   * set, the host Vite config's `build.rollupOptions.external` entries
   * (strings and RegExps only) are inherited.  Setting either this or
   * the global `external` (even to `[]`) disables that fallback.
   *
   * - `string` — matches the specifier and subpaths.
   *   Relative paths are resolved against the project root.
   * - `RegExp` — externalise any specifier matching this pattern.
   *   May have flags (except `g`).
   * - `(string | RegExp | null | false | undefined)[]` — mixed array;
   *   falsy items are silently ignored.
   *
   * **Mode:** bundle only — externals are not relevant in virtualize mode.
   *
   * @see {@link FuseFilterPattern}
   * @default undefined
   */
  external?: FuseFilterPattern | undefined;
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
  sharedViteOptions: FuseViteConfig | undefined;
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
