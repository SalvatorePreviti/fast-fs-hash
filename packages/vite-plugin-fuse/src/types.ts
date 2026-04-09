import type { Rollup } from "vite";
import type { FusedPackage } from "./core/FusedPackage";
import type { FuseFilterPattern } from "./core/externals";
import type { InvalidationGlobEntry } from "./utils/glob-hash";

export type { FuseFilterPattern, FuseFilterPatternItem } from "./core/externals";
export { compileExternalRegexFromInternal, escapeRegex } from "./core/externals";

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

// ── Fused package options (per-bundle) ──────────────────────────────────

/**
 * Options for a fused package bundle. Each bundle is fully self-contained —
 * nothing is inherited from the host Vite config.
 */
export interface FusedPackageOptions {
  /** Logical name of the package (used for output filename and logging). */
  name: string;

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

  /**
   * Output module format. When omitted, auto-detected from the entry file
   * extension and the nearest `package.json` `type` field.
   */
  format?: FuseBundleFormat | undefined;

  /** Target platform. */
  platform?: "node" | "browser" | undefined;

  /** Per-bundle resolve-extensions list. Default: `['.mjs','.js','.mts','.ts','.jsx','.tsx','.json','.cts','.cjs']`. */
  extensions?: string[] | undefined;

  /** Per-bundle resolve-conditions list. Default: `[]`. */
  conditions?: string[] | undefined;

  /** Per-bundle resolve main-fields list. Default: `['module','main']`. */
  mainFields?: string[] | undefined;

  /** Follow symlinks (`false`) or keep them (`true`). Default: `false`. */
  preserveSymlinks?: boolean | undefined;

  /** Per-bundle define map. Default: `{}`. */
  define?: Record<string, string> | undefined;

  /**
   * Packages / patterns to **bundle** (not externalise).
   *
   * The package's own name and aliases are automatically added — you do not
   * need to list them here.
   */
  internal?: FuseFilterPattern | undefined;

  /** Packages / patterns to force **external**. */
  external?: FuseFilterPattern | undefined;

  /**
   * Additional import specifiers that should resolve to this bundle.
   * When provided, **only these** specifiers are matched (not the package name).
   */
  aliases?: string[] | undefined;

  /**
   * Controls subpath export support.
   *
   * - `true` — enable subpath resolution.
   * - `false` — disable subpath resolution entirely.
   * - `string[]` — only the listed subpath suffixes are treated as exports.
   *
   * @default true
   */
  subpaths?: boolean | string[] | undefined;

  /**
   * Whether to parse `package.json` `exports` for automatic subpath discovery.
   *
   * @default false
   */
  subpathsPackageExports?: boolean | undefined;

  /**
   * Processing mode.
   *
   * - `"bundle"` (default) — source files are bundled into a single output.
   * - `"virtualize"` — files are served from memory without bundling.
   */
  mode?: FusePackageMode | undefined;

  /**
   * Enable watch mode for this bundle (only effective when the bundler
   * subclass supports watch and the host build itself is in watch mode).
   *
   * @default false
   */
  watch?: boolean | undefined;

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

  /** Extra Rollup-compatible plugins appended to the rolldown plugin list. */
  plugins?: Rollup.Plugin[] | undefined;

  /** Escape hatch: overrides merged on top of the computed rolldown options. */
  rolldown?:
    | {
        input?: Partial<import("rolldown").InputOptions>;
        output?: Partial<import("rolldown").OutputOptions>;
      }
    | undefined;
}

// ── ViteFuse options ─────────────────────────────────────────────────────

/** Options for {@link ViteFuse}. */
export interface ViteFuseOptions {
  /**
   * Bundle instances to fuse. Each element is a fully-constructed
   * {@link FusedPackage}.
   */
  bundles: FusedPackage[];

  /** Disable the plugin entirely (pass-through mode). @default false */
  disabled?: boolean | undefined;

  /**
   * Silence the owner's default logging methods
   * (`onCacheCleared`, `onDuplicateSpecifier`). Override individual
   * methods on a {@link ViteFuse} subclass to customise behaviour;
   * flipping this flag is the simple escape hatch for tests.
   *
   * @default false
   */
  silent?: boolean | undefined;

  /**
   * Controls disk caching of build outputs.
   * - `true` — enable caching.
   * - `false` — disable disk caching entirely.
   * - `undefined` (default) — auto-detect: enabled locally, disabled in CI.
   */
  cache?: boolean | undefined;

  /**
   * Custom directory for storing fuse output files (`.mjs`).
   *
   * - **Absolute path** — used as-is.
   * - **Relative path** — resolved from `node_modules/.cache/` under the
   *   project root.
   * - **Omitted** — defaults to {@link cacheDir} when set, otherwise
   *   `node_modules/.cache/vite-fuse` under the project root.
   */
  outDir?: string | undefined;

  /**
   * Custom directory for storing `.fsh` binary cache files.
   *
   * - **Absolute path** — used as-is.
   * - **Relative path** — resolved from `node_modules/.cache/` under the
   *   project root.
   * - **Omitted** — defaults to {@link outDir} when set, otherwise
   *   `node_modules/.cache/vite-fuse` under the project root.
   */
  cacheDir?: string | undefined;

  /**
   * Glob patterns whose matched file contents are hashed into the cache key.
   *
   * When any file matching these patterns changes, every cached `.fsh`
   * bundle is automatically invalidated.
   *
   * @default undefined
   */
  cacheInvalidationGlobs?: InvalidationGlobEntry[] | undefined;
}

// ── Subpath export types ─────────────────────────────────────────────────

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

// ── Plugin types ─────────────────────────────────────────────────────────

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
   * Pre-built `{ code, map }` suitable as a `load` hook return value.
   * `null` when no chunks produced code.
   */
  loadResult: LoadBundleResult | null;
  /**
   * Sorted absolute paths of non-virtual input files from the bundle.
   * Used exclusively for cache validation (mtime/size checks).
   * `null` when caching is disabled.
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
   * Pre-built `{ code, map }` object suitable as a `load` hook return value.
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
  /** Module identifier used in the resolveId/load pipeline. */
  readonly moduleId: string;
  /** The original per-bundle options. */
  readonly options: FusedPackageOptions;
}
