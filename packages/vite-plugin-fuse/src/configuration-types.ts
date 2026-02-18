import type { InlineConfig } from "vite";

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
   * Custom directory for storing fuse output and cache files.
   * When omitted, defaults to `node_modules/.cache/vite-fuse` under the
   * project root.
   */
  outDir?: string | undefined;

  /**
   * Optional prefix prepended to cached bundle filenames.
   * Useful when multiple plugin instances share the same cache directory
   * to prevent filename collisions.
   *
   * @example `"my-app-"` → output files like `my-app-lodash-es.mjs`
   */
  cachePrefix?: string | undefined;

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
}

/** Configuration for a single package to fuse. */
export interface FusePackageConfig {
  /**
   * Logical name used for the output filename and logging.
   * Also used as the import specifier when {@link aliases} is not provided.
   */
  name: string;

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
}
