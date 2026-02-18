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
│           ├── index.ts                  # Public API barrel
│           ├── cjs.cts                   # CJS entry shim
│           ├── types.ts                  # Public & internal type definitions
│           ├── events.ts                 # Structured event types & constructors
│           ├── core/
│           │   ├── vite-fuse.ts          # Main ViteFuse class (Vite plugin)
│           │   ├── fused-package.ts      # Per-package build state & lifecycle
│           │   ├── fused-package-subpaths.ts # Subpath bundling plugin
│           │   ├── build-config.ts       # Vite build config assembly & output processing
│           │   └── fuse-log-handler.ts  # Log handler with level filtering
│           ├── cache/
│           │   ├── fuse-cache.ts          # Disk cache management
│           │   ├── cache-helpers.ts       # Cache validation & metadata loading
│           │   └── fuse-format.ts        # Binary .fuse file reader/writer
│           ├── resolve/
│           │   ├── package-resolver.ts   # Specifier matching & validation
│           │   ├── subpath-exports.ts    # Subpath export parsing & proxy code
│           │   └── subpath-resolution.ts # Exports field parsing & wildcard resolution
│           └── utils/
│               ├── async-lock.ts         # Process-level keyed async lock
│               ├── env.ts                # Environment detection
│               ├── fs-utils.ts           # Filesystem & path helpers
│               ├── serialize.ts          # Serialisation & config hashing
│               └── utils.ts              # General-purpose helpers & constants
├── test/                                # Vitest tests (unit, integration, benchmarks)
├── scripts/                             # Build & code generation scripts
├── biome.json                           # Biome linting/formatting config
├── vitest.config.ts                     # Test configuration
└── package.json                         # Root workspace with dev dependencies
```
