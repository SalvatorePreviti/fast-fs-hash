import type { InputOptions, ModuleFormat, OutputOptions, SourceMapInput, WatcherOptions } from "rolldown";
import type { FuseFilterPattern } from "./externals";

/**
 * Processing mode for a package entry.
 *
 * - `"bundle"` — all source files are bundled into a single output.
 *   Supports disk caching (`.fsh` files), output files (`.mjs`),
 *   subpath exports, and watch mode.
 *
 * - `"virtualize"` — runs the same build pipeline as bundle mode but
 *   keeps everything in-memory.  No disk cache, no output files, no watch
 *   mode.
 *
 * @default "bundle"
 */
export type FusePackageMode = "bundle" | "virtualize";

/**
 * Rolldown {@link InputOptions} fields that vite-fuse owns or that collide
 * with vite-fuse-specific options. These are stripped from the base type
 * so {@link FusedPackageOptions} can redefine them with narrower semantics.
 *
 * - `input` / `cwd` — computed from `entryPoint` + the build environment.
 * - `logLevel` / `onLog` / `onwarn` — forced to `"warn"` by the build pipeline.
 * - `watch` — vite-fuse widens rolldown's `WatcherOptions | false` to also
 *   accept `true` as a shorthand for `{}` (enable with defaults).
 * - `external` — vite-fuse uses its own richer {@link FuseFilterPattern} shape
 *   (record form + implicit merging with {@link FusedPackageOptions.internal}).
 */
type StrippedInputOptions = Omit<
  InputOptions,
  "input" | "cwd" | "logLevel" | "onLog" | "onwarn" | "watch" | "external"
>;

/**
 * Options for a fused package bundle. Each bundle is fully self-contained —
 * nothing is inherited from the host Vite config.
 *
 * Extends rolldown's {@link InputOptions} so every field rolldown accepts
 * (`plugins`, `resolve`, `transform`, `platform`, `treeshake`, `tsconfig`,
 * `moduleTypes`, `optimization`, `checks`, …) is directly available with
 * rolldown's own semantics. See the rolldown documentation for the full
 * list of inherited fields.
 *
 * A handful of fields are **omitted** from the base type and redefined
 * below because vite-fuse owns or narrows their semantics: `input`, `cwd`,
 * `logLevel`, `onLog`, `onwarn`, `watch`, `external`.
 */
export interface FusedPackageOptions extends StrippedInputOptions {
  //  - Identity

  /** Logical name of the package (used for output filename and logging). */
  name: string;

  /** Working directory. Defaults to `process.cwd()`. */
  cwd?: string | undefined;

  /**
   * Controls disk caching.
   * - `true` — enable caching.
   * - `false` — disable disk caching entirely.
   * - `undefined` (default) — auto-detect: enabled locally, disabled in CI.
   */
  cache?: boolean | undefined;

  /**
   * Directory for output `.mjs` files.
   * Absolute or relative to `node_modules/.cache/` under `cwd`.
   * Defaults to `cacheDir` or `node_modules/.cache/vite-fuse`.
   */
  outDir?: string | undefined;

  /**
   * Directory for `.fuse` binary cache files.
   * Absolute or relative to `node_modules/.cache/` under `cwd`.
   * Defaults to `outDir` or `node_modules/.cache/vite-fuse`.
   */
  cacheDir?: string | undefined;

  /**
   * Path(s) to the entry point(s).
   *
   * - `string` — a single entry point.
   * - `string[]` — multiple entry points whose exports are **merged** into
   *   a single output bundle. An error is logged if two entries export the
   *   same name.
   * - `undefined` — the bare package name is used so resolution follows
   *   `package.json` `module`/`exports` fields.
   */
  entryPoint?: string | string[] | undefined;

  //  - Output-side overrides

  /**
   * Output module format. When omitted, auto-detected from the entry file
   * extension and the nearest `package.json` `type` field (Node.js rules).
   *
   * This is a convenience shortcut for `output.format`; setting both is
   * equivalent to setting `output.format` alone (the latter wins).
   */
  format?: ModuleFormat | undefined;

  /**
   * Overrides merged on top of the computed rolldown output options.
   *
   * A number of output fields are forced by vite-fuse (`file`, `minify`,
   * `codeSplitting`, `externalLiveBindings`, `sourcemapPathTransform`,
   * `exports`, `sourcemap`) — overriding them is supported but may break
   * downstream tooling that depends on the forced defaults.
   */
  output?: Partial<OutputOptions> | undefined;

