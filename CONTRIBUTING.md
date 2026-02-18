# Contributing to vite-plugin-fuse

This is a monorepo using npm workspaces. The distributable package is in `packages/vite-plugin-fuse`.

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
│   └── vite-plugin-fuse/            # Distributable npm package
│       └── src/                          # Plugin source
│           ├── vite-fuse.ts              # Main ViteFuse class
│           ├── fused-package.ts          # Per-package build state & lifecycle
│           ├── fused-package-subpaths.ts # Subpath bundling plugin
│           ├── cache.ts                  # Disk cache management
│           ├── events.ts                 # Structured event types & constructors
│           ├── logger.ts                 # Log handler with level filtering
│           ├── package-resolver.ts       # Specifier matching & validation
│           ├── subpath-exports.ts        # Subpath export parsing & proxy code
│           ├── types.ts                  # Public type definitions
│           ├── utils.ts                  # Shared utilities
│           ├── index.ts                  # Public API barrel
│           └── cjs.cts                   # CJS entry shim
├── test/                                # Vitest tests (unit, integration, benchmarks)
├── scripts/                             # Build & code generation scripts
├── biome.json                           # Biome linting/formatting config
├── vitest.config.ts                     # Test configuration
└── package.json                         # Root workspace with dev dependencies
```
