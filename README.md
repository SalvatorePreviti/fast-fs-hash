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

Assign the `onEvent` callback on the `ViteFuse` instance for fine-grained observability:

```ts
const fuse = new ViteFuse({
  packages: [{ name: "my-lib", subpaths: true }],
});

fuse.onEvent = (event) => {
  console.log(`[${event.key}]`, event.toString());
};
```

Available event keys include `bundle-loaded`, `build-failed`, `cache-cleared`, `conflicting-export`, `watch-rebuild`, and more. See the `eventTypes` export for the full list of event constructors.

Per-package event handlers are also supported via `FusedPackage.onEvent`.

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

## How It Works

1. **`configResolved`** — resolves each package entry point and computes an output path in the cache directory.
2. **`resolveId`** — intercepts bare imports matching a fused package name (or alias). On first hit, triggers a lazy build via `vite.build()` in library mode to produce a single ESM file.
3. **Disk cache** — built bundles are written to `node_modules/.cache/vite-fuse/` (or a custom `cacheDir`). On subsequent runs the cache is reused when the source files and config hash match, skipping the build entirely. The disk cache is **not used** in watch or serve mode — bundles are always rebuilt from scratch.
4. **Subpath proxies** — when `subpaths: true`, virtual proxy modules re-export individual subpath entry points (e.g. `lodash-es/merge`) from the single bundle, preserving singleton semantics and live ESM bindings.

## Benchmarks

Each benchmark imports a package inside an isolated Worker thread (simulating [Vitest](https://vitest.dev/)'s fork/thread pool where every test file starts with a cold module cache).

Results from a MacBook (Node.js, Vitest 4.x):

### Large package (2 000 modules) — 20 isolated test files

| Scenario                | Mean (ms) | Throughput (hz) | Relative         |
| ----------------------- | --------- | --------------- | ---------------- |
| **Fused** (single .mjs) | 1 444     | 0.69            | **3.58× faster** |
| Raw source (multi-file) | 5 165     | 0.19            | baseline         |

The plugin collapses 2 000 source modules into one file, cutting per-file cold-start time by **~72 %**.

### Small package (5 modules) — isolated worker import

| Scenario                | Mean (ms) | Throughput (hz) | Relative |
| ----------------------- | --------- | --------------- | -------- |
| Fused (single file)     | 15.7      | 63.6            | ~1×      |
| Raw source (multi-file) | 15.2      | 65.7            | ~1×      |

For very small packages the overhead is negligible either way — the plugin neither helps nor hurts.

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
  `cjsInterop: true` in the package config to inject `__filename`, `__dirname`, and a working
  `require` function into the fused bundle. If a CJS package still misbehaves
  after fusing, add it to the package's `external` list so it bypasses bundling.

- **Singleton side-effects** — fusing merges all modules into a single file, so module-level
  side-effects execute in bundle order rather than in the original import-graph order. Packages
  that depend on specific side-effect ordering across subpath entry points may observe different
  behaviour.

- **No lazy code splitting** — dynamic `import()` calls _inside_ the fused package are inlined
  into the bundle, not preserved as separate chunks. Packages that rely on lazy loading or
  runtime code splitting will have all their code eagerly loaded in the fused output.

- **Wildcard subpath exports** — `package.json` `exports` patterns containing `*`
  (e.g. `"./locale/*"`) are not resolved. Only explicit subpath keys are supported.

## API Stability

> **Warning:** The API may change between versions without notice. No API compatibility guarantees are provided — it is your responsibility to review the differences between versions when upgrading.

<!-- API:START -->

## API Reference

### `ViteFuseOptions`

```ts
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
   * - `string` — custom directory for storing built bundles.
   * - `true` — enable caching in the default directory
   *   (`node_modules/.cache/vite-fuse` under the project root).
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
   * @example `"my-app-"` → output files like `my-app-lodash-es.mjs`
   */
  cachePrefix?: string | undefined;
}
```

### `FusePackageConfig`

````ts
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
   * Inject CJS compatibility globals into the fused ESM bundle.
   *
   * When `true`, the output bundle includes shims that define
   * `__filename`, `__dirname`, and `require` at the module top level,
   * derived from `import.meta.url`. This lets bundled CJS code that
   * references these globals work correctly in an ESM context.
   *
   * The injected shims are equivalent to:
   * ```js
   * import { fileURLToPath } from "node:url";
   * import { dirname } from "node:path";
   * import { createRequire } from "node:module";
   * const __filename = fileURLToPath(import.meta.url);
   * const __dirname  = dirname(__filename);
   * const require    = createRequire(import.meta.url);
   * ```
   *
   * @default false
   */
  cjsInterop?: boolean | undefined;

  /** Per-package Vite build config (deep-merged on top of shared `viteOptions`). */
  viteOptions?: InlineConfig | undefined;
}
````

<!-- API:END -->

## License

MIT — Salvatore Previti

<!-- PACKAGE:END -->

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, building, testing, and project structure.
