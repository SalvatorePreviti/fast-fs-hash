/**
 * Type surface for `definePrecookedBundles` and the handle it returns.
 *
 * Internal files import from here directly to avoid pulling in the
 * runtime entry point. Plugin-side types (`PrecookedOptions`,
 * `VitePluginPrecooked`) live in `./precooked-plugin-types.ts`.
 */

import type { RolldownOptions } from "rolldown";
import type { SubpathInfo } from "./merge-plugin.ts";

/**
 * Customize the rolldown configuration for one bundle.
 *
 * Receives the defaults precooked computed (input, externals, format,
 * sourcemaps). Returns the final RolldownOptions to use. The function
 * has full power: it can replace, extend, or wrap any field.
 */
export type RolldownConfigure = (defaults: RolldownOptions) => RolldownOptions;

/**
 * Subpath resolution for a bundle.
 *
 * - `false` (default): no subpath resolution. Only the explicit `entries`
 *   keys resolve. Imports of `pkg/sub` fall through to vite.
 * - `true`: every entry whose package has an `exports` field contributes
 *   all of its declared subpaths. `pkg/sub` resolves into the bundle.
 *   This is convenient for small packages but inflates large ones —
 *   bundling jsdom with subpaths enabled drags in every internal IDL
 *   wrapper, ballooning the merged chunk and slowing per-worker import.
 * - `string[]`: only the listed subpath suffixes (without leading `./`)
 *   are honored. E.g. `["math", "strings"]`.
 */
export type SubpathsOption = boolean | readonly string[];

/**
 * Extra values mixed into the cache fingerprint. Pass anything that affects
 * the bundle output but isn't visible in the source files — e.g. environment
 * variables your configurer reads, build-mode flags, secrets-derived defines.
 *
 * - `string`: hashed directly.
 * - `string[]`: hashed in order. To get insertion-order-independent
 *   semantics over a record, sort yourself:
 *   `Object.entries(rec).sort().map(([k, v]) => k + "=" + v)`.
 */
export type ExtraFingerprint = string | readonly string[];

/**
 * Decision returned by a {@link TransitivePackagesResolver} for a single
 * import id: bundle the dependency inline, or leave it external so the
 * host runtime resolves it.
 */
export type TransitivePackagesDecision = "bundle" | "external";

/**
 * Per-id callback for {@link PrecookedBundleConfig.transitivePackages}.
 * `id` is the unresolved specifier exactly as it appears in source
 * (`"whatwg-mimetype"`, `"./foo"`, `"node:fs"`). `importer` is the
 * absolute path of the source file requesting it (or `undefined` for
 * the entry-point edge).
 *
 * Returning `undefined` means "no opinion" — the static fallback
 * decides (default `"external"`). Sync or async; the plugin awaits.
 */
export type TransitivePackagesResolver = (
  id: string,
  importer: string | undefined
) => TransitivePackagesDecision | undefined | Promise<TransitivePackagesDecision | undefined>;

/**
 * How transitive npm dependencies should be handled when a precooked
 * bundle is built.
 *
 * - `"external"` (default) — leave every transitive dep external. The
 *   host runtime resolves them at load time against the bundling
 *   project's `node_modules`. The plugin emits absolute-path requires
 *   so version-sensitive deps (e.g. jsdom's nested `whatwg-mimetype@5`)
 *   resolve to the correct copy regardless of bundle location. Keeps
 *   the merged bundle small → smaller IPC payload + faster per-worker
 *   parse. This is the right default for vitest workloads.
 * - `"bundle"` — bundle every npm dep inline. The merged chunk is fully
 *   self-contained (no runtime `__require`s into `node_modules`), but
 *   can grow very large for packages with deep transitive trees
 *   (jsdom → 6 MB). Use when self-containment matters more than worker
 *   import time, or when the host environment doesn't have the deps
 *   installed.
 * - A callback — return a decision per id; falling through with
 *   `undefined` defers to the static fallback (default `"external"`).
 *   Callback may be async.
 */
export type TransitivePackagesOption = "bundle" | "external" | TransitivePackagesResolver;

