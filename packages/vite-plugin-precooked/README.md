# vite-plugin-precooked

> Pre-bundle heavy dependencies (or large source trees) once, so
> vitest workers and dev-server cold starts don't pay the per-file
> disk-read + parse + evaluate cost on every run.

[![npm](https://img.shields.io/npm/v/vite-plugin-precooked.svg)](https://www.npmjs.com/package/vite-plugin-precooked)
[![license](https://img.shields.io/npm/l/vite-plugin-precooked.svg)](LICENSE)
[![node](https://img.shields.io/node/v/vite-plugin-precooked.svg)](package.json)

A [Vitest](https://vitest.dev) / [Vite](https://vite.dev) plugin that
bundles configured packages **once** in the vitest parent process
and serves them to every worker as a single file. Workers import that
file natively — no per-file disk reads, no re-parses, no
re-evaluations.

Useful any time a vite/vitest cold start touches hundreds-to-thousands
of files for the same set of imports — heavy npm packages (`jsdom`,
`date-fns`) or large in-repo source trees alike. Across many isolated
vitest workers the savings compound.

---

## Benchmarks

<!-- BENCHMARKS:START -->

Results from Node.js v24.19.0.

### vitest run — date-fns, 20 isolated workers

| Scenario              | Mean (ms) | Throughput (hz) | Relative         |
| --------------------- | --------- | --------------- | ---------------- |
| raw (no plugin)       | 1 618     | 0.62            | baseline         |
| precooked, cold cache | 417       | 2.40            | **3.88× faster** |
| precooked, warm cache | 401       | 2.49            | **4.03× faster** |

### vitest run — date-fns + jsdom, 20 isolated workers

| Scenario                                    | Mean (ms) | Throughput (hz) | Relative         |
| ------------------------------------------- | --------- | --------------- | ---------------- |
| raw (no plugin)                             | 2 367     | 0.42            | baseline         |
| precooked, bundled transitives, cold cache  | 1 110     | 0.90            | **2.13× faster** |
| precooked, bundled transitives, warm cache  | 784       | 1.28            | **3.02× faster** |
| precooked, external transitives, cold cache | 1 157     | 0.86            | **2.05× faster** |

<!-- BENCHMARKS:END -->

---

## Built on

- **[rolldown](https://github.com/rolldown/rolldown)** — the native
  bundler that produces the merged ESM chunk per precooked bundle.
  Required peer dep (`>=1.3.0`).
- **[fast-fs-hash](https://github.com/SalvatorePreviti/fast-fs-hash)** —
  the only runtime dependency, and it carries four jobs here: the
  xxHash3-128 + LZ4 content-addressed cache (`.fsh`) whose fingerprint
  decides whether a cold start can skip the rebuild, its cross-process
  lock, the native file watcher behind watch-mode rebuilds, and the
  native source-map reader the worker setup file uses to remap precooked
  stack frames back to original coordinates. Its project-root walker also
  anchors the `cacheDir` / `projectRoot` defaults.

Nothing else is installed at runtime — `vite` and `vitest` are optional
peers, used only if you already have them.

---

## Install

```bash
npm install --save-dev vite-plugin-precooked rolldown
```

`rolldown` is a required peer dep (`>=1.3.0`). `vite` and `vitest` are
optional peer deps — bring whichever versions you already use.

**Supported:** Vite ≥ 6.4.5 · Vitest ≥ 4.1.12 · Node ≥ 22 · Rolldown ≥ 1.3.0.

### `vite-plugin-precooked/fast-fs-hash`

The plugin's own [fast-fs-hash](https://www.npmjs.com/package/fast-fs-hash) dependency, re-exported
so you can use it without declaring it:

```ts
import { FileHashCache, pruneFiles } from "vite-plugin-precooked/fast-fs-hash";
```

Reaching it any other way means relying on npm hoisting, which pnpm's strict layout and Yarn PnP
deliberately break. This is a pass-through, not a bundled copy, so it is the same instance the
plugin itself uses — which matters because fast-fs-hash is a native addon holding process-global
state, and a second copy would split it silently. Install `fast-fs-hash` directly instead if you
want to pin its version yourself.

---

## Quick start

```ts
// vitest.config.ts
import { createRequire } from "node:module";

import { precooked } from "vite-plugin-precooked";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);

export default defineConfig({
  plugins: [
    precooked({
      id: "app",
      bundles: [
        {
          name: "date-fns",
          entries: { "date-fns": require.resolve("date-fns") },
        },
      ],
    }),
  ],
});
```

Any test that imports `"date-fns"` now resolves into the precooked
bundle. `require.resolve` picks the same copy your config would
otherwise have loaded — including nested versions in a monorepo.

`id` names the folder this handle owns under `cacheDir`. It is required,
because that name is the only thing keeping two configurations that
share a `cacheDir` out of each other's way — see [Naming the cache](#naming-the-cache-id-and-profile).

---

## Multiple projects (shared bundles)

Several vitest projects sharing the same heavy deps? Declare the bundles
once with `definePrecookedBundles` and pass the resulting **handle** to
every plugin instance:

```ts
// vitest.config.ts
import { createRequire } from "node:module";

import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);

const handle = definePrecookedBundles(
  [
    {
      name: "deps",
      entries: {
        jsdom: require.resolve("jsdom"),
        "date-fns": require.resolve("date-fns"),
      },
    },
  ],
  { id: "deps" },
);

export default defineConfig({
  test: {
    projects: [
      { plugins: [precooked({ handle })], test: { name: "unit" } },
      { plugins: [precooked({ handle })], test: { name: "integration" } },
    ],
  },
});
```

Each bundle builds **at most once** across every project sharing the
handle — they share the in-memory result and the on-disk cache.

**Coming from a `vitest.workspace.ts` file:** vitest 4 ignores it in silence
— no error, no warning, exit 0, the suite just runs as one unconfigured
project. Move it to `test.projects` as above.

### Naming the cache: `id` and `profile`

`id` is required and names the directory this handle owns; `profile`
splits it once more and defaults to `process.env.NODE_ENV ?? "default"`
(so `test` under vitest). Everything the handle writes lives under
`<cacheDir>/<id>/<profile>/` and nothing of it lives anywhere else.

```ts
definePrecookedBundles([...], { id: "app" });                 // .precooked/app/test/
definePrecookedBundles([...], { id: "app", profile: "wasm" }); // .precooked/app/wasm/
```

They exist because a `cacheDir` is shared by default — it is derived
from the project root — so two handles declaring a bundle of the same
name would otherwise land on the same files. Anything that differs
between configurations **meant to coexist** belongs in the name;
anything that merely changes over time for one configuration does not,
and is tracked inside `bundle.fsh` instead.

That is the whole rule, and it is why there is no retention policy:
two `id`s are two directories that stay warm side by side, while one
`id` built two ways is one directory whose newer build wins. The
common case — the same suite run in dev and in CI — is handled by the
`profile` default without anyone opting in.

Reach for `profile` when one project builds the same bundles more than
one way (a feature flag, a target matrix); reach for a second `id`
when it is really a different application.

---

### Handle or shorthand, not both

`precooked()` takes **either** a handle **or** the array shorthand with
the same options `definePrecookedBundles` accepts:

```ts
precooked({ handle });                                  // already configured
precooked({ bundles: [...], id: "app", logger });       // built internally
```

The plugin has no configuration of its own, so there is nowhere for a
setting to be silently ignored — passing handle options next to a
`handle` is a type error, not a no-op.

---

## Lazy vs prebuild

By default, bundles build **lazily** on the first matching import. A
workspace with 10 bundles where only 2 get imported saves the cost of
building the other 8. Set `prebuild: true` to build eagerly at plugin
init so no user import ever waits.

Under vitest, each run also checks at start every bundle an earlier run
built, and rebuilds the ones whose sources changed: vitest's module cache
keeps a test file's import of a bundle from one run to the next, so that
import may never ask the plugin again. A bundle that fails this check
fails only the tests importing it.

Precedence per bundle: **per-bundle `prebuild` → handle-level → `false`**.

```ts
// Lazy everywhere except one critical bundle:
definePrecookedBundles(
  [
    { name: "always-used", entries: {...}, prebuild: true },
    { name: "rarely-used", entries: {...} },            // lazy
  ],
  { id: "app" }
);
```

---

## API

The full TypeScript surface auto-generated from source — re-run
`npm run update-readme-types` after editing the public types.

**`projectRoot`** anchors `cacheDir`, the project-markers walk (root
`package.json` + `tsconfig.json`), and relative paths in
`extraInputFiles` / `extraConfigFiles` / `invalidate({ filePath })`.
Defaults to the nearest `.git` ancestor of `process.cwd()`, falling
back to the nearest `package.json` directory, falling back to `cwd`
itself. For monorepos launched from a sub-directory or IDE-launched
runs, pass `projectRoot: import.meta.dirname` explicitly to pin it.

**`cacheDir`** lives under `node_modules/` (not `.cache/` or
`os.tmpdir()`) on purpose:

- Already gitignored — no extra `.gitignore` entry.
- Auto-clears on `rm -rf node_modules && npm i` (dependency reinstall
  invalidates the cache, as it should).
- **Not** under `node_modules/.vite/`, which vite and vitest own for
  their own caches.

Inside it, every path is a function of your `id`, your `profile` and
the bundle name — never of the configuration's hash:

```text
node_modules/.precooked/
  app/                             # the handle's `id`
    test/                          # `profile` — NODE_ENV by default
      vendor/                      # bundle name
        node/                      # target: `node` and `browser` never share
          bundle.precook.mjs       # the artifact workers import()
          bundle.precook.mjs.map
          bundle.fsh               # tracked inputs, their hashes, the fingerprint
          entry.vendor-lib.<h>.mjs # one proxy per exposed specifier
      node-entry.manifest.<pid>.json   # run-scoped, for the worker runtime
      setup-stub.<specifier>.<h>.mjs   # named in vitest's `setupFiles`
```

Nothing here grows. The configuration that produced a bundle is recorded
_inside_ `bundle.fsh`, so changing it makes the entry **stale** and the
bundle rebuilds into the same directory rather than naming a second copy
beside it — which is why there is no retention policy to tune, and why a
dependent can bake a proxy path into its own artifact and never rebuild
for it. Give two configurations meant to coexist two different `id`s (or
`profile`s) and they get two directories; give them the same and the
newer one simply wins.

The only run-scoped file is the worker manifest, named for the pid that
wrote it and collected when that process is gone.

The path is an implementation detail — nothing outside the plugin
should glob it — but `rm -rf node_modules/.precooked` is always safe.

<!-- TYPES:START -->

```ts
/**
 * The plugin carries no configuration of its own: everything is declared on the
 * handle, and the array shorthand is that same option set inline. A handle is
 * already configured, so pairing it with options is a type error rather than the
 * silent no-op it would otherwise be.
 */
export type PrecookedOptions =
  | ({
      /** A handle from `definePrecookedBundles`, shared so each bundle builds at
       *  most once (per target) across every project that uses it. */
      handle: PrecookedBundlesHandle;
      bundles?: never;
      // Spelled out rather than omitted: a union member only needs ONE match for
      // excess-property checking, so leaving these off would let `cacheDir` in
      // silently through the shorthand branch — the very no-op this shape exists
      // to prevent.
    } & { [K in keyof DefinePrecookedBundlesOptions]?: never })
  | ({
      /** Bundle definitions for a single project; a handle is built internally. */
      bundles: readonly PrecookedBundleConfig[];
      handle?: never;
    } & DefinePrecookedBundlesOptions);
```

```ts
/**
 * Structural shape returned by `precooked()`, declared without a `vite`
 * dependency so consumers needn't install vite to import this package. Each
 * member mirrors the vite hook of the same name.
 */
export interface VitePluginPrecooked {
  /** Plugin name, as vite reports it in errors and timings. */
  name: string;
  /** `"pre"`: the precooked specifiers must resolve before vite's own resolver sees them. */
  enforce?: "pre" | "post";
  /** Contributes the worker setup file, the artifact externals list and `optimizeDeps.exclude`. */
  config?: (
    userConfig: VitePluginPrecookedUserConfig,
    env?: { command?: "build" | "serve"; isSsrBuild?: boolean },
  ) => Record<string, unknown>;
  /**
   * Builds the bundles opted into `prebuild` and, under vitest, checks every bundle an earlier run built (rebuilt
   * when its inputs changed); the rest stay lazy. Keeps the resolved config.
   */
  configResolved?: (config?: VitePluginPrecookedResolvedConfig) => void | Promise<void>;
  /**
   * Maps a precooked specifier to its virtual proxy id, or — for a declared entry under
   * `externalizeEntries` — to its on-disk node-entry proxy, marked external so node loads it. A proxy
   * id no build serves any more resolves as its specifier does now (another bundle's proxy, or its
   * source); a proxy id of another handle (another cache directory) is left to the plugin serving it.
   */
  resolveId?: VitePluginPrecookedHook<
    (
      source: string,
      importer?: string,
    ) =>
      | string
      | VitePluginPrecookedResolveResult
      | null
      | undefined
      | Promise<string | VitePluginPrecookedResolveResult | null | undefined>
  >;
  /**
   * Emits the proxy module that re-exports from the on-disk artifact. Async only when it must first
   * build the bundle a proxy id names (an earlier run minted it, or a rebuild is in flight), or ask
   * vite's resolver whether a path's package is routed through the plugin.
   */
  load?: VitePluginPrecookedHook<
    (
      id: string,
    ) =>
      | string
      | VitePluginPrecookedLoadResult
      | null
      | undefined
      | Promise<string | VitePluginPrecookedLoadResult | null | undefined>
  >;
  /** Tells vitest's `fsModuleCache` what the served modules depend on beyond their own source. */
  configureVitest?: (context: VitePluginPrecookedVitestContext) => void;
  /** Subscribes to rebuilds, so a dev server drops the old build and reloads what served it. */
  configureServer?: (server: VitePluginPrecookedServer) => void;
  /** Drops those subscriptions. */
  closeBundle?: () => void;
}
```

````ts
/** One precooked bundle: what goes in it, and how it is built and cached. */
export interface PrecookedBundleConfig {
  /** Identifier used for diagnostics and virtual module ids. Must be unique within a handle. */
  name: string;
  /**
   * Map of bare import specifier -> entry file path.
   * Multiple entries are bundled together; rolldown dedupes shared dependencies.
   * Multiple specifiers can point to the same entry (alias).
   */
  entries: Record<string, string>;
  /**
   * Subpath resolution. See {@link SubpathsOption}. Default `false`.
   */
  subpaths?: SubpathsOption;
  /**
   * See every import this bundle resolves and where it is going; throw to reject one, or return a
   * {@link PrecookedImportOverride} to put it somewhere else. See {@link PrecookedImportHook}.
   *
   * The placement is the useful half. Whether a dependency is copied into this chunk or shared with
   * the bundle that owns it is normally decided for you, correctly and silently — and silence is the
   * problem when the answer changes. Split a bundle to keep something out of it and nothing warns when
   * it creeps back, because importing it *works*: it just lands in the merged chunk, and a merged chunk
   * evaluates whole, so every consumer starts paying for it again with only a timing number to show it.
   *
   * ```ts
   * onImport({ specifier, importer, placement }) {
   *   if (placement !== "sibling" && specifier === "vendor-lib-pro") {
   *     throw new Error(`${importer} pulls vendor-lib-pro into the vendor-lib chunk — every file that
   *       imports the harness would then evaluate it. Import it from the test file instead.`);
   *   }
   * }
   * ```
   *
   * Part of the fingerprint, so tightening the rule rebuilds rather than serving the artifact the old
   * one allowed — a check that a cache hit skips is a check you cannot trust.
   */
  onImport?: PrecookedImportHook;
  /**
   * How `.css` imports inside the bundle are answered. Rolldown has no CSS pipeline, so by default
   * (`undefined`) one is a build error.
   * - `"empty"`: every `.css` collapses to one module exporting `""` — what vite hands a `css: false`
   *   test run, so a package that injects its stylesheet at runtime behaves the same bundled.
   * - `"inline"`: each file's text, as its own default-exported string; a stylesheet is an input like any source,
   *   so editing it rebuilds the bundle (watch, disk cache).
   */
  css?: "empty" | "inline";
  /** Aliases applied inside this bundle. See {@link PrecookedAlias}. Composes after handle-level. */
  aliases?: readonly PrecookedAlias[];
  /** Extra export conditions for this bundle. See {@link ConditionsOption}. Composes after handle-level. */
  conditions?: ConditionsOption;
  /**
   * Resolve bare specifiers with Node's `require` algorithm. A dual package otherwise yields its ESM
   * half, whose default export is often the class itself — which is how a bundled `decimal.js` or `ws`
   * turns `new Decimal()` into "is not a constructor". Only takes effect where the dep is bundled, so
   * pair it with `transitivePackages: "bundle"`.
   *
   * Name the packages that need it rather than passing `true`, unless the graph really is CJS
   * throughout: a bundle mixing an ESM-only package with a dual one has no correct answer under a
   * single flag. See {@link CjsResolutionOption}.
   */
  cjsResolution?: CjsResolutionOption;
  /**
   * Preserve per-file path intrinsics (`__dirname`, `__filename`,
   * `import.meta.*`, bare `require`) so each source file sees its
   * original on-disk path even after bundling. Default `true`.
   */
  preservePaths?: boolean;
  /**
   * Installed code you neither edit nor step into. Lowers two defaults, both still overridable:
   *
   * - `sourceMaps` → `"none"`: no map built, none written, no remap prologue in the artifact.
   * - `watch` → `false`: the `node_modules` heuristic can only read paths, and the entry for a
   *   bundled dependency is routinely a local one-line file that re-exports it.
   *
   * Deliberately does NOT minify harder. The one lever there is mangling function and class names,
   * which is worth ~0.4ms per worker on a 3 MB artifact and rewrites every `Function.prototype.name`
   * in it — a precooked jsdom then reports `el.constructor.name === "d"`, breaking anything that
   * branches on a constructor's name while `instanceof` and `Symbol.toStringTag` keep working.
   *
   * Not inferred from `node_modules` the way bare `watch` is: whether a dependency is worth debugging
   * is a judgement about that dependency. A charting library whose frames land in your assertions
   * wants its map; the DOM emulation underneath it does not.
   */
  vendor?: boolean;
  /** Customize rolldown for this bundle. Composes after handle-level `rolldown`. */
  rolldown?: RolldownConfigure;
  /**
   * Disable disk caching for this bundle. Default `true`. Without the cache there is no record of the sources a
   * build read, so a source edited while the watcher is starting rebuilds only at the next change.
   */
  cache?: boolean;
  /** Extra values mixed into this bundle's fingerprint. */
  extraFingerprint?: ExtraFingerprint;
  /**
   * Extra files (no globs) that invalidate this bundle's cache and
   * trigger watch-mode rebuilds. May be a static array or a sync/async
   * callback — callbacks are invoked once and the result cached.
   * Project-wide config belongs in handle-level `extraConfigFiles`.
   */
  extraInputFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>);
  /** Per-bundle override; composes with handle-level `transitivePackages`. */
  transitivePackages?: TransitivePackagesOption;
  /** Per-bundle override; composes with handle-level `sourceMaps`. */
  sourceMaps?: SourceMapsOption;
  /**
   * Watch the bundle's source files. When omitted, defaults to `true`
   * unless every entry resolves inside `node_modules` (vendor packages
   * don't change mid-session). A rebuild a source change starts waits while git holds the work tree's index lock
   * (a checkout, a rebase): one per git operation. A lock a crashed git left holds them until it is removed.
   * On a file system that sends no change events (a container's bind mount, WSL, a network mount), set
   * `FAST_FS_HASH_WATCH_BACKEND=poll`: vite's `server.watch.usePolling` and `CHOKIDAR_USEPOLLING` reach only vite's own
   * watcher.
   */
  watch?: boolean;
  /**
   * Build this bundle eagerly at plugin `configResolved` time instead of lazily
   * on first import. Overrides the handle-level default; `false` when neither is set.
   */
  prebuild?: boolean;
}
````

```ts
/** Handle-level settings: defaults for every bundle, plus where and how the cache lives. */
export interface DefinePrecookedBundlesOptions {
  /**
   * **Required.** Names this handle's cache: everything it writes lives under
   * `<cacheDir>/<id>/<profile>/` and nothing of it lives anywhere else, so `rm -rf` on that directory
   * is both safe and complete.
   *
   * It is an identity, not a hash — you choose it, so you decide what counts as a separate cache. Two
   * runs that should keep their own warm artifacts (a config that branches on a flag, a CI variant, a
   * second vitest project) get distinct ids; two that should share one build get the same. Sharing an
   * id with a configuration that genuinely differs is not an error — the fingerprint stored inside
   * each cache entry catches it and rebuilds — but the two then take turns rebuilding, which is what
   * distinct ids are for.
   *
   * Mandatory rather than defaulted because the failure it prevents is invisible: a default would be
   * shared by handles that never meant to share, and nothing on disk would say so.
   *
   * `target` (`node` / `browser`) is NOT yours to encode — one handle serves both at once, so it is
   * always a directory further down.
   */
  id: string;
  /**
   * Which build profile this is, defaulting to `process.env.NODE_ENV` (so `test` under vitest, since
   * vitest sets it) and to `"default"` when that is unset.
   *
   * A second identity dimension beside {@link id}, defaulted rather than required because it is the
   * one people forget: a `rolldown` configurer that reads the environment produces different bytes in
   * development and production, and without this they would share one entry and evict each other on
   * every switch. Set it explicitly for anything else the build reads — `profile: process.env.CI ?
   * "ci" : "local"`.
   */
  profile?: string;
  /** Handle-level rolldown configurer; per-bundle composes after. */
  rolldown?: RolldownConfigure;
  /**
   * Project root anchoring `cacheDir`, relative-path resolution, and
   * the project-markers walk. Defaults to the nearest `.git` ancestor
   * (then nearest `package.json`, then `process.cwd()`) found via
   * `fast-fs-hash.findProjectRootSync`. Passing `import.meta.dirname`
   * from your vite config is the typical explicit form.
   */
  projectRoot?: string;
  /**
   * Cache directory. Defaults to `<projectRoot>/node_modules/.precooked`
   * — outside `.vite/`, which vite and vitest own for their own caches.
   */
  cacheDir?: string;
  /** Handle-level fingerprint extras; per-bundle composes after. */
  extraFingerprint?: ExtraFingerprint;
  /**
   * Project-wide config files (no globs) that invalidate every bundle: they are tracked inputs of
   * every cache entry. Root `package.json` + lockfile + nearest/root `tsconfig.json` are tracked
   * automatically.
   */
  extraConfigFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>);
  /** Handle-level default; per-bundle wins. */
  transitivePackages?: TransitivePackagesOption;
  /** Applied to every bundle, before each bundle's own. See {@link PrecookedAlias}. */
  aliases?: readonly PrecookedAlias[];
  /** Applied to every bundle, before each bundle's own. See {@link ConditionsOption}. */
  conditions?: ConditionsOption;
  /** Handle-level default; per-bundle wins. */
  sourceMaps?: SourceMapsOption;
  /**
   * Serve artifact source text from one process-wide buffer via `module.registerHooks`, instead of
   * every worker reading and holding its own copy. Measured at 5.76 MB of isolate heap per worker for
   * a 2.9 MB artifact, against 0.02 MB — so it is worth roughly a worker's whole heap budget at
   * fourteen of them, and nothing at one.
   *
   * Default `true`. The sharing is worth nothing in a single-process `vite dev`, but it costs nothing
   * there either — that process has already opened the addon for its own cache — and the resolution
   * fix below is worth having wherever node resolves a precooked specifier.
   *
   * Reaches workers two ways, and wants both. The plugin adds an `--import` preload to `test.execArgv`,
   * which is the only seam ahead of vitest's own boot — measured there, the runtime otherwise arrives at
   * module load 110 of 113, after 22.3ms of resolution and 5.2ms of reads it can no longer affect.
   * {@link precookedSetup}'s stub installs it too, for a project that reaches an artifact without going
   * through the plugin's config. Both are idempotent; whichever runs first wins.
   *
   * Also points node's OWN resolution of a precooked specifier at that bundle's artifact, so a
   * `require` from a module vite externalised gets the instance vite serves everything else rather
   * than its own copy — one instance, guaranteed by node's module cache instead of by matching two
   * resolvers. Only specifiers this handle declares are affected, unlike a project-wide
   * `resolve.mainFields`, which also moves packages nothing here touches.
   *
   * A specifier is redirectable once its bundle has been built, since the manifest names an entry only
   * when the file exists. The residual case — something outside vite's graph requiring a package before
   * its first build finishes — falls through to a `PrecookedTwoInstances` warning naming the specifier
   * and the importer; `prebuild` closes it. Nothing else reports that split, because both copies work
   * and only their module-level state diverges.
   */
  registerHooks?: boolean;
  /**
   * Serve every worker's `node_modules` text from the same process-wide buffer the artifacts already
   * come from, instead of each one reading and holding its own copy. Default `true`.
   *
   * A `threads` worker natively loads ~70 files and 1 MB of `node_modules` before it runs a line of
   * test — vitest's own chunks, chai, the expect/runner packages — and under isolation it does that once
   * per TEST FILE. Measured at ~1 ms and ~1.3 MB of isolate heap each time, against ~0.05 ms and nothing
   * through the shared buffer.
   *
   * An array adds paths OUTSIDE `node_modules` — a directory or a file, absolute or relative to
   * `projectRoot`. Worth it for a linked package a monorepo externalizes, whose realpath is not under a
   * `node_modules` at all. `false` turns everything but the artifacts off.
   *
   * Only files node loads itself are affected, which is the whole set this can reach: anything vite
   * transforms is fetched over vitest's own RPC and never meets a loader hook. Files below 4 KB are left
   * alone (V8 copies a string that short rather than sharing it) as are ones written in the last couple
   * of seconds, `.node` addons, and anything whose format node has not already decided.
   *
   * Needs {@link registerHooks}, which installs the hook, and a pool that shares one process — `threads`,
   * not `forks`.
   */
  shareSourceText?: boolean | readonly string[];
  /**
   * Memoize node's own module resolutions process-wide, so a worker skips the `node_modules` walk every
   * other worker already did. Default `true`.
   *
   * Node resolves a bare specifier by walking upwards, reading a `package.json` at each level and
   * matching `exports`, and caches that per ISOLATE — so a run that starts a worker per test file pays
   * the whole thing again in each. Measured at 56µs per bare specifier, 8.7ms in a vitest worker before
   * it runs a line of test, for an answer identical in every one of them.
   *
   * Bare specifiers only: a relative one is cheap, and it is the kind that moves when you edit a file.
   * Every hit is checked with a `stat` first, so a dependency that was deleted or moved is never handed
   * back.
   *
   * The one thing that check cannot see is a package appearing NEARER on the walk than the one cached,
   * which takes an `npm install` while the process is running — the same contract vite's own resolver
   * cache has, and the reason it asks you to restart the server after installing. Set `false` if that
   * matters more than the time.
   *
   * Needs {@link registerHooks}, and a pool that shares one process — `threads`, not `forks`.
   */
  shareResolutions?: boolean;
  /**
   * Resolve a declared specifier to its on-disk node-entry proxy and mark it EXTERNAL, instead of
   * serving a virtual proxy inside vite's graph. Default `true`.
   *
   * A virtual proxy costs a fetch round-trip to the config thread and an `AsyncFunction` compile in
   * every isolate, neither of which node's bytecode cache can see — measured at ~2ms per test file,
   * and 25 fewer modules across 11. It also removes a way for the artifact to be reached under a
   * second URL: a `require` from an externalized package already took the node-entry, so this makes
   * both callers agree.
   *
   * Node targets only, and never while watching: an external module is out of vite's graph, so vite
   * stops invalidating its importers when the artifact rebuilds. Cherry-picked subpaths keep the
   * virtual proxy either way — only declared entries have a node-entry written for them.
   */
  externalizeEntries?: boolean;
  /** Handle-level default for {@link PrecookedBundleConfig.prebuild}; per-bundle wins. Default `false` (lazy). */
  prebuild?: boolean;
  /** Watch-mode debounce window (ms). Default `30`. */
  watchDebounceMs?: number;
  /**
   * Linger time (ms) before tearing down an idle watcher when its
   * last subscriber leaves. Default `200`; `0` closes immediately.
   */
  watchLingerMs?: number;
  /**
   * Structured logger for diagnostic events. When unset and
   * `PRECOOKED_DEBUG=1`, a console.error-based default is installed.
   */
  logger?: PrecookedLogger;
  /**
   * Called after every successful build (cold or cache-hit). Throws
   * are swallowed (forwarded to {@link logger}) so they never break
   * the build pipeline.
   */
  onBundleBuilt?: (bundle: BuiltBundle, context: PrecookedBuildContext) => void;
  /**
   * Called when a build fails. Side-effect channel; the error is also
   * propagated to whoever awaited the failing `resolve()`. Throws are
   * swallowed (forwarded to {@link logger}).
   */
  onBundleError?: (error: unknown, context: PrecookedErrorContext) => void;
}
```

```ts
/** Result of building one precooked bundle. */
export interface BuiltBundle {
  /** The bundle's declared name. */
  name: string;
  /** Absolute path to the merged bundle file on disk. */
  file: string;
  /**
   * Absolute path to the emitted `.map`, or `undefined` when there is none. Not implied by the
   * `sourceMaps` setting: a chunk with no mapped content — an entry that only re-exports externals —
   * produces no map however it is configured.
   */
  sourceMapFile: string | undefined;
  /**
   * Per-specifier export info keyed by bare specifier as declared
   * (`@scope/pkg`, `@scope/pkg/sub`).
   */
  subpaths: SubpathMap;
  /**
   * Export info for every reachable module the bundle exposes, keyed by the
   * module's absolute realpath in fast-fs-hash's `toComparablePath` form (on Windows
   * `/` separators and an upper-case drive). Populated only under `subpaths` (the build's
   * graph walk); lets a deep import resolve through the shared chunk. Empty otherwise.
   */
  moduleSubpaths: SubpathMap;
  /**
   * Every source file rolldown consumed, plus any handle-folded project markers /
   * `extraInputFiles`. Used by the watch hook; materialized on first read.
   */
  inputFiles: ReadonlySet<string>;
  /** `true` for a cache-hit reconstruction; `false` for a fresh rolldown build. */
  fromCache: boolean;
}
```

```ts
/**
 * A specifier/module → export-shape lookup. Deliberately narrower than `ReadonlyMap`: a cache-hit
 * map decodes an entry on `get`, so iterating the VALUES would decode every module in the bundle —
 * the exact cost the packed form exists to avoid. Membership and keys stay free. A plain `Map`
 * satisfies it, which is what a fresh build hands back.
 */
export interface SubpathMap {
  /** How many specifiers (or modules) the bundle exposes. */
  readonly size: number;
  /** Is `key` served by this bundle? Never decodes. */
  has(key: string): boolean;
  /** The export shape of `key`, decoding it on first ask. */
  get(key: string): SubpathInfo | undefined;
  /** Every key, in the order the build produced them. Never decodes. */
  keys(): IterableIterator<string>;
}
```

```ts
/** The export shape of one specifier, as the proxy generator needs to re-export it. */
export interface SubpathInfo {
  /** Named exports, excluding `default` and `*`. */
  exports: readonly SubpathExport[];
  /** Index in the bundle's `uniqueEntryPaths` order. */
  entryIndex: number;
  /** Whether the entry exports a `default` (source-declared, or CJS/JSON interop). */
  hasDefault: boolean;
  /** True if the entry contains `export *` declarations. */
  wildcards: boolean;
  /**
   * Expose the entry's default as the chunk's NATIVE `default` (not a
   * `__precooked_D<i>` slot). Only for a bundle's single declared wildcard
   * entry — `export *` skips `default`, so the proxy's wildcard no longer
   * re-grabs the slot into `import * as ns`. See generateProxyCode.
   */
  nativeDefault: boolean;
}
```

```ts
/** One export of one entry, and the identifier-safe name it takes on the merged surface. */
export interface SubpathExport {
  /** The export's user-facing name. */
  name: string;
  /** Identifier-safe slot name on the merged module's surface. */
  slot: string;
  /** `name` for identifiers, `JSON.stringify(name)` otherwise. */
  emitName: string;
}
```

```ts
/**
 * Returned by `definePrecookedBundles`. Owns the build lifecycle: each
 * bundle builds lazily and at most once even when the handle is shared
 * across multiple vite plugin instances (e.g. the projects of a vitest `test.projects`).
 */
export interface PrecookedBundlesHandle {
  /** Resolved {@link DefinePrecookedBundlesOptions.id} — the name of this handle's cache folder. */
  readonly id: string;
  /**
   * Per-INSTANCE identity, for the per-directory maps the plugin and the node-entry writer key on.
   * Distinct from {@link id}, which two handles may deliberately share: they then write into one
   * folder, and each still has to be able to withdraw only its own contributions when disposed.
   */
  readonly token: symbol;
  /** Bundle definitions in declaration order. */
  readonly bundles: readonly PrecookedBundleConfig[];

  /** Resolved project root — see {@link DefinePrecookedBundlesOptions.projectRoot}. */
  readonly projectRoot: string;
  /**
   * Resolved cache directory. Defaults to
   * `<projectRoot>/node_modules/.precooked` and can be overridden via
   * {@link DefinePrecookedBundlesOptions.cacheDir}.
   */
  readonly cacheDir: string;
  /** Resolved {@link DefinePrecookedBundlesOptions.registerHooks}; read by `precookedSetup`. */
  readonly registerHooks: boolean;
  /**
   * Resolved {@link DefinePrecookedBundlesOptions.shareSourceText}: whether `node_modules` is shared,
   * and the extra paths, absolute. Published to the workers in the manifest.
   */
  readonly shareSourceText: { readonly nodeModules: boolean; readonly paths: readonly string[] };
  /** Resolved {@link DefinePrecookedBundlesOptions.shareResolutions}. Published in the manifest. */
  readonly shareResolutions: boolean;
  /** Resolved {@link DefinePrecookedBundlesOptions.externalizeEntries}. */
  readonly externalizeEntries: boolean;

  /**
   * Drop in-memory bundle state. `invalidate()` drops everything;
   * `invalidate(name)` drops one bundle (throws on unknown name);
   * `invalidate({ filePath })` drops every bundle whose `inputFiles`
   * contains `filePath`. None of these forms touch the disk cache —
   * use {@link invalidateDisk} for that. While a dev server uses the handle, a dropped bundle is built again at once,
   * as after a watch rebuild, and the pages of a plain `vite` dev server that loaded it reload; otherwise it builds at
   * its next import.
   */
  invalidate(target?: string | InvalidateByFile): void;
  /**
   * Delete the on-disk generations of `name` (or of every bundle when called without args) and drop
   * in-memory state for the same. Returns the count of generations removed, each a directory holding
   * that configuration's artifact, source map, input record and proxies. While a dev server uses the handle, a dropped
   * bundle is built again once they are removed, as {@link invalidate} does.
   */
  invalidateDisk(name?: string): Promise<number>;
  /** Eagerly build every declared bundle in parallel. */
  warmup(): Promise<readonly BuiltBundle[]>;

  /** Tear down watchers and clear cached state. Synchronous and idempotent. */
  dispose(): void;

  /** Disposable protocol — delegates to {@link dispose}. */
  [Symbol.dispose](): void;

  /** Async-disposable protocol, for `await using` — delegates to {@link dispose}. */
  [Symbol.asyncDispose](): Promise<void>;

  /**
   * Get or build the bundle named `name` for {@link PrecookedTarget} `target`
   * (default `"node"`). Each (name, target) memoizes to a distinct artifact.
   * Returns the same Promise across calls until {@link invalidate} or a watch
   * rebuild replaces it.
   */
  readonly resolve: (name: string, target?: PrecookedTarget) => Promise<BuiltBundle>;
  /**
   * Setup stubs registered by `precookedSetup`, absolute path -> contents. The plugin writes them;
   * the registry lives here because `cacheDir` does. Not for user code, but deliberately not tagged
   * internal: `stripInternal` would drop it from the built `.d.ts` while the public `StubHost` still
   * names it, and `precookedSetup(handle, …)` would stop compiling for every consumer.
   */
  readonly _setupStubs: Map<string, string>;
}
```

```ts
/**
 * Runtime a bundle is built for. Targets resolve different export conditions, so
 * the module set itself differs — each gets its own artifact and its own state,
 * and one handle can serve a browser project and a node project at once.
 */
export type PrecookedTarget = "node" | "browser";
```

```ts
/**
 * One alias applied *inside* the bundle, in vite's `resolve.alias` shape and with the same matching
 * rule — a string matches exactly or as a `find/` prefix, a RegExp by test-and-replace.
 *
 * An alias that rewrites a module inside a precooked package has to be mirrored here or the artifact
 * is built from source the project would never run: vite's alias plugin resolves the consumer's graph,
 * but the bundle is built by rolldown, which never sees it. Silently, with no error.
 */
export interface PrecookedAlias {
  /** Matched against the specifier as written by the importer. */
  find: string | RegExp;
  /** What it becomes — handed back to the resolver, so a path fragment still gets `exports` handling. */
  replacement: string;
}
```

```ts
/**
 * What stack-trace remap covers and what's emitted to disk.
 *
 * **String / boolean shorthand** — controls remap behavior only;
 * disk-emission options use their defaults:
 * - `false` / `"none"`: nothing emitted; raw bundled stacks.
 * - `true` / `"internal"` (default): emit `.map` files, remap frames
 *   inside `.precook.mjs` artifacts back to original coordinates.
 * - `"all-external"`: also remap externalized files with Node-known
 *   source maps (slight per-error overhead): files Node loaded itself, never
 *   code the test runner evaluated, whose frames the runner remaps.
 *
 * **Object form** — set disk-emission knobs explicitly:
 * - `mode`: one of `"none" | "internal" | "all-external"`. Default `"internal"`.
 * - `includeSourceMappingURL`: emit the `//# sourceMappingURL=` comment in
 *   the `.precook.mjs`. Default `false` — vite's loader otherwise reads the
 *   sibling `.map` on every load and emits "points to a source file outside
 *   its package" warnings for every original source path. Enable when you
 *   want browser devtools / Sentry / other external consumers to discover
 *   the map automatically.
 * - `includeSourcesContent`: embed the original source text inside the
 *   `.map`. Default `false` — saves ~70% of map file size; our worker-side
 *   stack-trace remap only needs file/line/column/name. Enable when you
 *   want error overlays or external tools to show source snippets.
 */
export type SourceMapsOption = boolean | "none" | "internal" | "all-external" | SourceMapsObject;
```

```ts
/** The object form of {@link SourceMapsOption}, for setting the disk knobs explicitly. */
export interface SourceMapsObject {
  /** What the stack-trace remap covers. Default `"internal"`. */
  mode?: "none" | "internal" | "all-external";
  /** Emit the `//# sourceMappingURL=` comment in the artifact. Default `false`. */
  includeSourceMappingURL?: boolean;
  /** Embed the original source text in the `.map`. Default `false`. */
  includeSourcesContent?: boolean;
}
```

```ts
/**
 * Export conditions added *in front of* the ones the call site would use anyway — rolldown's
 * `["import", "node", "default"]` and friends, picked per platform and per import kind. Additive, so
 * a `require()` inside the bundle keeps resolving as a `require()`. (`rolldown.resolve.conditionNames`
 * is the escape hatch that replaces them instead, at the cost of that kind-awareness.)
 *
 * Default `["source"]`: a linked package built from the same repo is bundled from its own sources
 * rather than from a `dist` that may not have been rebuilt. Only packages declaring the condition are
 * affected at all.
 *
 * The array shorthand keeps `firstPartyOnly`; pass the object form to change it.
 */
export type ConditionsOption = readonly string[] | ConditionsObject;
```

```ts
/** The object form of {@link ConditionsOption}. */
export interface ConditionsObject {
  /** Conditions to prepend, highest priority first. Empty disables the feature. */
  names: readonly string[];
  /**
   * Apply the conditions only to first-party packages — those whose realpath is outside
   * `node_modules`, which includes a workspace package symlinked into it. Default `true`: a published
   * package that happens to ship a `source` condition (preact, for one) should keep serving the build
   * it published. Set `false` to apply them to dependencies too.
   */
  firstPartyOnly?: boolean;
}
```

```ts
/**
 * Subpath resolution.
 * - `false` (default): only explicit `entries` keys resolve.
 * - `true`: every declared concrete `exports` subpath of each entry's package
 *   contributes, plus any module reachable from an entry (cherry-pick). Inflates
 *   bundles for large packages (e.g. jsdom). `./*` PATTERN exports are not
 *   enumerated (that could bundle the whole tree) — reach them via the allow-list.
 * - `string[]`: allow-list of subpath suffixes (no leading `./`). Each named
 *   suffix is resolved through the package, so this also exposes specific `./*`
 *   pattern subpaths that aren't otherwise statically reachable.
 */
export type SubpathsOption = boolean | readonly string[];
```

```ts
/**
 * Handling for transitive npm deps.
 * - `"external"` (default): keep them external; absolute-path requires
 *   resolve version-sensitive deps to the same copy the source intended. A package whose
 *   `dependencies`, `peerDependencies` or `optionalDependencies` (its own, or a dependency's) name a
 *   package this bundle declares is inlined instead: kept external, it would import the bundle back
 *   while the bundle is still evaluating its import, and read the bundle's exports undefined. A list
 *   or callback answering for the package decides it instead.
 * - `"bundle"`: inline every transitive dep into the merged chunk.
 * - a list or `Set` of package names: bundle those, defer the rest.
 * - callback: per-id decision (`undefined` defers to the static fallback).
 *
 * Prefer the list over the equivalent callback. A callback is fingerprinted by
 * its source text, which cannot see what it closes over: `(id) => set.has(id)`
 * reads the same after `set` gains a member, so the stale artifact is reused.
 * A list is fingerprinted by its contents. A callback that closes over state
 * still needs {@link PrecookedBundleConfig.extraFingerprint}.
 */
export type TransitivePackagesOption =
  | "bundle"
  | "external"
  | readonly string[]
  | ReadonlySet<string>
  | TransitivePackagesResolver;
```

```ts
/** What to do with one transitive npm dep: inline it, or leave it a runtime require. */
export type TransitivePackagesDecision = "bundle" | "external";
```

```ts
/**
 * Per-id decision callback. `id` is the unresolved specifier as it
 * appears in source; `importer` is the absolute path requesting it
 * (or `undefined` for entry-point edges). Return `undefined` to defer
 * to the static fallback. Sync or async.
 */
export type TransitivePackagesResolver = (
  id: string,
  importer: string | undefined,
) => TransitivePackagesDecision | undefined | Promise<TransitivePackagesDecision | undefined>;
```

```ts
/**
 * Which artifact will own an imported module at runtime — the one question this plugin answers about
 * every bare specifier, and the reason two bundles can share a dependency instead of copying it.
 *
 * - `"entry"` — this bundle declares the specifier, so it is pinned to the declared file and inlined.
 * - `"builtin"` — a `node:*` module; the runtime's own instance, never copied.
 * - `"sibling"` — another bundle declares it (or the package it lives in). This bundle imports that
 *   bundle's proxy, so the two share one instance. {@link PrecookedImport.owner} names it.
 * - `"inline"` — nobody owns it, and `transitivePackages` said to copy it into this chunk, or its package
 *   depends on a package this bundle declares (see `transitivePackages`).
 * - `"external"` — nobody owns it, and it stays a runtime import of its own file on disk.
 */
export type PrecookedImportPlacement = "entry" | "builtin" | "sibling" | "inline" | "external";
```

```ts
/** One import, and where the build decided to put it. */
export interface PrecookedImport {
  /**
   * The specifier as WRITTEN — never an alias's rewrite of it, and never a resolved path. It is the
   * only spelling a config author can predict, and the only one worth matching a rule against.
   */
  readonly specifier: string;
  /** The file that wrote it; `undefined` for a bundle entry, which nothing imported. */
  readonly importer: string | undefined;
  /** The bundle being built — one callback can serve several. */
  readonly bundle: string;
  readonly placement: PrecookedImportPlacement;
  /** The bundle that owns it. Only for `"sibling"`; `undefined` otherwise. */
  readonly owner: string | undefined;
}
```

```ts
/**
 * What {@link PrecookedImportHook} may return to move an import somewhere else.
 *
 * Only these two, because only these two are a *choice*. `"builtin"` and `"sibling"` are facts —
 * nothing can make a package a node builtin, and ownership follows another bundle's `entries`, which
 * is where it belongs. `"entry"` is this bundle's own declaration. Those three can still be overridden
 * TO `"inline"` or `"external"`, which is how you opt one import out of a link you otherwise want.
 */
export type PrecookedImportOverride = "inline" | "external";
```

```ts
/**
 * Called once per bare specifier this bundle resolves, with the placement the build chose.
 *
 * Three things it can do, in the order you will reach for them:
 * - **Throw** to reject the import. Your error is the one the build reports, so the message is yours
 *   to write — precooked knows the specifier, you know why this bundle exists.
 * - **Return** an override to place it somewhere else.
 * - **Return `undefined`** — the answer stands. This is also what an observer that only logs returns.
 *
 * Sync: it sits on the resolve path of every module in the graph, and a boundary violation should fail
 * before anything waits on it.
 */
// `void` too: a check-only hook ends in `if (bad) throw`, which infers `void`; without it every one needs a `return undefined` that says nothing.
export type PrecookedImportHook = (info: PrecookedImport) => PrecookedImportOverride | undefined | void;
```

```ts
/**
 * Extra values mixed into the cache fingerprint — anything affecting
 * output but invisible to the source scan (env-derived defines, etc.).
 * `string[]` is hashed in given order; sort yourself for order-independence.
 */
export type ExtraFingerprint = string | readonly string[];
```

```ts
/**
 * Customize the rolldown configuration. Receives precooked's defaults,
 * returns the final options. Free to replace any field.
 */
export type RolldownConfigure = (defaults: PrecookedRolldownOptions) => PrecookedRolldownOptions;
```

```ts
/** Subscription callback — fires when a bundle is rebuilt. */
export type PrecookedBundleListener = (built: BuiltBundle) => void;
```

```ts
/**
 * Structured logger. All methods optional. Events: build start/end,
 * cache hit/miss, watch fire, watcher start/stop, error.
 */
export interface PrecookedLogger {
  /** Per-build detail: build start, cache decisions, watcher lifecycle. */
  debug?: (message: string, context?: Record<string, unknown>) => void;
  /** Build completed, with duration and cache-hit status. */
  info?: (message: string, context?: Record<string, unknown>) => void;
  /** Degraded but non-fatal — e.g. inputs outside `rootPath` make a bundle uncacheable. */
  warn?: (message: string, context?: Record<string, unknown>) => void;
  /** A build, watcher or user callback threw. */
  error?: (message: string, error: unknown, context?: Record<string, unknown>) => void;
}
```

```ts
/** Context for {@link DefinePrecookedBundlesOptions.onBundleBuilt}. */
export interface PrecookedBuildContext {
  /** The bundle that was built. */
  name: string;
  /** Wall-clock time for this build, cache hit included. */
  durationMs: number;
  /** `true` for cache-hit reconstructions. */
  fromCache: boolean;
  /** `true` when triggered by a watch event (vs. initial resolve / invalidate). */
  fromWatch: boolean;
}
```

```ts
/** Context for {@link DefinePrecookedBundlesOptions.onBundleError}. */
export interface PrecookedErrorContext {
  /** The bundle that failed. */
  name: string;
  /** Wall-clock time spent before the failure. */
  durationMs: number;
  /** `true` when triggered by a watch event (vs. initial resolve / invalidate). */
  fromWatch: boolean;
}
```

```ts
/** Predicate form: drop every bundle whose `inputFiles` contains `filePath`. */
export interface InvalidateByFile {
  /** Absolute or relative to `projectRoot`. */
  filePath: string;
}
```

<!-- TYPES:END -->

Full type details: [API docs](https://salvatorepreviti.github.io/fast-fs-hash/).

---

## Recipes

### Subpaths

```ts
{ name: "date-fns", entries: { "date-fns": ... }, subpaths: true }
```

Now `import { format } from "date-fns/format"` resolves into the
bundle too. On large packages this can balloon the bundle — prefer an
allow-list:

```ts
subpaths: ["format", "parseISO"];
```

### Transitive npm deps

By default (`transitivePackages: "external"`) the bundle keeps
transitives external — emitted as imports or `require()` calls, as the
source wrote them, of the file each importer resolves to: relative to the
artifact when both sit under `projectRoot`, else absolute (on Windows a
node artifact imports an absolute path by its `file:` URL, the only
absolute form Node's ESM loader takes). Smaller bundle, faster per-worker
parse, version-correct.

One kind of transitive is inlined even so: a package that depends on a
package the bundle declares, directly or through its own dependencies (its
`dependencies`, `peerDependencies` or `optionalDependencies`), such as a
plugin package with the bundled package as its peer. Kept external, it
would import the bundle back while the bundle is still evaluating its
import of it, and read the bundle's exports as undefined (`Class extends
value undefined`). A list or callback naming such a package still decides
for it, and an aliased specifier keeps the plain rule. A package that
imports the bundle back without declaring it as a dependency is not seen:
name it in the list.

```ts
{ name: "jsdom", entries: { jsdom: ... }, transitivePackages: "bundle" }
```

`"bundle"` inlines every transitive into one self-contained file —
larger artifact, no runtime `node_modules` traversal.

A list or `Set` of package names for selective control:

```ts
transitivePackages: ["tough-cookie", "dequal"];
// listed → bundled; everything else falls through to the static fallback ("external")
```

A callback covers what a list cannot — matching on the importer, or on a
prefix:

```ts
transitivePackages: (id, importer) => (id.startsWith("@scope/") ? "bundle" : undefined);
// undefined → falls through to the static fallback ("external")
```

Prefer the list. A callback is fingerprinted by its **source text**, which
cannot see what it closes over: `(id) => set.has(id)` reads the same after
`set` gains a member, so the cache serves the stale artifact. A list is
fingerprinted by its contents. A callback that must close over state needs
that state passed through `extraFingerprint`.

Whichever form you use, a dep is resolved with the condition of the call
site that reaches it — a `require()` inside the bundle gets the package's
`require` half, an `import` its `import` half — so an externalized dual
package behaves as it would unbundled.

### Source maps

```ts
precooked({
  bundles: [...],
  // "internal"     (default)    — remap frames inside .precook.mjs artifacts
  // "all-external"              — also remap frames in externalized files with maps
  // "none" | false              — no maps emitted; raw bundled coords in stacks
  sourceMaps: "internal",
});
```

**Object form for finer control over what's written to disk:**

```ts
precooked({
  bundles: [...],
  sourceMaps: {
    mode: "internal",                  // same string union as above
    includeSourceMappingURL: false,    // default; emit no `//# sourceMappingURL=`
    includeSourcesContent: false,      // default; strip embedded source text
  },
});
```

Both flags default to `false` because:

- The plugin's worker setup file remaps stack frames itself via a sibling
  `<file>.map` lookup — it doesn't need the `sourceMappingURL=` comment,
  and including it makes vite's loader try to consume the map (which then
  emits "points to a source file outside its package" warnings for every
  original source path).
- `sourcesContent` is the original source text inlined into the map. It
  more than triples map file size (jsdom: 4 MB → 15 MB) and is consumed
  only by tools that show source snippets (browser devtools, Sentry,
  error overlays).

Set either flag to `true` when you want external tools to discover and
display the map automatically.

### Node and browser targets

A bundle is built per **target** (`PrecookedTarget`: `"node" | "browser"`),
because the two resolve different export conditions — `browser`/`import`
plus the `browser` package.json field, against `import`/`node` — so the
module set itself differs. Each target gets its own artifact, its own
fingerprint and its own cache entry, and one handle can serve a browser
project and a node project at the same time without either winning.

The plugin picks the target for you: per request from the environment's
`consumer` under plain vite, per instance under vitest (`vite dev` and a
client `vite build` are browser; `build --ssr` and node vitest pools are
node).
Driving a handle directly, ask for one:

```ts
const nodeBuild = await handle.resolve("deps"); // default "node"
const browserBuild = await handle.resolve("deps", "browser");
```

Browser artifacts always carry a `//# sourceMappingURL=` and embedded
`sourcesContent`, whatever `sourceMaps` says: a browser can't read the
sibling `.map` the way the node worker setup does. Both flags are in the
fingerprint, so the two targets never collide on disk.

### CSS imported by a bundled package

Rolldown has no CSS pipeline, so a `.css` import anywhere in the graph
is a build error unless something answers for it:

```ts
{ name: "ui-kit", entries: { ... }, css: "empty" }   // or "inline"
```

`"empty"` collapses every stylesheet to a single module exporting
`""` — which is exactly what vite hands a `css: false` test run, so a
package that reads its stylesheet as a string and injects it at
runtime behaves the same precooked as not. `"inline"` gives each file
its own text as a default-exported string.

### Native addons (`.node`)

Nothing to configure. A `.node` file is always externalized — there is
no bundling a binary, and `transitivePackages: "bundle"` does not get
a say. It is resolved against its importer and emitted as an absolute
path, so the addon loads from the copy the package intended even
though the artifact lives somewhere else entirely.

Without this rolldown reads the binary as text and fails with "stream
did not contain valid UTF-8", naming the addon rather than the package
that asked to be bundled.

### Two instances of a precooked package

Precooking a package splits it in two whenever something reaches it from
**outside vite's graph**. A `require()` inside a module vite externalised
never enters vite's resolution at all — Node resolves it — so no plugin
hook can redirect it _there_. Both copies work; only their module-level
state diverges, silently and far from the cause.

`registerHooks` closes it from the other side: node's own resolve hook
points a precooked specifier at that bundle's node entry, so both sides
name the same file and node's module cache guarantees one instance. **On
by default** — it is the only thing that can fix a `require()` node
resolves itself, and a run that has nothing to redirect installs nothing:

```ts
definePrecookedBundles([...], { registerHooks: false }) // opt out
```

It touches only specifiers this handle declares, leaving every other
dependency in the project alone. A specifier whose bundle has not been
built yet cannot be redirected — the plugin names an entry only once it
exists — and falls through to a `PrecookedTwoInstances` warning naming
the file and the importer. `prebuild` closes that window.

### CJS-only dependency graphs

```ts
{ name: "jsdom", entries: { jsdom: ... }, transitivePackages: "bundle", cjsResolution: true }
```

A dual package's `exports` usually lists `import` first, so bundling a
CJS graph picks each dep's **ESM** half — whose default export is
frequently the class itself. `new Decimal()` then throws "is not a
constructor" at runtime, far from the cause. `cjsResolution` resolves
bare specifiers with Node's `require` algorithm instead, which is the
half that graph can actually use. It only decides between files that
were going to be bundled anyway; declared entries and externalization
still win.

`true` is right only when the graph is CJS throughout. A bundle that
mixes an ESM-only package with a dual one has no correct answer under a
single flag, so name the packages that need it instead — a name covers
its subpaths, and everything else keeps the default:

```ts
{ name: "test-lib", entries: { ... }, transitivePackages: "bundle", cjsResolution: ["react-dom"] }
```

A callback (`(id, importer) => boolean | undefined`) covers what a list
cannot, at the cost the [`transitivePackages`](#transitive-npm-deps)
callback has: it is fingerprinted by its source text, so state it closes
over is invisible to the cache.

### Vendor bundles

```ts
{ name: "jsdom", entries: { jsdom: ... }, vendor: true }
```

`vendor` marks a bundle as code you neither edit nor step into, and
lowers the two defaults that only pay for themselves when you do:
`sourceMaps` to `"none"` and `watch` to `false`. Both remain
overridable — set either explicitly and yours wins.

It does **not** minify harder, and that is deliberate. The only lever
left is mangling function and class names, which measured ~0.4 ms per
worker on a 3 MB artifact and rewrites every `Function.prototype.name`
in it: a precooked jsdom reports `el.constructor.name === "d"` while
`instanceof` and `Symbol.toStringTag` keep working, so anything
branching on a constructor's name fails somewhere unrelated. Not a
trade this plugin will make for you.

The larger win for a vendor bundle is usually `preservePaths: false`
— worth ~2.6 ms per worker on jsdom. It is separate because it is a
correctness question, not a debuggability one: it is safe only when
nothing in the graph reads `__dirname`, `__filename`, `import.meta.url`
or `require.resolve` (or when, as with jsdom's sync-XHR worker, a
`rolldown` transform has already rewritten the one place that does).

### Aliases that must apply inside a bundle

Vite's `resolve.alias` never reaches a precooked bundle: rolldown runs
its own resolution. Declare it on the handle (or per bundle) so both
pipelines see the same module:

```ts
definePrecookedBundles([...], {
  aliases: [{ find: /^\.\.?\/flags$/, replacement: "/abs/path/test-flags.ts" }],
});
```

Same matching rule as vite/rollup: exact-or-`find/`-prefix for a
string, test-and-replace for a `RegExp`. The result goes back through
resolution, so a prefix alias yielding a path fragment still gets
extension and `exports` handling. Handle-level aliases apply first,
then the bundle's own.

### Loading a bundle from outside vite

A vitest **environment**, a worker bootstrap or a `node --import` hook
resolves modules through Node, not through vite — so the virtual proxy
the plugin serves in-graph is unreachable, and pointing Node at the
artifact directly does not work either (a merged bundle exposes its
entries under internal slot names). `precookedNodeEntry` writes a real
file that re-exports one declared specifier and returns its path:

```ts
const jsdomEntry = await precookedNodeEntry(handle, "jsdom");
// … then, inside the environment, redirect the specifier to that file.
```

It builds the bundle if needed, so call it where awaiting is free — a
config hook, not a hot path. The file is named after the artifact, so
its path survives every content and export change of the bundle it
fronts; entries left by configurations nothing resolves age out.

### Letting Node load the entries itself

Those same files are what a declared specifier resolves to by default,
marked **external** — so the module leaves vite's graph entirely
instead of being served as a virtual proxy inside it. That saves a
fetch round-trip and a `new AsyncFunction` compile per isolate, and it
puts the module back under Node's own bytecode cache. Measured across
11 behavioural test files: 140 → 115 vite modules, 192 → 166 ms of
load per file.

```ts
definePrecookedBundles([...], { externalizeEntries: false }) // opt out
```

It applies to node targets only, and never while watching: an external
module is out of vite's graph, so vite stops invalidating its importers
when the artifact rebuilds. A cherry-picked subpath keeps the virtual
proxy either way — only declared entries have a file written for them —
and both spellings still reach the same artifact, so the package keeps
one instance.

### One bundle importing another

Two bundles that share a package must not each inline their own copy —
a `ModuleRegistry`-style singleton then exists twice, silently. They
don't: a specifier another bundle declares as an entry externalizes to
that bundle's artifact automatically.

```ts
definePrecookedBundles(
  [
    { name: "test-lib", entries: { "@testing-library/dom": ... } },
    {
      name: "harness",
      entries: { "my-harness": ... },
      // Nothing to declare. `my-harness` importing "@testing-library/dom"
      // resolves to test-lib's artifact, because test-lib declared it.
    },
  ],
  { id: "app" }
);
```

The dependent's artifact imports a proxy named after the dependency's.
That name is stable across every rebuild of the dependency, so **a
dependent never rebuilds when its dependency changes** — in watch mode
it is told to reload, which is all an external import needs. Only a
change to the dependency's _configuration_ moves the artifact, and that
invalidates the dependent through the proxy it tracked as a build input.

The import is **relative**, unlike every other external in an artifact:
the proxy is a sibling of the artifact, so the two always travel
together. A bundle that has no absolute paths to begin with —
`transitivePackages: "bundle"` plus `preservePaths: false` plus
`vendor` — keeps none, and its whole cache directory stays
relocatable.

`entries` — anyone's — outranks `transitivePackages`, because **a
declared entry is not a transitive package**: it is a stated override of
what the specifier means, where `transitivePackages` is the policy for
the packages nobody named. A blanket `transitivePackages: "bundle"`
would otherwise inline the second copy. To keep one deliberately,
declare that specifier in your own `entries`:

```ts
{
  name: "harness",
  // Says it outright: this bundle carries its own copy.
  entries: { "my-harness": ..., "@testing-library/dom": ... },
}
```

#### Cycles

Two bundles that import _each other's_ entries deadlock, since each
waits on the other to build. Packages that import each other in a loop
are a design problem on their own, so this is left as a hang rather than
paid for with a wait-for check on every build — if a build stops making
progress with two bundles outstanding, that is what happened.

### Monorepos with multiple versions of the same dep

This works out of the box. Each project's vite/vitest config calls
`precooked()` with `entries` resolved against its own `node_modules`
(via `require.resolve`). Distinct entry paths produce distinct
bundle artifacts that coexist in the shared cache directory. At
runtime each bundle hardcodes the absolute paths it was built against
— Node loads exactly the version the source intended, regardless of
where the bundle file happens to live.

### Workspace packages, bundled from source

A package built in the same repo is bundled from its own sources, not
from a `dist` that may not have been rebuilt since the last edit. That
is `conditions`, defaulted to `["source"]`:

```ts
{
  name: "app",
  entries: { "@acme/app": require.resolve("@acme/app") },
  transitivePackages: "bundle",
  // The default. Only packages declaring the condition are affected.
  conditions: ["source"],
}
```

Three things make the default safe to leave on:

- The names are **added in front of** the conditions the call site
  would use anyway. A `require()` inside the bundle still resolves
  through `require`, so a dual package cannot hand back its ESM half.
- They apply to **first-party packages only** — anything whose
  realpath is outside `node_modules`, which includes a workspace
  package symlinked into it by npm/pnpm/yarn. A published dependency
  that happens to ship a `source` condition keeps serving what it
  published. Pass `{ names: ["source"], firstPartyOnly: false }` to
  extend them to dependencies too.
- They apply where the dep is **bundled**. An external is resolved
  with the conditions its runtime will really use, since Node will not
  know `source` unless you also pass `--conditions=source`.

`conditions: []` turns the feature off. To replace the conditions
outright rather than add to them, set `resolve.conditionNames` through
`rolldown` — at the cost of the per-import-kind defaults above.

### Watch mode

The watcher's default tracks whether the bundle's sources are likely
to change mid-session: it starts only if some entry lives outside
`node_modules`. Override per bundle:

```ts
{ name: "local-pkg", entries: { ... }, watch: true /* or false */ }
```

Set `watch: true` explicitly when precooking an in-repo source tree
you want to edit-and-rerun against, or `false` to skip watching a
generated source tree you never edit by hand.

A source edited while the watcher is starting, after the build read it,
still rebuilds the bundle; with `cache: false` it does so only at the
next change, as no record of what the build read is kept.

#### Memory in a long watch session

Every rolldown build leaves native memory behind that neither
`bundle.close()` nor GC returns — about 13 MB per build on an
800-module bundle, and ~150 MB on one the size of the AG Grid source
tree. So a watch session's resident size climbs with the number of
rebuilds: measured over 10 edits to one file of a large bundle, 94 MB
→ 1141 MB.

This is upstream (measured on rolldown 1.2.4), not in this
plugin: a script with no plugin code, one stable input and identical
options every round reproduces it, and nothing at the API level avoids
it — `write()` behaves like `generate()`, reusing one bundler behaves
like creating a fresh one, and turning sourcemaps off saves ~20%.

It costs nothing on the common path. A cache hit never loads rolldown
at all, so a normal `vitest run` sits at ~95 MB however many bundles
are declared; only an actual rebuild pays.

To retest after a rolldown upgrade:

```bash
npm run probe:rolldown-memory
```

A flat `close() only` column beside a climbing `+ generate()` one is
the signature. Two flat columns mean it's fixed and this section can
go.

### Cache control

```ts
{ name: "foo", entries: { ... }, cache: false }
```

`cache: false` skips the fingerprint-hit check so every run rebuilds.
The cross-process lock is still acquired (parallel vitest workspace
projects can't stomp each other), and the bundle artifact itself
(`bundle.precook.mjs` + sibling `.map`) is still written — workers
`import()` it directly, it's not optional. The `.fsh` record is not
written when `cache: false` (no point — nobody will read it).

Mostly useful for testing the build pipeline. In normal use, leave it
on (default `true`): the fingerprint folds in your `entries` paths,
your `rolldown` configurer's source, `extraFingerprint`, project
markers (root `package.json` + `tsconfig.json`), and tracked
`extraInputFiles` — so the cache invalidates correctly whenever
anything that affects output changes. A source edited while its bundle
is building is built again (up to three times in all); a build whose
sources changed while it ran is not recorded as cached, so the next run
builds it again.

To wipe the on-disk cache: `rm -rf node_modules/.precooked`. To drop
in-memory state but keep the disk cache (next run stays a fast hit):
`handle.invalidate(name?)`. To delete a specific bundle's on-disk
artifacts: `await handle.invalidateDisk(name?)`.

The cache is **per-machine**: each artifact embeds absolute source
paths so every file keeps its real `__dirname` / `__filename`, so
`node_modules/.precooked` is not portable — don't restore it into a
different checkout path or share it between CI runners. A moved
checkout fingerprint-misses and rebuilds cleanly; only an identical
path on a different machine could serve stale paths. Every rebuild
overwrites the one directory that bundle owns, so the cache doesn't
grow across dependency upgrades.

### Faster worker startup with Node's compile cache

On by default in vitest workers: the worker runtime turns on Node's
on-disk V8 compile cache ([`module.enableCompileCache()`](https://nodejs.org/api/module.html#moduleenablecompilecachecachedir)),
in Node's own folder, so every worker after the first reads the
artifacts' compiled code instead of compiling it again (~1.26× faster
on the date-fns + jsdom benchmark, warm). `NODE_COMPILE_CACHE` picks
the folder (Node then has it on already, and the plugin leaves it be),
and `NODE_DISABLE_COMPILE_CACHE=1` turns it off; with `registerHooks:
false` there is no worker runtime, so set `NODE_COMPILE_CACHE` yourself:

```bash
NODE_COMPILE_CACHE=node_modules/.precooked/compile-cache npm test
```

Node's own folder sits in the OS temp directory. A folder you name with
`NODE_COMPILE_CACHE` is never collected: node keys it by build, so every
node upgrade orphans the previous one permanently. `pruneNodeCompileCache`
(re-exported here from `fast-fs-hash`) reclaims them on the native
thread pool — call it anywhere in your config:

```ts
void pruneNodeCompileCache();
```

It evicts whole build directories by age, by default never entries inside one:
an entry's mtime is when it was _compiled_, so the hottest entry in a
warm cache is also its oldest, and age inside a directory would evict
precisely backwards. The directory this process is using is pinned and
can never be evicted, however old; its mtime is refreshed so "old"
means _unused_ rather than merely fully warm. Gated on disk to once a
day by default, so calling it on every run is free, and a no-op when
no compile cache is configured.

### One copy of `node_modules` text, not one per worker

On by default. Under isolation a vitest worker natively loads ~70 files
and ~1 MB of `node_modules` before it runs a line of test — vitest's own
chunks, chai, the expect and runner packages — and it does that once per
_test file_. V8 keeps each module's source for as long as the module
lives, so that is ~1 ms and ~1.3 MB of isolate heap, per file, per
worker. `shareSourceText` serves it from the same process-wide buffer
the artifacts already come from: ~0.05 ms and no heap.

```ts
definePrecookedBundles([...], {
  // Add paths OUTSIDE node_modules — a linked package a monorepo
  // externalizes, whose realpath is not under a node_modules at all.
  shareSourceText: ["../shared-lib/dist"],
})
```

`false` turns it off (the artifacts are always shared). It needs
`registerHooks`, which installs the loader hook, and a pool that shares
one process — `threads`, not `forks`.

Only files **node** loads are affected, which is the whole set a loader
hook can reach: anything vite transforms is fetched over vitest's own
RPC and never meets one. Skipped on purpose: files under 4 KB (V8 copies
a string that short rather than sharing it, so the read would repeat for
nothing), files written in the last couple of seconds, `.node` addons,
and anything whose format node has not already decided — taking over a
load without knowing CJS from ESM is the one way this turns a slow load
into a broken one.

**Where the hook installs matters more than anything else here.** Under
vitest the plugin adds an `--import` preload to `test.execArgv`, because
that is the only seam ahead of the worker's own boot. Without it the
runtime arrives at module load **110 of 113** — after 22.3 ms of
resolution and 5.2 ms of reads it can no longer do anything about. It is
not eager: the runtime has no static imports and opens the addon only on
the first hook that needs one.

One consequence, by construction: precooked's hooks are registered first
and therefore run _last_ (node runs them in reverse registration order),
so your own `load` hook registered normally still runs first and can
still transform the text.

### One `node_modules` walk, not one per worker

Also on by default, and the other half of the same worker's boot.
Node resolves a bare specifier by walking `node_modules` upwards,
reading a `package.json` at each level and matching `exports` — and it
caches that **per isolate**. Measured at 56µs per bare specifier, 8.7 ms
in a vitest worker before it runs a line of test, for an answer that is
identical in every worker because they all ask about the same tree.
`shareResolutions` memoizes it process-wide.

```ts
definePrecookedBundles([...], { shareResolutions: false })
```

Bare specifiers only — a relative one is cheap, and it is the kind that
moves when you edit a file. Every hit is checked with a `stat` (2µs)
before it is used, so a dependency that was deleted or moved is never
handed back. Measured over a vitest worker with the preload in place:
161 bare specifiers costing 15.4 ms, down to 83 costing 7.2 ms.

The one thing that check cannot see is a package appearing _nearer_ on
the walk than the one cached, which takes an `npm install` while the
process is running. That is the same contract vite's own resolver cache
has — and why it asks you to restart the dev server after installing.
Set `false` if that matters more than the time.

### Files read when the artifact runs: `PRECOOKED_RUNTIME_SOURCES`

A tool that serves changed files from memory, without writing them (a
mutation tester's in-memory phase, an editor's unsaved buffer), changes
what node reads, not what the build reads, so a bundle built from the file
never sees the change. `PRECOOKED_RUNTIME_SOURCES` names files (a JSON
array, absolute or relative to the working directory) whose modules are
built as stubs that read and run the file's current text, through
`fs.readFileSync`, when the artifact runs, in the place the bundle runs that
module:

```bash
PRECOOKED_RUNTIME_SOURCES='["node_modules/my-lib/src/parse.js"]' npx vitest run
```

One build serves every later edit of those files; it lives in its own
cache folder per set of files, beside the plain build, which it never
touches. ES modules, CommonJS, TypeScript and JSX files are supported. A
file that exports a `let` or `var`, or an export name that is no
identifier, is built in as usual, since importers would see the stub's
copy of a later value.

### Extra files that should invalidate the cache

```ts
definePrecookedBundles(
  [{ name: "x", entries: { ... }, extraInputFiles: ["./codegen/template.tsx"] }],
  { extraConfigFiles: ["./babel.config.cjs"] }
);
```

`extraInputFiles` are per-bundle. `extraConfigFiles` are handle-wide
— hashed once per process and folded into every bundle's fingerprint.

### Seeing what it is doing

```bash
PRECOOKED_DEBUG=1 npm test
```

Installs a `console.error`-based logger reporting build start/end, cache
hit vs miss, watcher start/stop and watch fires. Pass your own `logger`
to route the same events somewhere else; `onBundleBuilt` / `onBundleError`
are the structured equivalents, and both swallow throws so a reporting
bug can never break a build.

---

## How it works (short version)

For each declared bundle, the plugin runs **one** rolldown build in
the vitest parent process. The output is a real `.mjs` file on disk
(plus sibling `.map`, plus a content-addressed manifest for cache
invalidation). The plugin intercepts the bundle's declared specifiers
via `resolveId` and serves a tiny per-specifier proxy module that
re-exports from the on-disk artifact. Workers import that artifact
natively via Node's ESM loader — they never re-enter vite's transform
pipeline for the precooked deps.

**Per-file identity is preserved.** Each source file inside the
bundle still sees its original `__dirname`, `__filename`,
`import.meta.url`, and `require()` resolved against its on-disk path.
Stack traces remap back to source.

**Content-addressed disk cache.** Cold starts skip the rebuild when
inputs haven't changed.

Cache lives at `<projectRoot>/node_modules/.precooked/` by default.

---

## FAQ

**Why "precooked"?**
The package is bundled — cooked — before workers ever look at it.

**Does it work with `vite dev` / `vite build`?**
Yes. Bare-specifier imports route through the precooked bundle in
`vite dev`, `vite build` (lib + SSR + browser), and vitest workers.
Per-file HMR for sources _inside_ a precooked bundle is not
implemented — edits trigger a full bundle rebuild, and the dev server
reloads the pages that loaded the bundle.

**Does it work with `vmThreads` / `forks` / `threads` pools?**
Yes, across all three.

**What happens if I edit a precooked package's source mid-watch?**
The bundle rebuilds and vitest's reload pipeline notifies workers.

**Does it bundle CJS packages?**
Yes. `require("./literal")` calls are statically converted; dynamic
`require()` and `require.resolve` resolve against each source file's
original path. Named imports work for packages published in the
transpiled `exports.x = …` / `__esModule` form (Babel / tsc / esbuild
output — e.g. React). A hand-written `module.exports = { … }`
whole-object assignment surfaces only as `default`, so reach its
members via a default import (`import pkg from …; pkg.x`).

**What if a bundled package uses `import.meta.glob`?**
Forwarded to the host's `import.meta` via the prototype chain, which
is the least-bad option — vite glob is a compile-time macro that
would need rewriting at the caller's source location. Precooked
packages should not use `import.meta.glob`.

**Per-source HMR through the proxy?**
Not implemented. The watcher rebuilds the whole bundle, and the pages
that loaded it reload.

---

## Development

```bash
npm install
npm run build                  # native addon + both packages
npm run build:precooked        # just this package's bundle
npm run test:precooked         # vitest run, this package only
npm run typecheck              # all projects
npm run lint                   # vp check + clang-format
npm run bench:precooked        # vitest bench, this package only
npm run smoke-test:precooked   # pack + install + import the dist
```

CI runs every step on every PR.

---

## License

[MIT](LICENSE) © Salvatore Previti
