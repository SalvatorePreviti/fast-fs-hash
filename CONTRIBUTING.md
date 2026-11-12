# Contributing

An npm-workspaces monorepo with two published packages, each on its own version counter:

- `packages/fast-fs-hash` — the hashing library (C++ N-API addon + TypeScript)
- `packages/vite-plugin-precooked` — the Vite/Vitest plugin, which depends on it

## Requirements

- Node.js ≥ 22.0.0
- A C++ toolchain and CMake, for the native addon

## Setup

```bash
npm install
npm run build:native   # required at least once — see below
```

Both test suites resolve `fast-fs-hash` to source, and that source loads the native addon, so the
addon must be built before `npm test`. If it isn't, the run fails with an explicit message rather
than a load error. `FAST_FS_HASH_NO_NATIVE=1` skips the native paths.

## Build

```bash
npm run build              # native addon + both packages + generated files
npm run build:native       # C++ addon only
npm run build:ts           # both packages' JS/TS
npm run build:ts fast-fs-hash        # one package
npm run build:precooked    # the plugin only
```

## Test

```bash
npm test                   # both suites
npm run test:ffh           # fast-fs-hash only
npm run test:precooked     # the plugin only
npm run test:watch

npm run bench:ffh          # fast-fs-hash benchmarks
npm run bench:precooked    # the plugin's benchmarks
```

Benchmarks are always scoped to one package — they take minutes, the two sets are unrelated, and
each writes its own `test/tmp/bench-<package>.json` that its README generator reads back.

The plugin's browser, integration and benchmark suites have their own standalone configs under
`test/vite-plugin-precooked/` and are invoked directly — see `npm run test:precooked:browser`.

## Lint, format and types

```bash
npm run lint       # vp check (format, lint, types) + clang-format over the C++
npm run lint:fix
npm run typecheck  # all four tsconfig projects, in parallel
```

## Generated files

Several files are generated and checked in; `npm run build` regenerates them and CI fails if they
are out of date.

- Each package's `README.md` is the authored source. The repo root `README.md` is a landing page
  and is copied nowhere.
- `build-readme.js` copies `packages/fast-fs-hash/README.md` into the 10 `npm/<platform>` packages,
  and `LICENSE`/`NOTICES.md` into every publishable directory.
- `update-benchmarks.js` writes the benchmark tables into each package's README.
- `update-readme-types.js` writes the plugin's type reference into its README.
- `update-versions.js` syncs `packages/fast-fs-hash/package.json`'s version and metadata out to the
  platform packages.

## Releasing

Each package versions and publishes independently; bump the version in that package's own
`package.json`. The root `package.json` deliberately has no version.

Because npm symlinks the local `fast-fs-hash` into the plugin, no test ever exercises the
dependency range the plugin declares. `npm run check-cross-deps` is the guard for that — it runs at
publish time and verifies the declared range resolves against the registry.

When publishing both, `fast-fs-hash` goes first.

## Project structure

```text
packages/fast-fs-hash/           library source, C++ under src/native/
packages/vite-plugin-precooked/  plugin source
npm/                             10 platform-specific binary packages
test/fast-fs-hash/               library tests, benchmarks and npm smoke test
test/vite-plugin-precooked/      plugin tests, browser/integration/benchmark suites
scripts/                         build, release and maintenance tooling
tsconfig.base.json               settings both packages agree on
```
