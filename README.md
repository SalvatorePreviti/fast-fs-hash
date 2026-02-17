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
    }),
  ],
});
```

Every `import "react"` or `import "react/jsx-runtime"` in your project will now resolve to a single pre-built ESM bundle cached in `node_modules/.cache/vite-pre-bundle/`.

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
});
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
});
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
});
```

Both `import "my-utils"` and `import "@my-org/utils"` resolve to the same bundle.

### Build Hooks

```ts
new VitePreBundle({
  packages: [{ name: "react" }],
  onBuildStart: (pkg) => console.log(`Building ${pkg.name}…`),
  onBuildEnd: (pkg) =>
    console.log(
      `Built ${pkg.name} in ${pkg.buildTime.toFixed(0)}ms — ${pkg.moduleCount} modules, ${pkg.bundleSize} bytes`,
    ),
  onBuildError: (pkg, err) =>
    console.error(`Build failed for ${pkg.name}:`, err.message),
});
```

### Transform Config

Modify the Vite build config per-package just before building:

```ts
new VitePreBundle({
  packages: [{ name: "my-lib", entryPoint: "./src/lib/index.ts" }],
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

1. **`configResolved`** — resolves each package entry point and generates an output path in the cache directory.
2. **`resolveId`** — intercepts imports matching a bundled package name (or alias). On first hit, triggers a lazy build.
3. **`vite.build()`** — runs Vite in library mode to produce a single ESM file per package.
4. **Watch mode** — if `watch: true`, the Vite build runs with `build: { watch: {} }`, and file changes are forwarded to Vite's server watcher for module graph invalidation.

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
