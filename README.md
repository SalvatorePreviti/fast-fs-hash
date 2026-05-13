# vite-plugin-precooked

> Precook heavy npm dependencies into virtual modules so vitest workers
> skip per-file disk reads, parses, and evaluations.

[![npm](https://img.shields.io/npm/v/vite-plugin-precooked.svg)](https://www.npmjs.com/package/vite-plugin-precooked)
[![license](https://img.shields.io/npm/l/vite-plugin-precooked.svg)](LICENSE)
[![node](https://img.shields.io/node/v/vite-plugin-precooked.svg)](package.json)

A [Vitest](https://vitest.dev) / [Vite](https://vite.dev) plugin that
bundles configured npm packages **once** in the vitest parent process
and serves them to every worker as a single file. Workers
import the bundle natively — no per-file disk reads of `node_modules`,
no re-parses, no re-evaluations.

For projects that import large packages (`jsdom`, `ag-grid-community`,
`date-fns`, …) across many isolated test files, this can recover
substantial cold-start time per worker.

---

## Status

Production-ready. Supports:

- **Vite ≥ 5.4.19** — dev server (`vite dev`), library build, SSR build, browser build.
- **Vitest ≥ 2.1.9** — every pool type (`threads`, `forks`, `vmThreads`).
- **Rolldown ≥ 1.0.0** — peer dep.
- **Node ≥ 22**.

Both Vite and Vitest are declared as **optional peer dependencies** — `npm i vite-plugin-precooked` installs nothing for them; bring whichever versions you already use.

What's not in scope: per-source HMR through the merged-module + proxy boundary (the watcher rebuilds the whole bundle on edit and vite's reload pipeline picks up the new artifact as a unit — granular HMR through the proxy is intentionally not implemented).

---

## Why

Per-worker cold-start cost of a big package compounds across an
isolated test suite. Vitest's `isolate: true` mode spawns a fresh
worker per test file; each worker resolves, parses, and evaluates
every dependency from `node_modules` on its own. For a 2 000-module
package across 20 isolated test files that's ~40 000 file operations
the precooked plugin replaces with one bundled `import()` per worker.

The plugin's contract:

- **Build once** in the parent vitest process. The same bundle is
  reused across every worker and every workspace project that
  references the shared handle.
- **Serve as a real `.mjs` on disk** under
  `node_modules/.precooked/`. Vitest externalizes that path so workers
  call Node's native ESM loader — they never re-enter vite's transform
  pipeline.
- **Per-file identity preserved**: each source file inside the bundle
  still sees its original `__dirname`, `__filename`, `import.meta.url`,
  and `require` resolved against its on-disk path. Stack traces remap
  back to source.
- **Content-addressed disk cache**: cold starts skip the rebuild when
  inputs haven't changed.

---

## Install

```bash
npm install --save-dev vite-plugin-precooked rolldown
```

`rolldown` is a peer dependency; install whichever version satisfies
`>=1.0.0`.

---

## Quick start (single project)

```ts
// vitest.config.ts
import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import { precooked } from "vite-plugin-precooked";

const require = createRequire(import.meta.url);

export default defineConfig({
  plugins: [
    precooked({
      bundles: [
        {
          name: "date-fns",
          entries: {
            "date-fns": require.resolve("date-fns"),
          },
        },
      ],
    }),
  ],
});
```

That's the whole integration. Any test file that imports `"date-fns"`
now resolves into the precooked bundle. `require.resolve` finds the
copy your config would otherwise have loaded — including the right
version in a monorepo with nested `node_modules`.

---

## Workspace setup (shared bundles)

When multiple vitest projects in a workspace import the same large
packages, build each bundle once and share it across projects:

```ts
// vitest.workspace.ts
import { createRequire } from "node:module";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";

const require = createRequire(import.meta.url);

// Define once at workspace scope.
const handle = definePrecookedBundles([
  {
    name: "deps",
    entries: {
      jsdom: require.resolve("jsdom"),
      "date-fns": require.resolve("date-fns"),
    },
  },
]);

// Reuse the same handle in every project's plugin config.
export default [
  { plugins: [precooked({ bundles: handle })], test: { name: "unit" } },
  { plugins: [precooked({ bundles: handle })], test: { name: "integration" } },
];
```

`definePrecookedBundles` memoizes per-bundle builds across plugin
instances. Two projects referencing the same handle build each bundle
**at most once total** — they share the in-memory result _and_ the
on-disk cache.

---

## API

### `precooked(options): VitePlugin`

The vite/vitest plugin. Pass either an array of bundle configs
(internally creates a handle) or a handle from
`definePrecookedBundles`.

```ts
interface PrecookedOptions {
  bundles: PrecookedBundlesHandle | readonly PrecookedBundleConfig[];
  sourceMaps?: "none" | "internal" | "all-external" | boolean | undefined;
  prebuild?: boolean; // outermost default — see "Lazy vs prebuild" below
}
```

### `definePrecookedBundles(bundles, options?): PrecookedBundlesHandle`

Workspace-scoped handle factory. Pure synchronous validation —
nothing builds until the first `handle.resolve(name)` (or first
matching `resolveId` from a plugin in lazy mode).

```ts
interface DefinePrecookedBundlesOptions {
  rolldown?: (defaults: RolldownOptions) => RolldownOptions;
  projectRoot?: string;
  cacheDir?: string;
  extraFingerprint?: string | readonly string[];
  extraConfigFiles?: readonly string[] | (() => …);
  transitivePackages?: "bundle" | "external" | (id, importer) => …;
  sourceMaps?: SourceMapsOption;
  prebuild?: boolean;                             // handle-level default
  watchDebounceMs?: number;                       // default 30
  watchLingerMs?: number;                         // default 200
  logger?: PrecookedLogger;
  onBundleBuilt?: (built, ctx) => void;
  onBundleError?: (err, ctx) => void;
}
```

### `PrecookedBundleConfig`

```ts
interface PrecookedBundleConfig {
  name: string;                                   // unique within handle
  entries: Record<string, string>;                // specifier → abs path
  subpaths?: boolean | readonly string[];         // honor exports subpaths
  preservePaths?: boolean;                        // per-file __dirname etc.
  rolldown?: (defaults: RolldownOptions) => RolldownOptions;
  cache?: boolean;                                // disk cache; default true
  cacheFile?: string;                             // fixed cache filename
  extraFingerprint?: string | readonly string[];
  extraInputFiles?: readonly string[] | (() => …);
  transitivePackages?: "bundle" | "external" | (id, importer) => …;
  sourceMaps?: SourceMapsOption;
  watch?: boolean;                                // default: !node_modules
  prebuild?: boolean;                             // per-bundle override
}
```

Full type details: [API docs](https://salvatorepreviti.github.io/vite-plugin-pre-bundle/).

### Lazy vs prebuild

By default, bundles build **lazily** on the first matching import — a
workspace declaring 10 bundles where only 2 get imported saves the
cost of building the other 8. Set `prebuild: true` to build eagerly at
plugin init.

Resolution precedence per bundle:
**per-bundle `prebuild` → handle-level `prebuild` → plugin-level `prebuild` → `false`**.

```ts
// Eager everywhere:
precooked({ bundles: handle, prebuild: true });

// Lazy everywhere except one critical bundle:
definePrecookedBundles([
  { name: "always-used", entries: {...}, prebuild: true },
  { name: "rarely-used", entries: {...} },              // lazy
]);
```

---

## Configuration recipes

### Bundle every subpath of a package

```ts
precooked({
  bundles: [
    {
      name: "date-fns",
      entries: { "date-fns": "./node_modules/date-fns/index.js" },
      subpaths: true,
    },
  ],
});
```

`import { format } from "date-fns/format"` now resolves into the
precooked bundle. **Note**: enabling subpaths on a large package
(e.g. `jsdom`) inflates the merged chunk — every internal subpath gets
pulled in even if no test uses it. Prefer a whitelist:

```ts
subpaths: ["format", "parseISO"],
```

### Keep transitive npm deps external (default — recommended)

```ts
precooked({
  bundles: [
    {
      name: "jsdom",
      entries: { jsdom: "./node_modules/jsdom/lib/api.js" },
      // transitivePackages: "external"  ← default
    },
  ],
});
```

The merged bundle stays small (`~jsdom-only`); transitive packages
like `tough-cookie`, `whatwg-mimetype`, `undici` are emitted as
absolute-path `require()` calls. Smaller bundle, faster per-worker
parse — at the cost of one disk-read per transitive dep on first use.

### Bundle transitives inline for full self-containment

```ts
precooked({
  bundles: [
    {
      name: "jsdom",
      entries: { jsdom: "./node_modules/jsdom/lib/api.js" },
      transitivePackages: "bundle",
    },
  ],
});
```

One self-contained file. Larger (jsdom + transitives ≈ 6 MB) but no
runtime `require()` traversal of `node_modules`.

### Selective: bundle some, externalize others

```ts
transitivePackages: (id) => (id === "tough-cookie" ? "bundle" : undefined),
```

Returning `undefined` falls through to the static fallback
(`"external"` by default).

### Source map handling

```ts
precooked({
  bundles: [...],
  sourceMaps: "internal",      // default — rewrites .precook.mjs frames in error.stack
  // sourceMaps: "all-external",  // also rewrite frames for any externalized file with a Node-known map
  // sourceMaps: "none",          // skip emit + setup file. Smaller bundles, faster boot, raw bundled coords in stacks.
});
```

### Disable the disk cache (per bundle)

```ts
{ name: "foo", entries: { ... }, cache: false }
```

Use during plugin / configurer development; leave on (default) in CI.

### Watch mode

By default, watcher starts only when at least one bundle entry lives
outside `node_modules` (vendor packages don't change mid-session).
Override per bundle:

```ts
{ name: "local-pkg", entries: { ... }, watch: true  /* or false */ }
```

The watcher is owned by the handle, started lazily on first
subscriber, torn down with a small linger after the last unsubscribe.

### `extraInputFiles` / `extraConfigFiles`

Hook arbitrary files into a bundle's fingerprint and watch input set:

```ts
definePrecookedBundles(
  [{ name: "x", entries: { ... }, extraInputFiles: ["./codegen/template.tsx"] }],
  { extraConfigFiles: ["./babel.config.cjs"] }
);
```

Handle-level `extraConfigFiles` hash once per process and are folded
into every bundle's fingerprint — a `.env` edit invalidates every
bundle without N stat calls.

### Monorepos with multiple versions of the same dep

Each project's vite/vitest config calls `precooked()` with `entries`
resolved against that project's own `node_modules` (via
`require.resolve`). The fingerprint includes entry paths, so two
projects with `jsdom@5` vs `jsdom@3` produce distinct bundle artifacts
that coexist in the shared cache directory. At runtime each bundle
emits absolute-path `require()` calls baked at build time, so Node
loads exactly the version the source intended — regardless of where
the `.precook.mjs` artifact happens to live.

Nothing to configure for this — it's the default behavior. The test
suite includes a `monorepo-versions` fixture that exercises this end
to end.

---

## Benchmarks

<!-- BENCHMARKS:START -->

_Run `npm run update-benchmarks` to regenerate this section._

<!-- BENCHMARKS:END -->

---

## How it works

```text
┌─────────────────────────────────────────────────────────────┐
│ Parent vitest process                                       │
│                                                             │
│  precooked()  ──┐                                           │
│                 │     ┌──────────────────────────────────┐  │
│                 ├───▶ │ rolldown bundle (per bundle)     │  │
│                 │     │   merged module + intrinsics     │  │
│                 │     │   externalized transitives       │  │
│                 │     └────────────┬─────────────────────┘  │
│                 │                  │                        │
│                 │                  ▼                        │
│                 │  node_modules/.precooked/                 │
│                 │     <name>.<fp10>.precook.mjs             │
│                 │     <name>.<fp10>.precook.mjs.map         │
│                 │     <name>.<fp10>.fsh    (manifest)       │
│                 │                                           │
│                 │  resolveId(specifier)  ──▶  virtual:precook:<name>:proxy:<specifier>
│                 │  load(virtual id)      ──▶  proxy ESM source │
└─────────────────┼─────────────────────────────────────────┘
                  │
   vitest IPC to ─┴─▶
                       Worker 1, Worker 2, …
                         imports the proxy
                         proxy re-exports from the .precook.mjs
                         which is externalized → Node loads natively
```

Four pieces:

1. **`buildOnce`** — per bundle, one rolldown build producing one merged
   ESM chunk + sibling source map. Hash-keyed disk cache so subsequent
   runs skip the build when inputs haven't changed.
2. **Per-specifier proxies** — `virtual:precook:<bundle>:proxy:<specifier>`
   modules generated on demand. Each restores the original exported
   names from the merged bundle's renamed slots.
3. **Intrinsics rewriter** — every source file in the bundle gets a
   one-line banner that pins `__dirname`/`__filename`/`import.meta.*`
   to its original on-disk location. Bundled code behaves as if it
   were still in its source tree.
4. **Lazy resolution** — by default, bundles build on the first
   matching `resolveId` hit, not at plugin init. The resolveId filter
   pre-computes from declared specifier prefixes so every non-matching
   import skips the JS round-trip in rust. Opt into eager builds with
   `prebuild: true` per-bundle, handle-level, or plugin-level.

---

## Compatibility

| Tool     | Range            | Notes                                                              |
| -------- | ---------------- | ------------------------------------------------------------------ |
| Node     | ≥ 22.0.0         |                                                                    |
| Vite     | ≥ 5.4.19         | Optional peer dependency.                                          |
| Vitest   | ≥ 2.1.9          | Optional peer dependency.                                          |
| Rolldown | ≥ 1.0.0          | Required peer dependency.                                          |

The plugin is verified against the **oldest** declared versions in CI
via a dedicated cross-version probe (`test/vite-plugin-precooked/vite-legacy-compat.test.ts`)
that installs `vite@5.4.19 + vitest@2.1.9` in a side directory and runs
the plugin end-to-end. Anything in-range works.

Two implementation details that exist specifically to support the
older floor:

1. Proxy modules emit `file://` URLs (not bare absolute paths) so
   they're externalized by Node's native ESM loader uniformly across
   every supported vite/vitest version.
2. The cache directory is `node_modules/.precooked/`, not under
   `node_modules/.vite/` — this sidesteps vitest 2.x's hardcoded path
   rewriting for vite's deps cache.

---

## FAQ

**Why "precooked"?**
The package is bundled (cooked) before workers ever look at it.

**Does this work with `vite dev` / `vite build` for the browser?**
Yes. The plugin's resolveId/load hooks route bare specifiers through
the precooked bundle in `vite dev`, `vite build` (lib + ssr + browser),
and vitest workers. Per-file HMR for sources _inside_ a precooked
bundle is not implemented — edits trigger a full bundle rebuild and
vite reloads the bundle artifact as a unit.

**Does it work with `vmThreads` / `forks` / `threads` pools?**
Yes — empirically verified that vitest plugins only run in the parent
process across all three pool types. Workers fetch the bundle through
vitest's transform pipeline (which RPCs to the parent) and then
native-import the externalized `.precook.mjs`.

**What happens if I edit a precooked package's source mid-watch?**
The bundle rebuilds via `@parcel/watcher`, and vitest's reload pipeline
notifies workers. The new bundle file gets a fresh fingerprint suffix
so Node's module cache picks up the change.

**Does it bundle CJS packages?**
Yes. Rolldown's CJS-to-ESM converter handles bundled
`require("./literal")` calls. Dynamic `require()` and `require.resolve`
are anchored to each source file's original path through the intrinsics
rewriter.

**What if a bundled package uses `import.meta.glob`?**
It's forwarded via the prototype chain to the host's `import.meta`,
which is the least-bad option but not correct (vite glob is a
compile-time macro that would need rewriting at the caller's site).
Precooked packages should not use `import.meta.glob`.

**How do I clear the cache?**
`rm -rf node_modules/.precooked`. Or use `handle.invalidate(name?)` to
drop in-memory state only (keeps the on-disk fingerprint files so the
next run is still a fast cache hit).

---

## Development

```bash
npm install
npm run build       # bundle the package
npm test            # vitest run
npm run typecheck   # tsc --noEmit on src + test
npm run lint        # biome check
npm run bench       # vitest bench
npm run smoke-test  # pack + install + import the dist
```

CI runs every step on every PR.

---

## License

[MIT](LICENSE) © Salvatore Previti