/**
 * Source-map handling for precooked bundles.
 *
 * - `false` / `"none"` — disable everything: rolldown emits no `.map`
 *   files, no worker-side stack-trace remap is installed, and the
 *   `setupFiles` entry is omitted. Smallest bundles, fastest worker
 *   boot; `error.stack` shows raw bundled coordinates. Pick this when
 *   you don't care about debuggability and want maximum performance.
 * - `true` / `"internal"` (default) — rolldown emits sibling `.map`
 *   files; a worker-side `Error.prepareStackTrace` wrapper rewrites
 *   stack frames inside our `.precook.mjs` artifacts back to original
 *   source coordinates. Other frames pass through unchanged.
 * - `"all-external"` — same as `"internal"`, but the wrapper also
 *   remaps any externalized file with a Node-known source map (e.g.
 *   third-party packages that ship sibling `.map` files). Slight
 *   per-error overhead since every externalized frame is checked
 *   against Node's source-map cache; flip on only when something else
 *   (snapshot tests, error-formatting libraries, log shippers) reads
 *   `error.stack` directly and you want it pre-remapped.
 */
export type SourceMapsOption = boolean | "none" | "internal" | "all-external";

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
   * Preserve per-file path intrinsics: `__dirname`, `__filename`,
   * `import.meta.url`, `import.meta.dirname`, `import.meta.filename`,
   * `import.meta.resolve`, and bare `require`. Each source file sees the
   * intrinsics resolved against its original on-disk path even after
   * bundling. Default `true`.
   *
   * Set to `false` to skip the rewriter entirely. Bundled code then sees
   * intrinsics as rolldown emits them (typically resolved against the
   * output chunk, not the source files). Saves a small amount of build
   * work and bundle size; only safe for packages that don't reference
   * any of those intrinsics or are tolerant of seeing a single shared
   * value across all their source files.
   */
  preservePaths?: boolean | undefined;
  /**
   * Customize the rolldown options used to build this bundle.
   * Composes after the handle-level `rolldown` (if any).
   *
   * The defaults handed to this callback already include a
   * compress-only minify config (DCE + simplifications, identifier
   * names and whitespace preserved). Override `output.minify` here to
   * turn it off:
   *
   *     rolldown: (d) => ({ ...d, output: { ...d.output, minify: false } })
   *
   * The configurer's source is mixed into the bundle fingerprint via
   * `Function.prototype.toString()`, so any change invalidates the
   * disk cache.
   */
  rolldown?: RolldownConfigure | undefined;
  /**
   * Disable disk caching for this bundle. Default `true` (cache enabled).
   * The cache is keyed by hashes of entry source files plus the package.json
   * of each entry's owning package; if those don't change, the bundle is
   * loaded from disk instead of rebuilt.
   */
  cache?: boolean | undefined;
  /**
   * Override the cache filename for this bundle. By default the cache
   * filename includes a fingerprint hex suffix, so distinct configurations
   * coexist on disk (`<name>.<hex16>.fsh`).
   *
   * Setting this to a string disables fingerprint-suffixing for this
   * bundle — the cache file lives at `<cacheDir>/<cacheFile>` and gets
   * overwritten when inputs change. The fingerprint inside the file
   * still drives invalidation; only the filename is fixed.
   *
   * Use this when you want a single stable cache file (e.g. for CI
   * artifact upload, predictable rsync targets) and accept that
   * switching configurations will overwrite each other.
   */
  cacheFile?: string | undefined;
  /**
   * Extra values mixed into this bundle's fingerprint. See {@link ExtraFingerprint}.
   * Composes with the handle-level `extraFingerprint` (handle first, then per-bundle).
   */
  extraFingerprint?: ExtraFingerprint | undefined;
  /**
   * Extra files (absolute or relative paths — no globs) whose contents
   * should also invalidate this bundle's cache and trigger a rebuild in
   * watch mode. Use for per-bundle config (a generator template, a JSON
   * descriptor) that influences this bundle's output but isn't reachable
   * from `entries`. For project-wide config (root `tsconfig.json`,
   * `.env`, etc.) use the handle-level `extraConfigFiles` instead.
   *
   * May be a static array, or a (sync or async) callback. Callbacks are
   * invoked once per bundle the first time the input list is needed, and
   * the resolved array is cached for the lifetime of the handle. Use a
   * callback to defer expensive directory walks (e.g. enumerating every
   * `.proto` file under a directory) until cache validation actually
   * needs them.
   */
  extraInputFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /**
   * How transitive npm dependencies reachable from this bundle's
   * entries are handled. See {@link TransitivePackagesOption}. Default
   * `"external"`. Composes with the handle-level `transitivePackages`:
   * the per-bundle option wins when set; otherwise the handle-level
   * value applies; otherwise `"external"`.
   */
  transitivePackages?: TransitivePackagesOption | undefined;
  /**
   * Source-map emission for THIS bundle. See {@link SourceMapsOption}.
   * Composes with the handle-level `sourceMaps`: per-bundle wins.
   * Only the `false`/`"none"` distinction matters here — `true`,
   * `"internal"`, and `"all-external"` all enable rolldown's sourcemap
   * emission identically. The remap-mode (`"internal"` vs
   * `"all-external"`) is decided by the plugin and is process-wide.
   */
  sourceMaps?: SourceMapsOption | undefined;
  /**
   * Watch for changes to the bundle's source files in vitest watch mode.
   *
   * Default behavior when omitted: realpath every entry; if **every** entry
   * resolves inside a `node_modules` directory, default to `false` (vendor
   * packages don't change during a session — saving the per-watch-event
   * cost). If any entry is outside `node_modules` (a workspace package,
   * a generated source tree), default to `true`.
   *
   * Set `true` to force watching even for vendor packages (e.g. while
   * actively patch-developing one). Set `false` to skip the watcher
   * entirely. The disk cache still invalidates correctly across
   * watch-process restarts via fast-fs-hash either way.
   */
  watch?: boolean | undefined;
}