  //  - Vite-fuse-owned resolution overrides

  /**
   * Packages / patterns to **bundle** (not externalise).
   *
   * The package's own name and aliases are automatically added — you do not
   * need to list them here.
   */
  internal?: FuseFilterPattern | undefined;

  /**
   * Packages / patterns to force **external**.
   *
   * This replaces rolldown's native {@link InputOptions.external} with
   * vite-fuse's richer {@link FuseFilterPattern} form (accepts strings,
   * regexps, arrays, and `Record<string, boolean>`). Under the hood the
   * pattern is compiled to a single regex and passed to rolldown's
   * `external` option, prepended with the merged `internal` mask.
   */
  external?: FuseFilterPattern | undefined;

  /**
   * Additional import specifiers that should resolve to this bundle.
   * When provided, **only these** specifiers are matched (not the package name).
   */
  aliases?: string[] | undefined;

  //  - Vite-fuse-specific policy

  /**
   * Enable subpath export proxying. When `true`, all imports (including the
   * main entry) resolve through virtual proxy modules for correct ESM semantics.
   * @default true
   */
  subpaths?: boolean | undefined;

  /**
   * Processing mode.
   *
   * - `"bundle"` (default) — source files are bundled into a single output.
   * - `"virtualize"` — files are served from memory without bundling.
   */
  mode?: FusePackageMode | undefined;

  /**
   * Controls watch mode for this bundle. Only effective when the host
   * build is itself in watch mode; otherwise a single build is performed.
   *
   * Widens rolldown's {@link InputOptions.watch} (`WatcherOptions | false`)
   * to also accept `true` as a shorthand for `{}` (enable with defaults).
   * The full rolldown `WatcherOptions` shape is supported for tuning
   * `include`, `exclude`, `buildDelay`, `clearScreen`, etc.
   *
   * - `false` / `undefined` — single build via rolldown's `build()`.
   * - `true` — watch with default options (equivalent to `{}`).
   * - `WatcherOptions` — watch with the provided options.
   *
   * @default false
   */
  watch?: boolean | WatcherOptions | undefined;

  /**
   * Write the `.mjs` (and `.mjs.map`) module files to disk alongside the
   * binary `.fsh` cache file.
   *
   * @default false
   */
  writeOutFiles?: boolean | undefined;

  /**
   * Replace path intrinsics (`__dirname`, `__filename`, `import.meta.*`)
   * with their per-file resolved values.
   *
   * Defaults to `false` in bundle mode, `true` in virtualize mode.
   */
  preservePaths?: boolean | undefined;

  /**
   * Silence the package's default logging methods (`onBundleLoaded`,
   * `onBuildFailed`, watch/cache/subpath warnings, etc.). Override
   * individual methods on a {@link FusedPackage} subclass to customise
   * behaviour; flipping this flag is the simple escape hatch for tests.
   *
   * @default false
   */
  silent?: boolean | undefined;

  /**
   * Additional absolute file paths to fold into the cache validation set.
   * Each file's `path + mtime + size` is hashed alongside the bundle's
   * own input files; touching any of them invalidates the cached `.fsh`.
   *
   * Use this for files the bundle depends on but rolldown does not
   * traverse — sibling JSON / TOML / template files, generated stubs,
   * or anything pulled in via runtime `require()` that the static
   * analysis cannot discover. The user is responsible for resolving any
   * glob patterns into a flat absolute-path list.
   *
   * @default undefined
   */
  extraCacheFiles?: string[] | undefined;
}

/**
 * Metadata for a resolved subpath export of a bundled package.
 */
export interface SubpathExportInfo {
  /** The full import specifier (e.g., `"lodash-es/merge"`). */
  readonly specifier: string;
  /** Pre-computed virtual module ID (`"virtual:vite-fuse:" + specifier`). */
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
   */
  liveBindingExports: string[];
}

/** Return type of a bundle's `load` hook. */
export interface LoadBundleResult {
  code: string;
  map: SourceMapInput | null;
}

/** Bundle data stored on {@link FusedPackage}. */
export interface FusedBundleData {
  /** `null` when `writeOutFiles` is enabled — code lives on disk, not in memory. */
  readonly loadResult: LoadBundleResult | null;
  bundleSize: number;
  moduleCount: number;
}
