# vite-plugin-pre-bundle

A Vite plugin that pre-bundles specified packages into single ESM files using Vite's library mode.
Designed to speed up Vitest test runs, benchmarks, and dev-server startup by collapsing heavy dependency trees into a single file per package.

See [`packages/vite-plugin-pre-bundle/README.md`](packages/vite-plugin-pre-bundle/README.md) for full usage documentation, API reference, and examples.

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
│       ├── src/                  # Plugin source (types, plugin, builder, utils)
│       └── package.json
├── test/                         # Vitest tests (unit, integration, jsdom, happy-dom, benchmarks)
├── scripts/                      # Build scripts (esbuild)
├── biome.json                    # Biome linting/formatting config
├── vitest.config.ts              # Test configuration
└── package.json                  # Root workspace with dev dependencies
```

## License

MIT — Salvatore Previti