export interface DefinePrecookedBundlesOptions {
  /**
   * Customize the rolldown options for every bundle in this handle.
   * Applied before each bundle's own `rolldown` configurer.
   */
  rolldown?: RolldownConfigure | undefined;
  /**
   * Absolute path to the consumer project's root directory. Used to:
   *
   *  - Anchor the default `cacheDir` at `<projectRoot>/node_modules/.precooked`.
   *  - Resolve relative paths in `extraInputFiles`, `extraConfigFiles`,
   *    and `invalidate({ filePath: "..." })`.
   *  - Start the project-markers walk (root `package.json`, `tsconfig.json`).
   *
   * When omitted, defaults to the nearest project root discovered via
   * `fast-fs-hash.findProjectRootSync(process.cwd())` — the innermost
   * `.git` ancestor, falling back to the directory of the nearest
   * `package.json`, falling back to `process.cwd()` itself.
   *
   * For vite plugin users: passing `import.meta.dirname` (the directory
   * containing `vitest.config.ts`) is the canonical answer for most
   * setups. Vite's own `config.root` is not available at handle
   * construction time, so we lean on this option to bridge the gap.
   *
   * Once set on a handle, it is immutable.
   */
  projectRoot?: string | undefined;
  /**
   * Directory where cached bundle files are written. Default
   * `<projectRoot>/node_modules/.precooked`, where `projectRoot` comes
   * from the {@link projectRoot} option (or its auto-detection).
   * Living outside `node_modules/.vite/` sidesteps vitest 2.x's
   * hardcoded deps-cache path rewrite (see CLAUDE.md for the rationale).
   */
  cacheDir?: string | undefined;
  /**
   * Extra values mixed into every bundle's fingerprint. See {@link ExtraFingerprint}.
   * Applied before the per-bundle `extraFingerprint`.
   */
  extraFingerprint?: ExtraFingerprint | undefined;
  /**
   * Project-wide config files (absolute or relative paths — no globs)
   * whose contents should invalidate every bundle's cache and trigger a
   * rebuild in watch mode. Hashed **once per process** and folded into
   * every bundle's fingerprint, so a change to a shared `.env`,
   * `babel.config.js`, etc. does not duplicate stat work across N
   * bundles.
   *
   * The plugin already auto-tracks the root `package.json` and the
   * nearest/root `tsconfig.json` (via fast-fs-hash's project root walker);
   * use this option to add anything else that affects every bundle.
   *
   * May be a static array, or a (sync or async) callback. Callbacks are
   * invoked once per process the first time the list is needed, and the
   * resolved array is cached for the lifetime of the handle.
   */
  extraConfigFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /**
   * Default {@link PrecookedBundleConfig.transitivePackages} for every
   * bundle in this handle. Per-bundle settings override.
   */
  transitivePackages?: TransitivePackagesOption | undefined;
  /**
   * Default {@link PrecookedBundleConfig.sourceMaps} for every bundle
   * in this handle. Per-bundle settings override. When the plugin
   * itself sets `sourceMaps: false`/`"none"`, prefer setting it here
   * too — otherwise the handle still emits maps that no one reads.
   */
  sourceMaps?: SourceMapsOption | undefined;
  /**
   * Debounce window (milliseconds) before a watch-mode rebuild fires
   * after a tracked input file changes. Coalesces flurries of editor
   * save events (atomic-write-then-rename, multi-file refactors) into
   * a single rebuild. Default `30`. Lower values rebuild faster on
   * single edits at the cost of duplicate rebuilds during refactors;
   * higher values waste time after a single save.
   */
  watchDebounceMs?: number | undefined;
  /**
   * How long (milliseconds) to keep an idle file watcher alive after
   * its last subscriber leaves. Vite config reloads / workspace
   * re-attaches typically reattach within this window, avoiding the
   * cost of tearing down and rebuilding the `@parcel/watcher`
   * subscription. Default `200`. Set to `0` to close watchers
   * immediately on unsubscribe.
   */
  watchLingerMs?: number | undefined;
  /**
   * Optional structured logger. When set, the handle emits diagnostic
   * events (build start/end, cache hit/miss, watch fire, errors) to
   * this logger. Each method is optional; only those defined are
   * called. See {@link PrecookedLogger}.
   *
   * When unset AND `PRECOOKED_DEBUG=1` is in the environment, the
   * handle installs a default console.error-based logger. When unset
   * AND `PRECOOKED_DEBUG` is absent, the handle is silent.
   */
  logger?: PrecookedLogger | undefined;
  /**
   * Called after every successful build (cold or cache-hit). Use for
   * metrics, structured logging, CI summaries. Errors thrown inside
   * the callback are caught and forwarded to {@link logger} (or
   * swallowed if no logger is configured) — they never break the
   * build pipeline.
   */
  onBundleBuilt?: ((bundle: BuiltBundle, context: PrecookedBuildContext) => void) | undefined;
  /**
   * Called when a build fails. The error is also propagated to
   * whoever awaited the failing `resolve()` call — the callback is
   * for side effects (logging, metrics, alerting), not error handling.
   * Errors thrown inside the callback follow the same rule as
   * {@link onBundleBuilt}: swallowed (with a logger.error if present).
   */
  onBundleError?: ((error: unknown, context: PrecookedErrorContext) => void) | undefined;
}

