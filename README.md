## Performance

### Caching

- Fused bundles are cached in `node_modules/.cache/vite-fuse/` by default. You can set a custom cache directory with the `cacheDir` option.
- The cache is validated using file modification times and a config hash. If any source file changes, the bundle is rebuilt.
- To force a full rebuild, use the `--clear-cache` CLI flag or set the `VITE_FUSE_CLEAR_CACHE` environment variable.

### Lazy On-Demand Builds

- Packages are built lazily on first import — only the packages your code actually uses are built.
- Concurrent callers coalesce on the same build promise, so multiple test files importing the same package don't trigger duplicate work.
- A module-level build lock serialises builds targeting the same output file across ViteFuse instances (e.g. SSR + client, Vitest workspaces).

### Cold Start Speed

- Fusing large packages into a single file dramatically reduces module graph resolution time for Vitest and Vite dev server cold starts.
- For best results, fuse your heaviest dependencies and any internal packages with many files.
- Use the `getBundleStats()` method on the `ViteFuse` instance to inspect bundle sizes and module counts.

### Minification

- Bundles are minified using esbuild by default, which is extremely fast and suitable for most use cases.
- You can override minification settings via the `viteOptions` config if needed.

### In-memory Optimization

- During dev and test runs, bundle code and metadata are kept in memory for fast repeated access.
- Only the initial build or cache miss triggers disk I/O.

### Tips

- For monorepos, fuse shared internal packages to avoid repeated cold graph walks.
- Use the event system to monitor build and cache activity for further optimization.

# vite-plugin-fuse

