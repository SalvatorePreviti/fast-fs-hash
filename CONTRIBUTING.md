# Contributing to vite-plugin-precooked

This is a monorepo using npm workspaces. The distributable package is in `packages/vite-plugin-precooked`.

## Requirements

- Node.js ≥ 22.0.0

## Setup

```bash
npm install
```

## Build

```bash
npm run build
```

## Test

```bash
npm test

# Watch mode
npm run test:watch

# Benchmarks
npm run bench
```

## Lint and Format

```bash
# Check and auto-fix
npm run lint:fix

# Check only
npm run lint
```

## Project Structure

```
├── packages/
│   └── vite-plugin-precooked/            # Distributable npm package
│       └── src/                          # Plugin source
├── test/                                 # Vitest tests (unit, integration, benchmarks)
├── scripts/                              # Build scripts
├── biome.json                            # Biome linting/formatting config
├── vitest.config.ts                      # Test configuration
└── package.json                          # Root workspace with dev dependencies
```