/**
 * Result of building a single precooked bundle. Returned by
 * {@link PrecookedBundlesHandle.resolve}.
 */
export interface BuiltBundle {
  /** Bundle name as declared in the config. */
  name: string;
  /**
   * Absolute path to the merged bundle file on disk.
   *
   * Workers `import()` this path natively (Node's ESM loader), bypassing
   * vite/vitest's transform pipeline entirely. The plugin's `resolveId`
   * returns this path so vitest's `_shouldExternalize` matches the
   * `node_modules/.../*.mjs` pattern and externalizes it.
   *
   * The sibling source map lives at `${file}.map` (rolldown's default
   * convention; V8 finds it via the `//# sourceMappingURL=` comment
   * rolldown appends).
   */
  file: string;
  /**
   * Per-specifier export info. The key is the bare specifier as the user
   * declared it (e.g. `@scope/pkg`, `@scope/pkg/sub`). The value is the
   * set of names that specifier exposes via the merged bundle.
   */
  subpaths: ReadonlyMap<string, SubpathInfo>;
  /**
   * Every source file rolldown consumed when building this bundle, plus
   * any project markers and `extraInputFiles` folded in by the handle.
   * Used by the watch hook to match file change events.
   */
  inputFiles: ReadonlySet<string>;
  /**
   * `true` if the bundle was reconstructed from the on-disk cache,
   * `false` if it was freshly built by rolldown. Distinguishes the
   * sub-millisecond cache-hit path from the cold-build path — useful
   * for metrics (separate histograms for "build duration" vs
   * "cache-hit latency") and for CI diagnostics.
   */
  fromCache: boolean;
}