A [Vite](https://vite.dev/) plugin that fuses specified packages into single ESM files using [Vite](https://vite.dev/)'s library mode.
Designed to speed up [Vitest](https://vitest.dev/) test runs, benchmarks, and dev-server startup by collapsing heavy dependency trees into a single file per package.

> **[API Documentation](https://SalvatorePreviti.github.io/vite-plugin-fuse/)** — full TypeDoc reference.

## Why?

Large dependencies like `lodash-es`, `rxjs`, or internal monorepo packages can consist of hundreds of modules. Every `import` that [Vite](https://vite.dev/) resolves adds overhead — especially in [Vitest](https://vitest.dev/) where each test file triggers a fresh module graph walk. Fusing collapses an entire package into one `.mjs` file:

- **Faster cold starts** — one file to resolve instead of hundreds.
- **Singleton semantics** — all subpath imports (e.g. `lodash-es/merge`) resolve to the same bundle, preserving object identity.
- **Watch mode rebuilds** — packages flagged with `watch: true` trigger incremental [Vite](https://vite.dev/) rebuilds on source changes.

## Requirements

- **Node.js** ≥ 22.0.0
- **[Vite](https://vite.dev/)** ≥ 5.0.0 (peer dependency)

## Installation

```bash
npm install -D vite-plugin-fuse
```

## Quick Start

### Fusing an npm package

```ts
// vitest.config.ts  (or vite.config.ts)
import { defineConfig } from "vitest/config";
import { ViteFuse } from "vite-plugin-fuse";

export default defineConfig({
  plugins: [
    new ViteFuse({
      packages: [{ name: "lodash-es", subpaths: true }],
    }).plugin,
  ],
});
```

Every `import "lodash-es"` or `import "lodash-es/merge"` in your project will now resolve to a single fused ESM bundle cached in `node_modules/.cache/vite-fuse/`.

### Fusing a local package by path

You can also fuse local code by pointing `entryPoint` at a relative path and assigning it a virtual name:

```ts
new ViteFuse({
  packages: [
    {
      name: "my-utils",
      subpaths: false,
      entryPoint: "./packages/shared/src/index.ts",
      watch: true,
    },
  ],
}).plugin;
```

Now `import "my-utils"` resolves to a fused bundle of `./packages/shared/src/index.ts`. With `watch: true`, source changes trigger an automatic rebuild.

### Combining npm and local packages

```ts
new ViteFuse({
  packages: [
    { name: "lodash-es", subpaths: true },
    { name: "rxjs", subpaths: true },
    {
      name: "my-lib",
      subpaths: false,
      entryPoint: "./packages/my-lib/src/index.ts",
      watch: true,
    },
  ],
}).plugin;
```

## Usage Examples

### Custom Aliases

Route multiple specifiers to one bundle:

```ts
new ViteFuse({
  packages: [
    {
      name: "my-utils",
      subpaths: false,
      entryPoint: "./packages/utils/src/index.ts",
      aliases: ["my-utils", "@my-org/utils"],
    },
  ],
}).plugin;
```

Both `import "my-utils"` and `import "@my-org/utils"` resolve to the same bundle.

### Build Hooks

Assign optional callbacks on the `ViteFuse` instance to observe the build lifecycle:

```ts
const fuse = new ViteFuse({
  packages: [{ name: "my-lib", subpaths: true }],
});

fuse.onBuildStart = (pkg) => console.log(`Building ${pkg.name}…`);
fuse.onBuildEnd = (pkg) =>
  console.log(
    `Built ${pkg.name} in ${pkg.buildTime.toFixed(0)}ms — ${pkg.moduleCount} modules, ${pkg.bundleSize} bytes`,
  );
fuse.onBuildError = (pkg, err) => console.error(`Build failed for ${pkg.name}:`, err.message);

// Use fuse.plugin in your Vite/Vitest config
```

### Event System

Assign the `onEvent` callback on the `ViteFuse` instance to receive **every** structured event emitted by the plugin — builds, cache hits, errors, watch rebuilds, and debug diagnostics:

```ts
const fuse = new ViteFuse({
  packages: [{ name: "my-lib", subpaths: true }],
});

fuse.onEvent = (event) => {
  console.log(`[${event.key}]`, event.toString());
};
```

Every event implements the `FuseEvent` interface with a unique `key` discriminant, a `level` (`"debug"`, `"info"`, `"warn"`, `"error"`), and a back-reference to the plugin instance. Use `event.key` in a `switch` for type-safe programmatic handling. Available event keys include `bundle-loaded`, `build-failed`, `cache-cleared`, `conflicting-export`, `watch-rebuild`, and more. See the `eventTypes` export for the full list of event constructors.

### Watch Mode

For local packages with mutable source, enable `watch` for incremental rebuilds:

```ts
new ViteFuse({
  packages: [
    {
      name: "my-components",
      subpaths: false,
      entryPoint: "./packages/components/src/index.ts",
      watch: true,
    },
  ],
}).plugin;
```

When [Vitest](https://vitest.dev/)/[Vite](https://vite.dev/) is running in watch mode, file changes trigger an incremental rebuild and invalidate the module graph so affected tests re-run automatically.

### Node.js Platform

For packages that use Node.js built-ins (`fs`, `path`, etc.) or rely on `__filename`/`__dirname`/`require`, set `platform: "node"` so those references are preserved:

```ts
new ViteFuse({
  packages: [
    {
      name: "my-cli-utils",
      subpaths: false,
      entryPoint: "./packages/cli/src/index.ts",
      platform: "node",
    },
  ],
}).plugin;
```

Without this, Node.js built-ins are replaced with browser-externalized stubs (the default Vite behavior).

## How It Works

1. **`configResolved`** — resolves each package entry point and computes an output path in the cache directory.
2. **`resolveId`** — intercepts bare imports matching a fused package name (or alias). On first hit, triggers a lazy build via `vite.build()` in library mode to produce a single ESM file. Concurrent imports of the same package share a single build promise.
3. **Disk cache** — built bundles are written to `node_modules/.cache/vite-fuse/` (or a custom `cacheDir`). On subsequent runs the cache is reused when the source files’ modification times and config hash match, skipping the build entirely. Packages with `watch: true` skip the cache when running in watch or serve mode — they are always rebuilt using Vite’s incremental watcher.
4. **Subpath proxies** — when `subpaths: true`, virtual proxy modules re-export individual subpath entry points (e.g. `lodash-es/merge`) from the single bundle, preserving singleton semantics and live ESM bindings.

## Benchmarks

Each benchmark imports a package inside an isolated Worker thread (simulating [Vitest](https://vitest.dev/)'s fork/thread pool where every test file starts with a cold module cache).

<!-- BENCHMARKS:START -->

Results from Node.js v22.22.0, Vitest 4.x:

### Large package (2 000 modules) — 20 isolated test files

| Scenario                | Mean (ms) | Throughput (hz) | Relative         |
| ----------------------- | --------- | --------------- | ---------------- |
| **Fused** (single .mjs) | 1 397     | 0.72            | **3.44× faster** |
| Raw source (multi-file) | 4 809     | 0.21            | baseline         |

The plugin collapses 2 000 source modules into one file, cutting per-file cold-start time by **~71 %**.

### Small package (5 modules) — isolated worker import

_No benchmark data available._

<!-- BENCHMARKS:END -->

## CJS Support

The plugin is ESM-first. A separate subpath export provides an async helper that dynamically imports the ESM module:

```js
const { getViteFuse } = require("vite-plugin-fuse/cjs");

const { ViteFuse } = await getViteFuse();
const plugin = new ViteFuse({
  packages: [{ name: "my-lib", subpaths: true }],
}).plugin;
```

`getViteFuse()` returns a cached promise — subsequent calls return the same module.

## Limitations

- **Dynamic imports with non-static specifiers** — `import(variable)` or template-literal specifiers
  that Vite cannot statically analyse at build time bypass the plugin's `resolveId` hook entirely.
  Only statically known `import "pkg"` / `import("pkg")` / `require("pkg")` calls are intercepted.

- **Non-identifier export names are skipped** — ES2022 allows arbitrary string export names
  (e.g. `export { x as "foo-bar" }`). The plugin's generated proxy modules use bare identifiers,
  so exports whose names are not valid ECMAScript `IdentifierName`s are silently omitted from
  the proxy re-exports. In practice no published npm package uses non-identifier export names.

- **CJS edge cases** — CommonJS packages are converted to ESM by Vite's built-in Rollup
  pipeline, which handles the vast majority of packages correctly. Rare edge cases — such as
  runtime `require.resolve()`, conditional `require()` with variable specifiers, or references
  to `__filename` / `__dirname` — may not survive the conversion. Set
  `platform: "node"` in the package config so Node.js built-ins are kept
  external and `__filename`/`__dirname`/`require` are preserved.
  If a CJS package still misbehaves
  after fusing, add it to the package's `external` list so it bypasses bundling.

- **Singleton side-effects** — fusing merges all modules into a single file, so module-level
  side-effects execute in bundle order rather than in the original import-graph order. Packages
  that depend on specific side-effect ordering across subpath entry points may observe different
  behaviour.

- **No lazy code splitting** — dynamic `import()` calls _inside_ the fused package are inlined
  into the bundle (`inlineDynamicImports: true`), not preserved as separate chunks. Packages that rely on lazy loading or
  runtime code splitting will have all their code eagerly loaded in the fused output.

- **Wildcard subpath exports** — `package.json` `exports` patterns containing `*`
  (e.g. `"./*"`, `"./locale/*"`) are resolved by scanning the filesystem. Only
  single-`*` patterns are supported — multi-star patterns are skipped. For bare
  identity patterns (`"./*": "./*"`), only `.js`/`.mjs`/`.cjs` files and
  directories with an `index.js`/`index.mjs` are discovered.

## API Stability

> **Warning:** The API may change between versions without notice. No API compatibility guarantees are provided — it is your responsibility to review the differences between versions when upgrading.

<!-- API:START -->

## API Reference

### `ViteFuseOptions`

````ts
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
}
````

### `FusePackageConfig`

```ts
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
}
```

<!-- API:END -->

## License

MIT — Salvatore Previti

<!-- PACKAGE:END -->

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, building, testing, and project structure.
