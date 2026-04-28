# vite-plugin-precooked

A Vite plugin that prebundles dependencies once in the parent process and serves them to vitest workers as virtual modules — eliminating per-worker disk reads of large packages.

This repo is mid-rewrite. The active code is `packages/vite-plugin-fuse` (the old prototype, considered shippable-quality fail and being abandoned). The new package will be `vite-plugin-precooked`, built alongside the old one and replacing it once parity is proven.

## What the plugin does

When a user runs vitest on a project that imports heavy packages (e.g. `ag-grid-community`, `ag-grid-enterprise`):

1. **Once, in the vitest parent process**, the plugin bundles the configured packages with rolldown.
2. **Workers fetch the bundled output** through vitest's transform pipeline (which RPCs back to the parent). Workers never read `node_modules` for these packages, never re-parse them, never re-evaluate them.
3. **Across runs**, fast-fs-hash content-addresses the bundle output on disk so cold starts skip the rebuild when inputs haven't changed.

The performance claim is "zero disk reads in workers for prebundled packages." First target: a vitest project using ag-grid where ~300s of per-run import time is recoverable.

## Starting point

The rewrite begins on branch **`begin`** (committed clean tree). That branch is the baseline — anything before it is abandoned WIP from the old `vite-plugin-fuse` prototype. The new package and tests grow from `begin` forward.

## Repo layout

- `packages/vite-plugin-fuse/` — the old prototype. Being abandoned. Do not refactor; do not extend.
- `packages/vite-plugin-precooked/` — the new implementation (will be created during the rewrite).
- `test/vite-plugin-fuse/` — old test suite. Used as a **behavior oracle** for the rewrite, not as a structural template.
- `test/tmp/` — gitignored scratch space. Currently contains:
  - `test/tmp/worker-config-probe/` — empirical probe that established vitest 4 plugins run in the parent only (across `threads`, `forks`, `vmThreads`).
  - `test/tmp/behavior-spec.md` — extracted behavior spec from the old test suite (115 scenarios, 18 categories) used as the rewrite contract.
- `scripts/` — build, smoke-test, and benchmark scripts.
- `vitest.config.ts` — workspace-level vitest config.

## Version matrix

v1 supports **vite 8 + vitest 4 only**. Older versions are explicitly deferred. The design is allowed to use modern APIs (vitest 4 `virtual:` modules, vite 8 environment API) without compatibility shims.

## Hard requirements (preserved from the prototype)

- **Per-file `__dirname` / `__filename` / `import.meta.url` identity**: each source file sees its original on-disk path even after bundling. The existing implementation is non-trivial and works; lift it largely as-is rather than rewrite.
- **Subpath resolution covers all forms**: bare deep path (`pkg/a/b/c`), CJS `require` of same, and relative paths that land inside the package's source tree (`../../packages/pkg/a/b/c`). Symlink-aware via realpath.
- **Multiple entry points with merging**: a package that re-exports another (e.g., `ag-grid-enterprise` re-exporting `ag-grid-community`) must be configurable as one merged bundle that both bare specifiers resolve to.
- **Package aliasing**: multiple package names can point to the same bundle.
- **fast-fs-hash content-addressed disk cache**: parent-side only; cold-start optimization, not a worker synchronization primitive.
- **Vitest watch mode**: invalidation handled in the parent; vitest's existing reload pipeline notifies workers.

## Explicit non-goals for v1

- **Vite dev server integration**: deferred to a later version. Plugin focus is vitest.
- **`virtualize` mode as a separate concept from bundling**: in the new design, deps are precooked into virtual modules — how they got there is an implementation detail.
- **Per-bundle `outDir` configuration**: one cache location chosen by the plugin.
- **`disabled: true` flag**: if you don't want the plugin, don't include it.
- **Custom `onConflictingExport` callbacks**: throw with a useful message instead.
- **vite 5 / 6 / 7 support**: deferred.

## Black-box testing principle

Tests in this repo prove **observable public behavior only** — never implementation details. No tests should assert on internal class shape, private methods, or specific output paths. If the implementation can be replaced with a different one that produces the same observable behavior, the tests must still pass. This is a hard project convention.

## Empirical findings (don't re-derive)

- **vitest 4 plugins run in the parent process only**, across all pool types (`threads`, `forks`, `vmThreads`). Workers never re-evaluate the vite config nor re-instantiate plugins. Confirmed by `test/tmp/worker-config-probe/`. Design decisions follow from this: bundle ownership is parent-side, in-process dedup via a module-level `Map<configHash, Promise<Bundle>>` is sufficient for workspace projects, no IPC/file-locks needed for cache coordination.
- **vitest 4 deprecated nested `test.poolOptions`**. Pool-specific options like `minWorkers` / `maxWorkers` are top-level under `test`.

## Conventions

- **Package manager**: npm workspaces (`packages/*`).
- **Node**: `>=22`.
- **Module type**: ESM throughout (`"type": "module"`).
- **Linter**: biome (`npm run lint`, `npm run lint:fix`).
- **Formatter**: biome (`npm run format`).
- **Type checker**: tsc (`npm run typecheck`).
- **Bundler for the dependencies being precooked**: rolldown.
- **Test runner**: vitest (`npm test`).
