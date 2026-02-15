# vite-plugin-pre-bundle

Pre-bundle packages or folders for faster test, benchmarks and serving.

## Development

This is a monorepo project using pnpm workspaces. The distributable package is located in `packages/vite-plugin-pre-bundle`.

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

### Lint and Format

```bash
# Check for issues
pnpm lint

# Fix issues
pnpm lint:fix

# Format code
pnpm format
```

### Project Structure

```
.
├── packages/
│   └── vite-plugin-pre-bundle/  # The distributable package
│       ├── src/                 # Source code
│       ├── dist/                # Built output (generated)
│       └── package.json
├── scripts/                     # Build scripts
├── biome.json                   # Biome configuration (linting/formatting)
├── pnpm-workspace.yaml         # pnpm workspace configuration
└── package.json                # Root package.json with dev dependencies
```

## License

MIT

