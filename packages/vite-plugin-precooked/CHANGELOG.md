# Changelog

All notable changes to `vite-plugin-precooked` are documented here.

This project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The **public API** subject to semver is the runtime exports + types of
[`vite-plugin-precooked`](packages/vite-plugin-precooked/src/index.ts) —
specifically `precooked()`, `definePrecookedBundles()`, and the types
exported alongside them. Internals (anything in `src/` not exported
from `index.ts`, anything marked `@internal`, the on-disk cache file
format, the merged bundle filename shape) are **not** part of the
public API and may change between any two versions.

## [1.0.0-rc.1] — Unreleased

First release candidate. Production-ready for `npm install` with the
caveat that the API may receive minor adjustments before 1.0.0 stable
based on rc.1 feedback.

### Highlights

- **Cross-version support**: Vite ≥ 5.4.19, Vitest ≥ 2.1.9 (both as
  optional peer dependencies — `npm i` installs neither), Rolldown
  ≥ 1.0.0 (required peer), Node ≥ 22.
- **Vite dev-server + vite build support**: bare specifiers resolve
  through the precooked bundle in `vite dev`, `vite build` (lib +
  ssr + browser) and vitest workers. Granular HMR for individual
  source files inside a precooked bundle is not implemented; bundle-
  level reload via the existing watcher is.

### Implementation changes (vs. pre-rc development)

- **Proxy modules now emit `file://` URLs** for the bundle artifact's
  `from` target, not bare absolute paths. Vitest 2.x's `ViteNodeServer`
  would otherwise run absolute paths through `toFilePath(id, root)`
  and mangle the location; `file://` URLs bypass that path and are
  externalized by Node's native ESM loader uniformly across every
  supported vite/vitest version. The `server.deps.external` regex
  the plugin used to emit is no longer required and has been removed.
- **Cache directory moved from `node_modules/.vite/precooked/` to
  `node_modules/.precooked/`**. Sidesteps vitest 2.x's hardcoded
  `id.includes(deps.cacheDir)` path rewriter in `vite-node`. Users
  who pinned the old location can override via
  `definePrecookedBundles({ cacheDir })`.
- **Subpath resolver now honors `exports` conditions**. The earlier
  `createRequire().resolve()` path was CJS-default and silently picked
  the `require` condition for dual-exports packages. Routes through
  rolldown's experimental `ResolverFactory` with
  `conditionNames: ["import", "node", "default"]` matching Node's
  ESM-loader defaults.
- **Watcher reads latest `inputFiles` per event**, not the set
  captured at first subscribe. Fixes silent missed-rebuild when a
  later build added a new file to the dep graph.
- **Per-file intrinsics runtime: ~14% smaller raw bytes / ~7% gzip**.
  Inlined the `getBuiltinModule` intermediate locals into the slots
  that use them, consolidated to one module-scope `var` declaration,
  hoisted duplicate "browser-unavailable" error string into a shared
  constant.

### Tooling

- **Cross-platform smoke-test workflow** (Windows + macOS + Linux)
  installs the published version from npm and runs an end-to-end
  build + intrinsics + cache check.
- **Unified CI workflow** replaces the separate `ci.yml` / `docs.yml`
  / `publish.yml` files. Manual `workflow_dispatch` with admin-only
  npm publish + always-dry-run-first.
- **Coverage thresholds** enforced in CI (lines ≥ 85, functions ≥ 84,
  branches ≥ 72, statements ≥ 86).
- **Legacy compat probe** (`VITE_LEGACY_PROBE=1`) installs vite@5.4.19
  + vitest@2.1.9 in a side directory and runs the plugin end-to-end
  to verify the supported-version floor.
