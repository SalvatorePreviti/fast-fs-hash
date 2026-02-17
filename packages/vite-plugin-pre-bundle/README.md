# vite-plugin-pre-bundle

A Vite plugin that pre-bundles specified packages into single ESM files using Vite's library mode. Designed to speed up Vitest test runs, benchmarks, and dev-server startup by collapsing heavy dependency trees into a single file per package.

## Why?

Large dependencies like `lodash`, `rxjs`, or internal monorepo packages can consist of hundreds of modules. Every `import` that Vite resolves adds overhead — especially in Vitest where each test file triggers a fresh module graph walk. Pre-bundling collapses an entire package into one `.mjs` file:

- **Faster cold starts** — one file to resolve instead of hundreds.
- **Singleton semantics** — all subpath imports (e.g. `lodash/merge`, `lodash/cloneDeep`) resolve to the same bundle, preserving object identity.
- **Watch mode rebuilds** — packages flagged with `watch: true` trigger incremental Vite rebuilds on source changes.

## Requirements

- **Node.js** ≥ 22.0.0
- **Vite** ≥ 5.0.0 (peer dependency)

## Installation

```bash
npm install -D vite-plugin-pre-bundle
# or
pnpm add -D vite-plugin-pre-bundle
# or
yarn add -D vite-plugin-pre-bundle
```

## Quick Start

```ts
// vitest.config.ts  (or vite.config.ts)
import { defineConfig } from "vitest/config";
import { VitePreBundle } from "vite-plugin-pre-bundle";

export default defineConfig({
  plugins: [
    new VitePreBundle({
      packages: [
        { name: "lodash" },
        {
          name: "my-lib",
          entryPoint: "./packages/my-lib/src/index.ts",
          watch: true,
        },
      ],
    }),
  ],
});
```

Every `import "lodash"` or `import "lodash/merge"` in your project will now resolve to a single pre-built ESM bundle cached in `node_modules/.cache/vite-pre-bundle/`.

## Options

### `VitePreBundleOptions`

| Option            | Type                                                         | Default                               | Description                                                                                                                  |
| ----------------- | ------------------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `packages`        | `PreBundlePackageConfig[]`                                   | _(required)_                          | Packages to pre-bundle.                                                                                                      |
| `disabled`        | `boolean`                                                    | `false`                               | Disable the plugin entirely (pass-through mode).                                                                             |
| `logger`          | `PreBundleLogger \| null`                                    | Vite logger                           | Custom logger. Both `info` and `warn` are optional — omit either to suppress that level. Pass `null` to suppress all output. |
| `viteOptions`     | `InlineConfig`                                               | —                                     | Shared Vite build config applied to every bundle.                                                                            |
| `cacheDir`        | `string`                                                     | `node_modules/.cache/vite-pre-bundle` | Custom directory for storing built bundles.                                                                                  |
| `onBuildStart`    | `(pkg) => void \| Promise<void>`                             | —                                     | Called before a package build starts.                                                                                        |
| `onBuildEnd`      | `(pkg, result) => void \| Promise<void>`                     | —                                     | Called after a successful build. `result` contains `outfile`, `elapsed`, `bundleSize` (bytes), `moduleCount`.                |
| `onBuildError`    | `(pkg, error) => void \| Promise<void>`                      | —                                     | Called when a build fails (error still propagates).                                                                          |
| `transformConfig` | `(config, pkg) => InlineConfig \| undefined \| Promise<...>` | —                                     | Modify the resolved Vite config just before building.                                                                        |

### `PreBundlePackageConfig`

| Option        | Type           | Default      | Description                                                                                          |
| ------------- | -------------- | ------------ | ---------------------------------------------------------------------------------------------------- |
| `name`        | `string`       | _(required)_ | Logical name for the output filename and logging. Also the import specifier unless `aliases` is set. |
| `entryPoint`  | `string`       | —            | Explicit path to the entry point. If omitted, Vite resolves the bare package name.                   |
| `aliases`     | `string[]`     | —            | Additional import specifiers. When provided, **only these** specifiers match (not `name`).           |
| `external`    | `string[]`     | —            | Packages to mark as external in the bundle. Supports globs.                                          |
| `watch`       | `boolean`      | `false`      | Enable watch mode for incremental rebuilds on source changes.                                        |
| `viteOptions` | `InlineConfig` | —            | Per-package Vite config (deep-merged on top of shared `viteOptions`).                                |

## Usage Examples

### Custom Aliases

Route multiple specifiers to one bundle:

```ts
new VitePreBundle({
  packages: [
    {
      name: "lodash",
      aliases: ["lodash", "lodash-es", "lodash/fp"],
    },
  ],
});
```

### Build Hooks

```ts
new VitePreBundle({
  packages: [{ name: "heavy-dep" }],
  onBuildStart: (pkg) => console.log(`Building ${pkg.name}…`),
  onBuildEnd: (pkg, result) =>
    console.log(
      `Built ${pkg.name} in ${result.elapsed.toFixed(0)}ms — ${result.moduleCount} modules, ${result.bundleSize} bytes`,
    ),
  onBuildError: (pkg, err) =>
    console.error(`Build failed for ${pkg.name}:`, err.message),
});
```

### Transform Config

Modify the Vite build config per-package just before building:

```ts
new VitePreBundle({
  packages: [{ name: "my-lib" }],
  transformConfig: (config, pkg) => ({
    ...config,
    build: { ...config.build, minify: true },
  }),
});
```

### Watch Mode

For local packages with mutable source, enable `watch` for incremental rebuilds:

```ts
new VitePreBundle({
  packages: [
    {
      name: "my-components",
      entryPoint: "./packages/components/src/index.ts",
      watch: true,
    },
  ],
});
```

When Vitest/Vite is running in watch mode, file changes trigger an incremental rebuild and invalidate the module graph so affected tests re-run automatically.

## How It Works

1. **`configResolved`** — resolves each package entry point via `require.resolve` and generates an output path in the cache directory.
2. **`resolveId`** — intercepts imports matching a bundled package name (or alias). On first hit, triggers a lazy build.
3. **`vite.build()`** — runs Vite in library mode to produce a single ESM file per package.
4. **Watch mode** — if `watch: true`, the Vite build runs with `build: { watch: {} }`, and file changes are forwarded to Vite's server watcher for module graph invalidation.

## CJS Support

The plugin is ESM-first. A separate subpath export provides an async helper that dynamically imports the ESM module:

```js
const { getPreBundler } = require("vite-plugin-pre-bundle/cjs");

const { VitePreBundle } = await getPreBundler();
const plugin = new VitePreBundle({ packages: [{ name: "lodash" }] });
```

`getPreBundler()` returns a cached promise — subsequent calls return the same module.

## License

MIT — Salvatore Previti
