# vite-plugin-precooked

A Vite plugin that prebundles dependencies once in the parent process and serves them to vitest workers as virtual modules — eliminating per-worker disk reads of large packages.

The active package is `packages/vite-plugin-precooked`.

## What the plugin does

When a user runs vitest on a project that imports heavy packages (e.g. `ag-grid-community`, `ag-grid-enterprise`):

1. **Once, in the vitest parent process**, the plugin bundles the configured packages with rolldown.
2. **Workers fetch the bundled output** through vitest's transform pipeline (which RPCs back to the parent). Workers never read `node_modules` for these packages, never re-parse them, never re-evaluate them.
3. **Across runs**, fast-fs-hash content-addresses the bundle output on disk so cold starts skip the rebuild when inputs haven't changed.

The performance claim is "zero disk reads in workers for prebundled packages." First target: a vitest project using ag-grid where ~300s of per-run import time is recoverable.

## Repo layout

This package lives in the fast-fs-hash monorepo alongside `packages/fast-fs-hash`, which it
depends on. The two version and publish independently.

- `packages/vite-plugin-precooked/` — the implementation.
- `test/vite-plugin-precooked/` — this package's tests, plus standalone `benchmark/`,
  `integration/` and `browser/` suites with their own configs.
- `test/tmp/` — gitignored scratch space, shared with the other package.
- `scripts/` — shared tooling; this package's own generators are under `scripts/precooked/`.
- `vitest.config.ts` — root config; one vitest *project* per package, so anything run through it
  needs `--project vite-plugin-precooked`.

## Version matrix

Supports **vite ≥ 5.4.19, vitest ≥ 2.1.9, rolldown ≥ 1.0.0, node ≥ 22.21**.

Two empirical constraints baked into the design that came from the cross-version compatibility work:

- **Proxy code emits `file://` URLs**, not bare absolute paths, for the bundle artifact's `from` target. Vitest 2.x's `ViteNodeServer._fetchModule` runs absolute paths through `toFilePath(id, root)` which prepends the cwd; `file://` URLs bypass that path entirely and Node treats them as externalizable natively. This means no `server.deps.external` regex is required (it used to be).
- **Cache dir is `node_modules/.precooked/`, not `node_modules/.vite/precooked/`**. Vitest 2.x has hardcoded path-rewriting at `vite-node/dist/server.mjs:474-478` that fires when `id.includes(this.options.deps.cacheDir)` matches — and `deps.cacheDir` defaults to `node_modules/.vite`. Keeping our cache outside `.vite/` sidesteps that rewrite. Users can override via `definePrecookedBundles({ cacheDir })`.

Both are verified by `test/vite-plugin-precooked/vite-legacy-compat.test.ts` (gated on `VITE_LEGACY_PROBE=1`, runs in CI).

## Hard requirements

- **Per-file `__dirname` / `__filename` / `import.meta.url` identity**: each source file sees its original on-disk path even after bundling. The existing implementation is non-trivial and works; lift it largely as-is rather than rewrite.
- **Subpath resolution covers all forms**: bare deep path (`pkg/a/b/c`), CJS `require` of same, and relative paths that land inside the package's source tree (`../../packages/pkg/a/b/c`). Symlink-aware via realpath.
- **Multiple entry points with merging**: a package that re-exports another (e.g., `ag-grid-enterprise` re-exporting `ag-grid-community`) must be configurable as one merged bundle that both bare specifiers resolve to.
- **Package aliasing**: multiple package names can point to the same bundle.
- **fast-fs-hash content-addressed disk cache**: parent-side only; cold-start optimization, not a worker synchronization primitive.
- **Vitest watch mode**: invalidation handled in the parent; vitest's existing reload pipeline notifies workers.

## Scope

**In scope** (production-ready, supported):

- **Vitest 2.1.9 → 4.x** workers as the primary use case.
- **Vite 5.4.19 → 8.x** dev server (`vite dev`) and `vite build` for resolve + serve. Bare imports of precooked specifiers resolve through the proxy + bundle in all three pipelines.

**Out of scope:**

- **HMR for individual source files inside a precooked bundle**. Edits to a precooked package's sources trigger a full bundle rebuild via the handle's watcher; vite's HMR pipeline picks up the new bundle file as a unit. Granular per-source HMR through the merged-module + proxy boundary is a non-trivial design that has no real user demand yet.
- **`virtualize` mode as a separate concept from bundling**: deps are precooked into virtual modules; how they got there is an implementation detail.
- **Per-bundle `outDir` configuration**: one cache location chosen by the plugin.
- **`disabled: true` flag**: if you don't want the plugin, don't include it.
- **Custom `onConflictingExport` callbacks**: throw with a useful message instead.

## Black-box testing principle

Tests in this repo prove **observable public behavior only** — never implementation details. No tests should assert on internal class shape, private methods, or specific output paths. If the implementation can be replaced with a different one that produces the same observable behavior, the tests must still pass. This is a hard project convention.

## Empirical findings (don't re-derive)

- **vitest 4 plugins run in the parent process only**, across all pool types (`threads`, `forks`, `vmThreads`). Workers never re-evaluate the vite config nor re-instantiate plugins. Confirmed by `test/tmp/worker-config-probe/`. Design decisions follow from this: bundle ownership is parent-side, in-process dedup via a module-level `Map<configHash, Promise<Bundle>>` is sufficient for workspace projects, no IPC/file-locks needed for cache coordination.
- **vitest 4 deprecated nested `test.poolOptions`**. Pool-specific options like `minWorkers` / `maxWorkers` are top-level under `test`.

## Conventions

- **Package manager**: npm workspaces (`packages/*`).
- **Node**: `>=22.21` — the addon uses N-API 10 external strings.
- **Module type**: ESM throughout (`"type": "module"`).
- **Linter**: biome (`npm run lint`, `npm run lint:fix`). Repo-wide; this package is held to
  cognitive complexity 30 via a biome override, the other to 60.
- **Formatter**: biome (`npm run format`).
- **Type checker**: tsc (`npm run typecheck`) — runs every project.
- **Bundler for the dependencies being precooked**: rolldown.
- **Test runner**: vitest. Scoped commands: `npm run test:precooked`, `npm run bench:precooked`,
  `npm run build:precooked`, `npm run smoke-test:precooked`. Bare `npm test` runs both packages.
- **The native addon must be built once** (`npm run build:native`) before tests: this package
  resolves `fast-fs-hash` to source, which loads it.