/** Subscription callback type — fires when the handle's bundle is rebuilt. */
export type PrecookedBundleListener = (built: BuiltBundle) => void;

/**
 * Structured logger interface the handle uses to emit diagnostic events.
 * Pass via {@link DefinePrecookedBundlesOptions.logger}. All methods are
 * optional — only those a caller wants to receive need to be defined.
 *
 * Events are emitted at build start / build end / cache hit / cache miss
 * / watch fire / watcher start / watcher stop, with structured context
 * (bundle name, durations, file paths). Errors that occur outside of
 * `resolve()`'s rejection (watcher failures, listener throws, cache
 * write failures) flow through `error` rather than crashing the handle.
 *
 * When `PRECOOKED_DEBUG=1` is set in the environment AND no `logger`
 * is provided, the handle installs a default console.error-based
 * logger that prints every event. With `logger` set, the env var has
 * no effect — the caller's logger wins.
 */
export interface PrecookedLogger {
  debug?: ((message: string, context?: Record<string, unknown>) => void) | undefined;
  info?: ((message: string, context?: Record<string, unknown>) => void) | undefined;
  warn?: ((message: string, context?: Record<string, unknown>) => void) | undefined;
  error?: ((message: string, error: unknown, context?: Record<string, unknown>) => void) | undefined;
}

/**
 * Context passed to {@link DefinePrecookedBundlesOptions.onBundleBuilt}.
 */
export interface PrecookedBuildContext {
  /** Bundle name. */
  name: string;
  /** Wall-clock duration of the build (or cache-hit reconstruction) in ms. */
  durationMs: number;
  /** `true` if the bundle was served from the on-disk cache (no rolldown). */
  fromCache: boolean;
  /**
   * `true` if this build was triggered by a watch event (vs. the
   * initial resolve / explicit invalidate / etc.).
   */
  fromWatch: boolean;
}

/**
 * Context passed to {@link DefinePrecookedBundlesOptions.onBundleError}.
 */
export interface PrecookedErrorContext {
  /** Bundle name. */
  name: string;
  /** Wall-clock time spent before the failure, in ms. */
  durationMs: number;
  /** `true` if this attempt was triggered by a watch event. */
  fromWatch: boolean;
}

/**
 * `handle.invalidate()` predicate form — invalidate every bundle that
 * tracks the given file path (i.e. whose `inputFiles` set contains it).
 * Used by language-server / IDE integrations that know which file
 * changed and want to drop in-memory bundles in response.
 */
export interface InvalidateByFile {
  /** Absolute path. Relative paths are resolved against process.cwd(). */
  filePath: string;
}

/**
 * A set of precooked bundle definitions returned by `definePrecookedBundles`.
 *
 * The handle owns the build lifecycle: each bundle is built lazily and at
 * most once, even if the handle is referenced by multiple vite plugin
 * instances (e.g. multiple vitest workspace projects). This makes the
 * disk cache key stable and avoids duplicating work or memory across
 * projects that share bundles.
 */
export interface PrecookedBundlesHandle {
  /** Distinct identity object used by the plugin to look up state. */
  readonly id: symbol;
  /** Bundle definitions in declaration order. */
  readonly bundles: readonly PrecookedBundleConfig[];

  // ── Public API ────────────────────────────────────────────────────────

