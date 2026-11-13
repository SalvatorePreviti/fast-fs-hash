import type { InputOptions, OutputOptions } from "rolldown";

import type { SubpathMap } from "./merge-plugin.ts";

/**
 * What precooked builds: rolldown's input options plus exactly one output. Not `RolldownOptions`,
 * whose `output` is `OutputOptions | OutputOptions[] | undefined` — a bundle is one artifact written
 * to one path, and that union costs every `{ ...defaults.output }` a cast to say so.
 */
export type PrecookedRolldownOptions = InputOptions & {
  /** The artifact's output options. Always present, always one. */
  output: OutputOptions;
};

/**
 * Customize the rolldown configuration. Receives precooked's defaults,
 * returns the final options. Free to replace any field.
 */
export type RolldownConfigure = (defaults: PrecookedRolldownOptions) => PrecookedRolldownOptions;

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

/**
 * Extra values mixed into the cache fingerprint — anything affecting
 * output but invisible to the source scan (env-derived defines, etc.).
 * `string[]` is hashed in given order; sort yourself for order-independence.
 */
export type ExtraFingerprint = string | readonly string[];

/** What to do with one transitive npm dep: inline it, or leave it a runtime require. */
export type TransitivePackagesDecision = "bundle" | "external";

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

/**
 * Per-id decision callback. `id` is the unresolved specifier as it appears in source; `importer` is the
 * absolute path requesting it. Return `undefined` to leave the specifier on the default resolution.
 * Sync or async.
 */
export type CjsResolutionResolver = (
  id: string,
  importer: string,
) => boolean | undefined | Promise<boolean | undefined>;

/**
 * Which bare specifiers resolve with Node's `require` algorithm — see
 * {@link PrecookedBundleConfig.cjsResolution}.
 * - `true` / `false`: the whole bundle, or none of it.
 * - a list or `Set` of package names: those and their subpaths, nothing else.
 * - callback: per-id decision (`undefined` leaves the default).
 *
 * A list is what a mixed graph wants. `true` is only right when the graph is CJS throughout: it picks
 * the `require` half of *every* dual dep, including the ones that wanted their ESM half.
 *
 * Prefer the list over the equivalent callback, for the reason
 * {@link TransitivePackagesOption} gives: a callback is fingerprinted by its source text, which cannot
 * see what it closes over.
 */
export type CjsResolutionOption = boolean | readonly string[] | ReadonlySet<string> | CjsResolutionResolver;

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
  firstPartyOnly?: boolean | undefined;
}

/** Normalized {@link ConditionsOption} produced by `resolveConditions`. */
export type { ResolvedConditions } from "./conditions.ts";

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

/** The object form of {@link SourceMapsOption}, for setting the disk knobs explicitly. */
export interface SourceMapsObject {
  /** What the stack-trace remap covers. Default `"internal"`. */
  mode?: "none" | "internal" | "all-external" | undefined;
  /** Emit the `//# sourceMappingURL=` comment in the artifact. Default `false`. */
  includeSourceMappingURL?: boolean | undefined;
  /** Embed the original source text in the `.map`. Default `false`. */
  includeSourcesContent?: boolean | undefined;
}

/** Normalized {@link SourceMapsOption} produced by `resolveSourceMaps`. */
export interface ResolvedSourceMaps {
  /** What the stack-trace remap covers. */
  mode: "none" | "internal" | "all-external";
  /** Whether the artifact carries a `//# sourceMappingURL=` comment. */
  includeSourceMappingURL: boolean;
  /** Whether the `.map` embeds the original source text. */
  includeSourcesContent: boolean;
}

/**
 * Runtime a bundle is built for. Targets resolve different export conditions, so
 * the module set itself differs — each gets its own artifact and its own state,
 * and one handle can serve a browser project and a node project at once.
 */
export type PrecookedTarget = "node" | "browser";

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

/**
 * What {@link PrecookedImportHook} may return to move an import somewhere else.
 *
 * Only these two, because only these two are a *choice*. `"builtin"` and `"sibling"` are facts —
 * nothing can make a package a node builtin, and ownership follows another bundle's `entries`, which
 * is where it belongs. `"entry"` is this bundle's own declaration. Those three can still be overridden
 * TO `"inline"` or `"external"`, which is how you opt one import out of a link you otherwise want.
 */
