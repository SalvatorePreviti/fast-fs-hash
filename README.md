# vite-plugin-pre-bundle

A Vite plugin that pre-bundles specified packages into single ESM files using Vite's library mode.
Designed to speed up Vitest test runs, benchmarks, and dev-server startup by collapsing heavy dependency trees into a single file per package.

> **[API Documentation](https://SalvatorePreviti.github.io/vite-plugin-pre-bundle/)** — full TypeDoc reference.

<!-- CONTENT:START -->

## Why?

Large dependencies like `react`, `rxjs`, or internal monorepo packages can consist of hundreds of modules. Every `import` that Vite resolves adds overhead — especially in Vitest where each test file triggers a fresh module graph walk. Pre-bundling collapses an entire package into one `.mjs` file:

- **Faster cold starts** — one file to resolve instead of hundreds.
- **Singleton semantics** — all subpath imports (e.g. `react/jsx-runtime`) resolve to the same bundle, preserving object identity.
- **Watch mode rebuilds** — packages flagged with `watch: true` trigger incremental Vite rebuilds on source changes.
- **Disk caching** — built bundles are cached in `node_modules/.cache/vite-pre-bundle/` and reused across runs when inputs haven't changed. Caching is disabled automatically in CI.

> **[Full API Documentation](https://SalvatorePreviti.github.io/vite-plugin-pre-bundle/)** — TypeDoc reference for all exported classes, interfaces, and options.

## Requirements

- **Node.js** ≥ 22.0.0
- **Vite** ≥ 5.0.0 (peer dependency)

## Installation

```bash
npm install -D vite-plugin-pre-bundle
```

## Quick Start

### Bundling an npm package

```ts
// vitest.config.ts  (or vite.config.ts)
import { defineConfig } from "vitest/config";
import { VitePreBundle } from "vite-plugin-pre-bundle";

export default defineConfig({
  plugins: [
    new VitePreBundle({
      packages: [{ name: "react" }],
    }).plugin,
  ],
});
```

Every `import "react"` or `import "react/jsx-runtime"` in your project now resolves to a single pre-built ESM bundle cached in `node_modules/.cache/vite-pre-bundle/`.

### Bundling a local package by path

You can also bundle local code by pointing `entryPoint` at a relative path and assigning it a virtual name:

```ts
new VitePreBundle({
  packages: [
    {
      name: "my-utils",
      entryPoint: "./packages/shared/src/index.ts",
      watch: true,
    },
  ],
}).plugin;
```

Now `import "my-utils"` resolves to a pre-built bundle of `./packages/shared/src/index.ts`. With `watch: true`, source changes trigger an automatic rebuild.

### Combining npm and local packages

```ts
new VitePreBundle({
  packages: [
    { name: "react" },
    { name: "react-dom", external: ["react"] },
    {
      name: "my-lib",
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
new VitePreBundle({
  packages: [
    {
      name: "my-utils",
      entryPoint: "./packages/utils/src/index.ts",
      aliases: ["my-utils", "@my-org/utils"],
    },
  ],
}).plugin;
```

Both `import "my-utils"` and `import "@my-org/utils"` resolve to the same bundle.

### Build Callbacks

Callbacks are assigned directly on the `VitePreBundle` instance, not in the options:

```ts
const preBundler = new VitePreBundle({
  packages: [{ name: "react" }],
});

preBundler.onBuildStart = (pkg) => {
  console.log(`Building ${pkg.name}…`);
};

preBundler.onBuildEnd = (pkg) => {
  console.log(
    `Built ${pkg.name} in ${pkg.buildTime.toFixed(0)}ms — ${pkg.moduleCount} modules, ${pkg.bundleSize} bytes`,
  );
};

preBundler.onBuildError = (pkg, err) => {
  console.error(`Build failed for ${pkg.name}:`, err.message);
};

// Use preBundler.plugin in your Vite config
```

### Transform Config

Modify the Vite build config per-package just before building:

```ts
const preBundler = new VitePreBundle({
  packages: [{ name: "my-lib", entryPoint: "./src/lib/index.ts" }],
});

preBundler.transformConfig = (config, pkg) => ({
  ...config,
  build: { ...config.build, minify: true },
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
}).plugin;
```

When Vitest/Vite is running in watch mode, file changes trigger an incremental rebuild and invalidate the module graph so affected tests re-run automatically.

### Cache Control

```ts
new VitePreBundle({
  packages: [{ name: "react" }],
  cacheDir: false,        // Disable caching — always rebuild
}).plugin;

new VitePreBundle({
  packages: [{ name: "react" }],
  cacheDir: ".my-cache",  // Custom cache directory
  cachePrefix: "app-",    // Prefix output files: app-react.mjs
}).plugin;
```

The cache can also be cleared at runtime via `--clear-cache` in `process.argv` or the `VITE_PRE_BUNDLE_CLEAR_CACHE` environment variable.

### Standalone (non-Vite) Usage

`VitePreBundle` can be used outside of Vite's plugin system:

```ts
import { VitePreBundle } from "vite-plugin-pre-bundle";

const pb = new VitePreBundle({ packages: [{ name: "lodash" }] });
pb.init("/my/project");

const resolved = await pb.resolveImport("lodash");
if (resolved) {
  const result = await pb.loadBundle(resolved);
  console.log(result?.code);
}

pb.dispose();
```

## Options Reference

### `VitePreBundleOptions`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `packages` | `PreBundlePackageConfig[]` | — | Package configurations to pre-bundle (required). |
| `disabled` | `boolean` | `false` | Disable the plugin entirely (pass-through mode). |
| `viteOptions` | `InlineConfig` | — | Shared Vite build config applied to every bundle. |
| `cacheDir` | `string \| boolean` | auto | Controls disk caching. `true` = default dir, `false` = disabled, `string` = custom dir, `undefined` = auto (enabled locally, disabled in CI). |
| `cachePrefix` | `string` | — | Prefix prepended to cached bundle filenames. |

### `PreBundlePackageConfig`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | — | Logical name for output file and logging (required). |
| `entryPoint` | `string` | — | Explicit entry point path. Omit to use the bare package name. |
| `aliases` | `string[]` | `[name]` | Additional import specifiers that resolve to this bundle. |
| `external` | `string[]` | `[]` | Packages to mark as external in the bundle. |
| `watch` | `boolean` | `false` | Enable watch-mode incremental rebuilds for mutable sources. |
| `viteOptions` | `InlineConfig` | — | Per-package Vite build config (merged on top of shared). |

## How It Works

1. **`configResolved`** — resolves each package entry point and generates an output path in the cache directory.
2. **`resolveId`** — intercepts imports matching a bundled package name (or alias). On first hit, triggers a lazy build.
3. **`vite.build()`** — runs Vite in library mode to produce a single ESM file per package. Tree shaking is disabled by default to preserve all exports.
4. **Caching** — after a successful build, metadata (config hash, input file mtimes) is written alongside the output. Subsequent runs skip the build when inputs haven't changed.
5. **Watch mode** — if `watch: true`, the Vite build runs with `build: { watch: {} }`, and file changes are forwarded to Vite's server watcher for module graph invalidation.

## Subclassing

`VitePreBundle` is designed for extension. All key methods are `protected` and can be overridden:

- `createLogger()` — provide a custom log handler
- `createCache()` — provide a custom cache implementation
- `createBundledPackage()` — customise package creation
- `buildBaseConfig()` — modify the base Vite build config
- `buildInheritedConfig()` — control which host config options are inherited
- `mergeViteConfigs()` — customise config layering
- `stripQueryHash()` — customise how query/hash suffixes are stripped from import specifiers
- `resolvePackages()` — customise package resolution
- `buildManagedSpecifiers()` — control which specifiers are intercepted

## CJS Support

The plugin is ESM-first. A separate subpath export provides an async helper that dynamically imports the ESM module:

```js
const { getPreBundler } = require("vite-plugin-pre-bundle/cjs");

const { VitePreBundle } = await getPreBundler();
const plugin = new VitePreBundle({ packages: [{ name: "react" }] });
```

`getPreBundler()` returns a cached promise — subsequent calls return the same module.

## API Stability

> **Warning:** The API may change between versions without notice. No API compatibility guarantees are provided — it is your responsibility to review the differences between versions when upgrading.

<!-- CONTENT:END -->

## Development

This is a monorepo using npm workspaces. The distributable package is in `packages/vite-plugin-pre-bundle`.

### Requirements

- Node.js ≥ 22.0.0

### Setup

```bash
npm install
```

### Build

```bash
npm run build
```

### Test

```bash
npm test

# Watch mode
npm run test:watch

# Benchmarks
npm run bench
```

### Lint and Format

```bash
# Check and auto-fix
npm run lint:fix

# Check only
npm run lint
```

### Project Structure

```
├── packages/
│   └── vite-plugin-pre-bundle/   # Distributable npm package
│       └── src/                  # Plugin source
│           ├── vite-pre-bundle.ts    # Main VitePreBundle class
│           ├── bundled-package.ts    # Package tracking & build lifecycle
│           ├── cache.ts             # Disk cache management
│           ├── logger.ts            # Log handler with level filtering
│           ├── messages.ts          # Structured log messages
│           ├── types.ts             # Public type definitions
│           ├── utils.ts             # Shared utilities
│           ├── build-files.ts       # File move helpers
│           ├── index.ts             # Public API barrel
│           └── cjs.cts              # CJS entry shim
├── test/                         # Vitest tests (unit, integration, jsdom, happy-dom, benchmarks)
├── smoke-test/                   # Smoke tests
├── scripts/                      # Build scripts (esbuild)
├── biome.json                    # Biome linting/formatting config
├── vitest.config.ts              # Test configuration
└── package.json                  # Root workspace with dev dependencies
```

## License

MIT — Salvatore Previti