  /**
   * Resolved absolute path to the consumer project's root directory.
   * Either the value of {@link DefinePrecookedBundlesOptions.projectRoot}
   * if the user supplied it, or the auto-detected ancestor from
   * `fast-fs-hash.findProjectRootSync(process.cwd())`.
   *
   * This is the anchor for `cacheDir`, `extraInputFiles`,
   * `extraConfigFiles`, and `invalidate({ filePath })`. Exposed so
   * users can reason about resolution context (e.g. to log it for
   * debugging or to verify monorepo layouts).
   */
  readonly projectRoot: string;
  /**
   * Resolved absolute path to the directory where bundle artifacts
   * (`.fsh` fingerprint cache files, `.precook.mjs` bundles, and
   * sibling `.map` source maps) are written.
   *
   * Defaults to `<projectRoot>/node_modules/.precooked`. Can be
   * overridden via {@link DefinePrecookedBundlesOptions.cacheDir}.
   *
   * Exposed so users can add it to `.gitignore`, configure CI cache
   * keys, point cleanup scripts at it, or compute relative paths.
   */
  readonly cacheDir: string;

  /**
   * Drop in-memory bundle state so the next `resolve()` triggers a
   * fresh build. Three forms:
   *
   * - `invalidate()` — drop every bundle's in-memory state.
   * - `invalidate(name)` — drop the named bundle. Throws if the
   *   name doesn't match any declared bundle.
   * - `invalidate({ filePath })` — drop every bundle whose
   *   `inputFiles` includes the absolute path (relative paths are
   *   resolved against `process.cwd()`). Bundles that haven't been
   *   resolved yet are skipped. Useful for IDE / language-server
   *   integrations that know which file changed.
   *
   * None of these forms delete the on-disk cache; use
   * {@link invalidateDisk} for that, or `rm -rf <cacheDir>` for a
   * hard wipe.
   */
  invalidate(target?: string | InvalidateByFile): void;
  /**
   * Delete the on-disk cache artifacts for `name` (or every bundle
   * when called without arguments): the `.fsh` fingerprint file, the
   * `.precook.mjs` bundle, and its sibling `.map`. Idempotent —
   * missing files are silently skipped.
   *
   * Throws if `name` is provided but doesn't match any declared bundle.
   * Also calls {@link invalidate} for the same name(s) so the next
   * `resolve()` rebuilds from scratch.
   *
   * Returns the number of files actually removed (across all bundles
   * cleared).
   */
  invalidateDisk(name?: string): Promise<number>;
  /**
   * Eagerly build every declared bundle in parallel. Equivalent to
   * `Promise.all(handle.bundles.map(b => handle.resolve(b.name)))` but
   * with a documented intent — typically used in CI to pre-populate
   * the cache, or at server startup to amortize the first cold build
   * out of any user-visible latency.
   *
   * Returns the built bundles in declaration order. Rejects if any
   * bundle fails; the rest still get built (use the per-bundle
   * `onBundleError` callback if you want fail-soft semantics).
   */
  warmup(): Promise<readonly BuiltBundle[]>;

  /**
   * Tear down the handle: close any active file watchers and clear cached
   * state. Idempotent. After `dispose()` subsequent method calls are
   * no-ops (safe but not useful — typically the handle is unreferenced
   * and garbage-collected at this point).
   */
  dispose(): Promise<void>;

  /**
   * Async-disposable protocol. Delegates to {@link dispose}. Lets callers
   * use `await using handle = definePrecookedBundles([...])` for lexical
   * lifetime in environments that support it (Node 22+, TypeScript 5.2+).
   */
  [Symbol.asyncDispose](): Promise<void>;

  /**
   * Get or build the bundle named `name`. Returns the same Promise on
   * repeated calls until {@link invalidate} or a watch-triggered rebuild
   * replaces it. Throws if `name` doesn't match any declared bundle.
   */
  readonly resolve: (name: string) => Promise<BuiltBundle>;

  // ── Internal API (used by the precooked() vite plugin) ────────────────

  /**
   * @internal Subscribe to bundle-update events for `name`. The callback
   * fires after each rebuild. Returns an unsubscribe function. The first
   * subscription on a watch-enabled bundle starts a `@parcel/watcher`
   * subscription for that bundle's input files; the last unsubscribe
   * closes it.
   */
  readonly _subscribe: (name: string, listener: PrecookedBundleListener) => () => void;
  /** @internal List of bundle names in declaration order. */
  readonly _names: readonly string[];
  /**
   * @internal Declared specifier keys across all bundles, in declaration order.
   * Used to build the resolveId regex filter at plugin construction.
   */
  readonly _declaredKeys: readonly string[];
}