export type PrecookedImportOverride = "inline" | "external";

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
  subpaths?: SubpathsOption | undefined;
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
  onImport?: PrecookedImportHook | undefined;
  /**
   * How `.css` imports inside the bundle are answered. Rolldown has no CSS pipeline, so by default
   * (`undefined`) one is a build error.
   * - `"empty"`: every `.css` collapses to one module exporting `""` — what vite hands a `css: false`
   *   test run, so a package that injects its stylesheet at runtime behaves the same bundled.
   * - `"inline"`: each file's text, as its own default-exported string; a stylesheet is an input like any source,
   *   so editing it rebuilds the bundle (watch, disk cache).
   */
  css?: "empty" | "inline" | undefined;
  /** Aliases applied inside this bundle. See {@link PrecookedAlias}. Composes after handle-level. */
  aliases?: readonly PrecookedAlias[] | undefined;
  /** Extra export conditions for this bundle. See {@link ConditionsOption}. Composes after handle-level. */
  conditions?: ConditionsOption | undefined;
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
  cjsResolution?: CjsResolutionOption | undefined;
  /**
   * Preserve per-file path intrinsics (`__dirname`, `__filename`,
   * `import.meta.*`, bare `require`) so each source file sees its
   * original on-disk path even after bundling. Default `true`.
   */
  preservePaths?: boolean | undefined;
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
  vendor?: boolean | undefined;
  /** Customize rolldown for this bundle. Composes after handle-level `rolldown`. */
  rolldown?: RolldownConfigure | undefined;
  /**
   * Disable disk caching for this bundle. Default `true`. Without the cache there is no record of the sources a
   * build read, so a source edited while the watcher is starting rebuilds only at the next change.
   */
  cache?: boolean | undefined;
  /** Extra values mixed into this bundle's fingerprint. */
  extraFingerprint?: ExtraFingerprint | undefined;
  /**
   * Extra files (no globs) that invalidate this bundle's cache and
   * trigger watch-mode rebuilds. May be a static array or a sync/async
   * callback — callbacks are invoked once and the result cached.
   * Project-wide config belongs in handle-level `extraConfigFiles`.
   */
  extraInputFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /** Per-bundle override; composes with handle-level `transitivePackages`. */
  transitivePackages?: TransitivePackagesOption | undefined;
  /** Per-bundle override; composes with handle-level `sourceMaps`. */
  sourceMaps?: SourceMapsOption | undefined;
  /**
   * Watch the bundle's source files. When omitted, defaults to `true`
   * unless every entry resolves inside `node_modules` (vendor packages
   * don't change mid-session). A rebuild a source change starts waits while git holds the work tree's index lock
   * (a checkout, a rebase): one per git operation. A lock a crashed git left holds them until it is removed.
   * On a file system that sends no change events (a container's bind mount, WSL, a network mount), set
   * `FAST_FS_HASH_WATCH_BACKEND=poll`: vite's `server.watch.usePolling` and `CHOKIDAR_USEPOLLING` reach only vite's own
   * watcher.
   */
  watch?: boolean | undefined;
  /**
   * Build this bundle eagerly at plugin `configResolved` time instead of lazily
   * on first import. Overrides the handle-level default; `false` when neither is set.
   */
  prebuild?: boolean | undefined;
}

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
  profile?: string | undefined;
  /** Handle-level rolldown configurer; per-bundle composes after. */
  rolldown?: RolldownConfigure | undefined;
  /**
   * Project root anchoring `cacheDir`, relative-path resolution, and
   * the project-markers walk. Defaults to the nearest `.git` ancestor
   * (then nearest `package.json`, then `process.cwd()`) found via
   * `fast-fs-hash.findProjectRootSync`. Passing `import.meta.dirname`
   * from your vite config is the typical explicit form.
   */
  projectRoot?: string | undefined;
  /**
   * Cache directory. Defaults to `<projectRoot>/node_modules/.precooked`
   * — outside `.vite/`, which vite and vitest own for their own caches.
   */
  cacheDir?: string | undefined;
  /** Handle-level fingerprint extras; per-bundle composes after. */
  extraFingerprint?: ExtraFingerprint | undefined;
  /**
   * Project-wide config files (no globs) that invalidate every bundle: they are tracked inputs of
   * every cache entry. Root `package.json` + lockfile + nearest/root `tsconfig.json` are tracked
   * automatically.
   */
  extraConfigFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /** Handle-level default; per-bundle wins. */
  transitivePackages?: TransitivePackagesOption | undefined;
  /** Applied to every bundle, before each bundle's own. See {@link PrecookedAlias}. */
  aliases?: readonly PrecookedAlias[] | undefined;
  /** Applied to every bundle, before each bundle's own. See {@link ConditionsOption}. */
  conditions?: ConditionsOption | undefined;
  /** Handle-level default; per-bundle wins. */
  sourceMaps?: SourceMapsOption | undefined;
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
  registerHooks?: boolean | undefined;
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
  shareSourceText?: boolean | readonly string[] | undefined;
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
  shareResolutions?: boolean | undefined;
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
  externalizeEntries?: boolean | undefined;
  /** Handle-level default for {@link PrecookedBundleConfig.prebuild}; per-bundle wins. Default `false` (lazy). */
  prebuild?: boolean | undefined;
  /** Watch-mode debounce window (ms). Default `30`. */
  watchDebounceMs?: number | undefined;
  /**
   * Linger time (ms) before tearing down an idle watcher when its
   * last subscriber leaves. Default `200`; `0` closes immediately.
   */
  watchLingerMs?: number | undefined;
  /**
   * Structured logger for diagnostic events. When unset and
   * `PRECOOKED_DEBUG=1`, a console.error-based default is installed.
   */
  logger?: PrecookedLogger | undefined;
  /**
   * Called after every successful build (cold or cache-hit). Throws
   * are swallowed (forwarded to {@link logger}) so they never break
   * the build pipeline.
   */
  onBundleBuilt?: ((bundle: BuiltBundle, context: PrecookedBuildContext) => void) | undefined;
  /**
   * Called when a build fails. Side-effect channel; the error is also
   * propagated to whoever awaited the failing `resolve()`. Throws are
   * swallowed (forwarded to {@link logger}).
   */
  onBundleError?: ((error: unknown, context: PrecookedErrorContext) => void) | undefined;
}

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

