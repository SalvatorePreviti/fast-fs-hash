# vite-plugin-pre-bundle

Pre-bundle packages or folders for faster test, benchmarks and serving.

## Installation

```bash
npm install vite-plugin-pre-bundle
# or
pnpm add vite-plugin-pre-bundle
# or
yarn add vite-plugin-pre-bundle
```

## Usage

```typescript
import { defineConfig } from 'vite'
import preBundlePlugin from 'vite-plugin-pre-bundle'

export default defineConfig({
  plugins: [
    preBundlePlugin({
      include: ['package1', 'package2'],
      exclude: ['package3']
    })
  ]
})
```

## Options

- `include`: Array of packages or folders to pre-bundle
- `exclude`: Array of packages or folders to exclude from pre-bundling

## Development

This package is part of a monorepo using pnpm workspaces.

### Requirements

- Node.js 22 or higher
- pnpm 9 or higher

### Setup

```bash
pnpm install
```

### Build

```bash
pnpm build
```

### Test

```bash
pnpm test
```

### Lint

```bash
pnpm lint
```

## License

MIT