/** Subscription callback — fires when a bundle is rebuilt. */
export type PrecookedBundleListener = (built: BuiltBundle) => void;

/**
 * Structured logger. All methods optional. Events: build start/end,
 * cache hit/miss, watch fire, watcher start/stop, error.
 */
export interface PrecookedLogger {
  /** Per-build detail: build start, cache decisions, watcher lifecycle. */
  debug?: ((message: string, context?: Record<string, unknown>) => void) | undefined;
  /** Build completed, with duration and cache-hit status. */
  info?: ((message: string, context?: Record<string, unknown>) => void) | undefined;
  /** Degraded but non-fatal — e.g. inputs outside `rootPath` make a bundle uncacheable. */
  warn?: ((message: string, context?: Record<string, unknown>) => void) | undefined;
  /** A build, watcher or user callback threw. */
  error?: ((message: string, error: unknown, context?: Record<string, unknown>) => void) | undefined;
}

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

/** Context for {@link DefinePrecookedBundlesOptions.onBundleError}. */
export interface PrecookedErrorContext {
  /** The bundle that failed. */
  name: string;
  /** Wall-clock time spent before the failure. */
  durationMs: number;
  /** `true` when triggered by a watch event (vs. initial resolve / invalidate). */
  fromWatch: boolean;
}

/** Predicate form: drop every bundle whose `inputFiles` contains `filePath`. */
export interface InvalidateByFile {
  /** Absolute or relative to `projectRoot`. */
  filePath: string;
}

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
   * @internal Subscribe to rebuild events for one (name, target). First
   * subscription on a watch-enabled bundle starts its file watcher; last
   * unsubscribe closes it (after the linger window).
   */
  readonly _subscribe: (name: string, listener: PrecookedBundleListener, target?: PrecookedTarget) => () => void;
  /** @internal Bundle names in declaration order. */
  readonly _names: readonly string[];
  /** @internal Declared specifier keys across all bundles. */
  readonly _declaredKeys: readonly string[];
  /**
   * Setup stubs registered by `precookedSetup`, absolute path -> contents. The plugin writes them;
   * the registry lives here because `cacheDir` does. Not for user code, but deliberately not tagged
   * internal: `stripInternal` would drop it from the built `.d.ts` while the public `StubHost` still
   * names it, and `precookedSetup(handle, …)` would stop compiling for every consumer.
   */
  readonly _setupStubs: Map<string, string>;
  /** @internal The handle's resolved logger, so a plugin instance reports through the same channel. */
  readonly _logger: PrecookedLogger | undefined;
}
