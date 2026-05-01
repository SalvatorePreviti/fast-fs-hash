/// <reference types="node" />
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type ParcelWatcherNs from "@parcel/watcher";
import type { RolldownOptions } from "rolldown";
import type * as RolldownExperimentalNs from "rolldown/experimental";
import { expandSubpaths } from "./build-bundle.ts";
import { PRECOOK_BUNDLE_FILE_RE_TAIL, resolveWithCache } from "./cache.ts";
import { computeContextDigest } from "./fingerprint.ts";
import { loadFastFsHash, loadParcelWatcher, loadRolldownExperimental } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { generateProxyCode, parseVirtualId, proxyVirtualId, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { escapeRegex, isUnderNodeModules, realpathishDir, safeRealpath } from "./path-utils.ts";
import type { FilesSupplier, ProjectMarkers } from "./project-markers.ts";
import { resolveFilesSupplier, resolveProjectMarkers } from "./project-markers.ts";

/**
 * Shape returned by {@link precooked}. Declared structurally so consumers
 * don't need `vite` installed just to import this package — vite's
 * `Plugin` is a structural superset, so passing this value into
 * `defineConfig({ plugins: [precooked()] })` still type-checks for vite
 * users.
 */
export interface VitePluginPrecooked {
  name: string;
  enforce?: "pre" | "post" | undefined;
  config?: (userConfig: Record<string, unknown>) => Record<string, unknown> | undefined;
  configResolved?: () => void | Promise<void>;
  resolveId?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (source: string) => string | null | undefined;
  };
  load?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (id: string) => string | { code: string; map?: string | null | undefined } | null | undefined;
  };
  configureServer?: (server: {
    moduleGraph: {
      getModuleById(id: string): { id: string } | null | undefined;
      invalidateModule(mod: { id: string }): void;
    };
  }) => void;
  closeBundle?: () => void;
}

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
 * - `"auto"` / `"bundle"` — bundle every npm dep inline. The merged
 *   chunk is fully self-contained (no runtime `__require`s into
 *   `node_modules`), but can grow very large for packages with deep
 *   transitive trees (jsdom → 6 MB). Use when self-containment matters
 *   more than worker import time, or when the host environment doesn't
 *   have the deps installed.
 * - A callback — return a decision per id; falling through with
 *   `undefined` defers to the static fallback (default `"external"`).
 *   Callback may be async.
 */
export type TransitivePackagesOption = "auto" | "bundle" | "external" | TransitivePackagesResolver;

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
   * Subpath resolution. See {@link SubpathsOption}. Default `true`.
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
   * Directory where cached bundle files are written. Default
   * `node_modules/.vite/precooked/` relative to the current working
   * directory at handle construction.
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
}

/**
 * A set of precooked bundle definitions returned by {@link definePrecookedBundles}.
 *
 * The handle owns the build lifecycle: each bundle is built lazily and at
 * most once, even if the handle is referenced by multiple vite plugin
 * instances (e.g. multiple vitest workspace projects). This makes the
 * disk cache key stable and avoids duplicating work or memory across
 * projects that share bundles.
 */
/** Subscription callback type — fires when the handle's bundle is rebuilt. */
export type PrecookedBundleListener = (built: BuiltBundle) => void;

export interface PrecookedBundlesHandle {
  /** Distinct identity object used by the plugin to look up state. */
  readonly id: symbol;
  /** Bundle definitions in declaration order. */
  readonly bundles: readonly PrecookedBundleConfig[];

  // ── Public API ────────────────────────────────────────────────────────

  /**
   * Drop the in-memory bundle for `name` (or every bundle when called
   * without arguments) so the next access triggers a fresh build. Does
   * NOT delete the disk cache; for a hard wipe use `rm -rf <cacheDir>`.
   *
   * Throws if `name` is provided but doesn't match any declared bundle.
   */
  invalidate(name?: string): void;

  /**
   * Tear down the handle: close any active file watchers, clear all cached
   * state, and detach process-exit listeners. Idempotent. After `dispose()`
   * subsequent method calls are no-ops (safe but not useful — typically
   * the handle is unreferenced and garbage-collected at this point).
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
  /**
   * @internal Resolved cache directory where bundle artifacts (.mjs + .map)
   * and the .fsh fingerprint files live. Used by the plugin's `config`
   * hook to push a `server.deps.external` regex matching paths in this
   * directory, so the bundle files get externalized (workers `import()`
   * them natively) regardless of whether the directory is inside
   * `node_modules/` or somewhere else.
   */
  readonly _cacheDir: string;
}

export interface PrecookedOptions {
  /**
   * Bundles to make available in this project.
   *
   * Pass a handle from {@link definePrecookedBundles} to share builds
   * across projects (recommended for vitest workspaces). Or pass an
   * array directly for the single-project case — precooked will create
   * an internal handle scoped to this plugin instance.
   */
  bundles: PrecookedBundlesHandle | readonly PrecookedBundleConfig[];
  /**
   * If true, the worker-boot stack-trace remapper applies to **every**
   * externalized file with a Node-known source map, not just our
   * `.precook.mjs` artifacts. Useful when consuming third-party
   * packages that ship sibling `.map` files and you want
   * `error.stack` to show original source coords for those too.
   *
   * Default `false`. Slight per-error overhead — every stack frame is
   * checked against Node's source-map cache, not just our naming
   * pattern. Vitest's reporter-side remapping already handles the
   * user-visible failure output; flip this on only when something
   * else (snapshot tests, error-formatting libraries, log shippers)
   * reads `error.stack` directly and you want it pre-remapped.
   */
  remapAllSourceMaps?: boolean | undefined;
}

/**
 * Declare a stable set of precooked bundles. Returns a handle that can
 * be passed to one or more {@link precooked} plugin instances.
 *
 * Pure synchronous validation only — does not read package.json, does
 * not run the resolver, does not start any builds. All async work
 * (subpath enumeration, rolldown build) happens lazily inside the
 * handle's `resolve(name)` and is awaited by the plugin's
 * `configResolved` hook.
 */
export function definePrecookedBundles(
  bundles: readonly PrecookedBundleConfig[],
  options: DefinePrecookedBundlesOptions = {}
): PrecookedBundlesHandle {
  if (bundles.length === 0) {
    throw new Error("definePrecookedBundles: must declare at least one bundle");
  }
  const seen = new Set<string>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    if (seen.has(b.name)) {
      throw new Error(`definePrecookedBundles: duplicate bundle name "${b.name}"`);
    }
    seen.add(b.name);
    if (Object.keys(b.entries).length === 0) {
      throw new Error(`definePrecookedBundles: bundle "${b.name}" has no entries`);
    }
  }

  interface BundleState {
    cfg: PrecookedBundleConfig;
    /** Promise of the latest build. Replaced on rebuilds. */
    current: Promise<BuiltBundle>;
    /** The most recently resolved build, if any. */
    latest: BuiltBundle | undefined;
    /** Subscribers awaiting rebuild notifications. */
    listeners: Set<PrecookedBundleListener>;
    /** Active @parcel/watcher subscriptions (one per watched root directory). */
    subscriptions: ParcelWatcherNs.AsyncSubscription[];
    /** Scheduled debounced rebuild, if pending. */
    rebuildTimer: NodeJS.Timeout | undefined;
    /**
     * Linger timer scheduled when listener count drops to zero. Lets the
     * watcher survive brief handoffs (vite config reload, vitest workspace
     * project re-attach) so we don't tear down and immediately rebuild.
     */
    lingerTimer: NodeJS.Timeout | undefined;
  }

  const states = new Map<string, BundleState>();
  const byName = new Map(bundles.map((b) => [b.name, b] as const));
  const declaredKeys = bundles.flatMap((b) => Object.keys(b.entries));
  const cacheDir = options.cacheDir ?? join(process.cwd(), "node_modules/.vite/precooked");
  // Project-marker resolution (root package.json + tsconfig + extraConfigFiles)
  // is identical for every bundle in the handle, so memoize at handle scope:
  // one filesystem walk, one FileHashCache, one digest. Lazy — only kicks in
  // the first time a bundle needs to compute its fingerprint.
  let projectMarkersPromise: Promise<ProjectMarkers> | undefined;
  const getProjectMarkers = (): Promise<ProjectMarkers> => {
    if (!projectMarkersPromise) {
      projectMarkersPromise = resolveProjectMarkers(process.cwd(), cacheDir, options.extraConfigFiles);
    }
    return projectMarkersPromise;
  };
  // Precompute the handle-level fingerprint digest once; every bundle's
  // computeBundleFingerprint then only hashes its own per-bundle fields
  // plus these 16 bytes. Saves an N-way duplicate `JSON.stringify` of
  // env + global configurer + extraFingerprint + projectMarkers.digest.
  let contextDigestPromise: Promise<string> | undefined;
  const getContextDigest = (): Promise<string> => {
    if (!contextDigestPromise) {
      contextDigestPromise = getProjectMarkers().then((projectMarkers) =>
        computeContextDigest({
          globalConfigure: options.rolldown,
          globalExtraFingerprint: options.extraFingerprint,
          handleTransitivePackages: options.transitivePackages,
          projectMarkers,
        })
      );
    }
    return contextDigestPromise;
  };
  // Per-bundle memo for the user's extraInputFiles supplier. Resolved on
  // first need and cached for the lifetime of the handle so a callback is
  // never invoked twice for the same bundle.
  const extraInputsByName = new Map<string, Promise<readonly string[]>>();
  const getExtraInputFiles = (name: string, supplier: FilesSupplier | undefined): Promise<readonly string[]> => {
    let cached = extraInputsByName.get(name);
    if (!cached) {
      cached = resolveFilesSupplier(supplier, process.cwd());
      extraInputsByName.set(name, cached);
    }
    return cached;
  };
  let disposed = false;
  // Debounce file change → rebuild by ~30ms so a flurry of editor-save
  // events (atomic-write-then-rename, multi-file refactors) coalesces
  // into a single rebuild.
  const REBUILD_DEBOUNCE_MS = 30;
  // When the last subscriber leaves, keep the watcher alive for this long
  // before tearing it down. Bridges brief vite handoffs (config reload,
  // workspace project re-attach) so we don't tear down and rebuild the
  // watcher immediately when a new subscriber is about to arrive.
  const WATCHER_LINGER_MS = 200;

  // Resolver is lazily constructed inside `expandSubpaths` (which itself
  // is short-circuited when `subpaths` is off). We hold the
  // ResolverFactory **promise** at handle scope so a second bundle in
  // the same handle re-uses the same factory across builds.
  let resolverPromise: Promise<RolldownExperimentalNs.ResolverFactory> | undefined;
  const getResolverPromise = (): Promise<RolldownExperimentalNs.ResolverFactory> => {
    if (!resolverPromise) {
      resolverPromise = loadRolldownExperimental().then((m) => new m.ResolverFactory());
    }
    return resolverPromise;
  };

  const buildOnce = (cfg: PrecookedBundleConfig): Promise<BuiltBundle> => {
    return (async () => {
      // One package.json reader per build — its memo dies with the
      // build, so a watch-mode rebuild after the user edits a
      // `package.json` mid-session sees fresh content. Shared across
      // expandSubpaths (subpath enumeration) and the merge plugin
      // (CJS/JSON detection): same vendor `package.json`s, hit the
      // memo across both phases.
      const readNearestPackageJson = createPackageJsonReader();
      const expanded = await expandSubpaths(cfg, getResolverPromise, readNearestPackageJson);
      const [extraInputs, projectMarkers, contextDigest] = await Promise.all([
        getExtraInputFiles(expanded.name, expanded.extraInputFiles),
        getProjectMarkers(),
        getContextDigest(),
      ]);
      // `cache: false` skips the `.fsh` cache-hit check (always rebuilds)
      // but still needs a deterministic on-disk file path so workers can
      // `import()` the bundle. Both paths compute the file path the same
      // way (`<cacheDir>/<name>.<fp>.mjs`) — the only difference is
      // whether the FileHashCache is consulted.
      const built = await resolveWithCache(expanded, {
        cacheDir,
        skipCacheCheck: expanded.cache === false,
        globalConfigure: options.rolldown,
        handleTransitivePackages: options.transitivePackages,
        extraInputs,
        projectMarkers,
        contextDigest,
        readNearestPackageJson,
      });
      // Fold extraInputFiles + project-marker files into the built bundle's
      // watched-input set so the watcher's match-against-events filter sees
      // them. Disk-cache fingerprint already reflects them.
      if (extraInputs.length > 0 || projectMarkers.files.length > 0) {
        const merged = new Set(built.inputFiles);
        for (const f of extraInputs) {
          merged.add(f);
        }
        for (const f of projectMarkers.files) {
          merged.add(f);
        }
        return { ...built, inputFiles: merged };
      }
      return built;
    })();
  };

  const ensureState = (name: string): BundleState => {
    const existing = states.get(name);
    if (existing) {
      return existing;
    }
    const cfg = byName.get(name);
    if (!cfg) {
      throw new Error(`precooked: unknown bundle "${name}" in handle`);
    }
    const initial = buildOnce(cfg);
    const st: BundleState = {
      cfg,
      current: initial,
      latest: undefined,
      listeners: new Set(),
      subscriptions: [],
      rebuildTimer: undefined,
      lingerTimer: undefined,
    };
    states.set(name, st);
    initial
      .then((built) => {
        if (states.get(name) === st) {
          st.latest = built;
        }
      })
      .catch(() => {
        // Errors surface to whoever awaits `current`. Watcher path
        // can recover on a subsequent successful rebuild.
      });
    return st;
  };

  /** Walk up `inputFiles` to find common-root directories to subscribe to. */
  const watchRootsFor = async (inputFiles: ReadonlySet<string>): Promise<string[]> => {
    if (inputFiles.size === 0) {
      return [];
    }
    // Group files by their package root (heuristic: nearest `node_modules` or
    // the file's directory if none). Subscribing to a single common ancestor
    // per group keeps the watcher count small while still picking up edits.
    // For our use case (precooked deps from node_modules), the common root
    // is typically the project's node_modules directory.
    const { findCommonRootPath } = await loadFastFsHash();
    const root = findCommonRootPath([...inputFiles]);
    return root ? [root] : [];
  };

  const startWatching = async (st: BundleState, name: string): Promise<void> => {
    if (resolveWatchSetting(st.cfg) === false || disposed || st.subscriptions.length > 0) {
      return;
    }
    // Need a built bundle to know which files to watch.
    let built: BuiltBundle;
    try {
      built = await st.current;
    } catch {
      return; // build failed; nothing to watch yet
    }
    if (disposed || st.subscriptions.length > 0 || st.listeners.size === 0) {
      return; // disposed, already watching, or no subscribers left
    }

    const inputFiles = built.inputFiles;
    const roots = await watchRootsFor(inputFiles);

    const onEvents: ParcelWatcherNs.SubscribeCallback = (err, events) => {
      if (err || disposed) {
        return;
      }
      // Filter to events whose path is in our input set.
      let touched = false;
      for (const ev of events) {
        if (inputFiles.has(ev.path)) {
          touched = true;
          break;
        }
      }
      if (!touched) {
        return;
      }
      // Debounced rebuild: drop the cached promise, kick a fresh build,
      // notify listeners with the result.
      if (st.rebuildTimer) {
        clearTimeout(st.rebuildTimer);
      }
      st.rebuildTimer = setTimeout(() => {
        st.rebuildTimer = undefined;
        if (disposed || states.get(name) !== st) {
          return;
        }
        const next = buildOnce(st.cfg);
        st.current = next;
        next
          .then(async (nextBuilt) => {
            if (disposed || states.get(name) !== st) {
              return;
            }
            st.latest = nextBuilt;
            for (const cb of st.listeners) {
              try {
                cb(nextBuilt);
              } catch {
                /* listener errors must not break the watcher */
              }
            }
            // The new bundle's inputFiles set may differ. Re-subscribe
            // if so (parcel/watcher doesn't support adding files to an
            // existing subscription; we replace the subscription).
            const nextRoots = (await watchRootsFor(nextBuilt.inputFiles)).join("|");
            const currentRoots = roots.join("|");
            if (nextRoots !== currentRoots) {
              void resubscribe(st, name);
            }
          })
          .catch(() => {
            // Build failure on rebuild: keep serving the previous bundle;
            // the next change event will retry.
          });
      }, REBUILD_DEBOUNCE_MS);
    };

    try {
      const watcher = await loadParcelWatcher();
      if (disposed || st.subscriptions.length > 0 || st.listeners.size === 0) {
        // Race: state changed while we were dynamic-importing. Bail out before
        // creating native subscriptions we'd just have to tear down.
        return;
      }
      const subs = await Promise.all(roots.map((root) => watcher.subscribe(root, onEvents)));
      if (disposed || st.listeners.size === 0) {
        // Race: disposed or unsubscribed while subscribing. Tear down what we created.
        await Promise.all(subs.map((s) => s.unsubscribe().catch(() => undefined)));
        return;
      }
      st.subscriptions.push(...subs);
    } catch {
      // Watcher failed to start; bundle stays usable, just no live updates.
    }
  };

  const stopWatching = async (st: BundleState): Promise<void> => {
    if (st.rebuildTimer) {
      clearTimeout(st.rebuildTimer);
      st.rebuildTimer = undefined;
    }
    const subs = st.subscriptions;
    st.subscriptions = [];
    await Promise.all(subs.map((s) => s.unsubscribe().catch(() => undefined)));
  };

  const resubscribe = async (st: BundleState, name: string): Promise<void> => {
    await stopWatching(st);
    if (disposed || st.listeners.size === 0) {
      return;
    }
    await startWatching(st, name);
  };

  const handle: PrecookedBundlesHandle = {
    id: Symbol("PrecookedBundlesHandle"),
    bundles,
    _names: bundles.map((b) => b.name),
    _declaredKeys: declaredKeys,
    _cacheDir: cacheDir,

    invalidate(name?: string): void {
      if (disposed) {
        return;
      }
      if (name === undefined) {
        for (const n of [...states.keys()]) {
          handle.invalidate(n);
        }
        return;
      }
      const st = states.get(name);
      if (!st) {
        if (!byName.has(name)) {
          throw new Error(`precooked: unknown bundle "${name}" in handle`);
        }
        return; // never resolved yet — nothing to drop
      }
      if (st.lingerTimer) {
        clearTimeout(st.lingerTimer);
        st.lingerTimer = undefined;
      }
      void stopWatching(st);
      states.delete(name);
    },

    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      const tasks: Array<Promise<void>> = [];
      for (const st of states.values()) {
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
          st.lingerTimer = undefined;
        }
        st.listeners.clear();
        tasks.push(stopWatching(st));
      }
      await Promise.all(tasks);
      states.clear();
    },

    async [Symbol.asyncDispose](): Promise<void> {
      await handle.dispose();
    },

    resolve(name: string): Promise<BuiltBundle> {
      if (disposed) {
        return Promise.reject(new Error("precooked: handle has been disposed"));
      }
      return ensureState(name).current;
    },

    _subscribe(name: string, listener: PrecookedBundleListener): () => void {
      if (disposed) {
        return () => undefined;
      }
      const st = ensureState(name);
      // A new subscriber arrived during the linger grace period — keep the
      // existing watcher alive instead of tearing it down.
      if (st.lingerTimer) {
        clearTimeout(st.lingerTimer);
        st.lingerTimer = undefined;
      }
      st.listeners.add(listener);
      // First subscriber on a watch-enabled bundle starts the watcher.
      if (st.listeners.size === 1 && st.subscriptions.length === 0) {
        void startWatching(st, name);
      }
      return () => {
        if (!st.listeners.delete(listener) || st.listeners.size > 0) {
          return;
        }
        // Defer the actual close: a new subscriber may arrive within the
        // grace window (vite config reload, workspace project re-attach).
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
        }
        st.lingerTimer = setTimeout(() => {
          st.lingerTimer = undefined;
          if (!disposed && st.listeners.size === 0) {
            void stopWatching(st);
          }
        }, WATCHER_LINGER_MS);
        // Don't keep the event loop alive just for the linger timer.
        st.lingerTimer.unref?.();
      };
    },
  };

  return handle;
}

export function precooked(options: PrecookedOptions): VitePluginPrecooked {
  const handle = isHandle(options.bundles) ? options.bundles : definePrecookedBundles(options.bundles);

  // Per-plugin-instance resolution state. Built during configResolved
  // by awaiting the handle's bundles. The handle dedupes the actual builds.
  const resolutionByName = new Map<string, BuiltBundle>();
  const specifierToBundle = new Map<string, string>();

  // Loose filter: matches any specifier whose head segment matches a
  // declared key, plus our own proxy virtual ids. Skips the universe
  // of unrelated imports cheaply in rust; precision within our scope
  // is the handler's job.
  const keysAlt = handle._declaredKeys.map(escapeRegex).join("|");
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*)?|virtual:precook:)`)
      : /^virtual:precook:/;

  // Detach functions for handle subscriptions. Populated by configureServer
  // and called from closeBundle to release watcher state cleanly.
  const unsubscribers: Array<() => void> = [];

  // Match our bundle artifacts so vitest externalizes them — workers
  // `import()` the file natively, skipping vite's SSR transform.
  // Anchor on the realpath'd cacheDir (handles macOS's `/tmp` →
  // `/private/tmp` symlink); the `.precook.mjs` tail keeps the regex
  // tight so unrelated `.mjs` files in the same dir aren't snagged.
  const externalRe = new RegExp(
    `^${escapeRegex(realpathishDir(handle._cacheDir))}[\\\\/][^\\\\/]+${PRECOOK_BUNDLE_FILE_RE_TAIL}`
  );

  // Wires Error.prepareStackTrace remap; see ./setup-source-maps.mjs for the mechanism.
  const setupFile = fileURLToPath(new URL("./setup-source-maps.mjs", import.meta.url));
  const remapAllSourceMaps = options.remapAllSourceMaps === true;

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(): Record<string, unknown> {
      // Worker processes inherit `process.env` from the parent, so
      // setting it here lets the setup file read the option without
      // a separate IPC channel. Setting `"1"` only when opted in
      // keeps the env free of unset noise for the default case.
      if (remapAllSourceMaps) {
        process.env.PRECOOKED_REMAP_ALL = "1";
      }
      return {
        test: {
          setupFiles: [setupFile],
          server: {
            deps: {
              external: [externalRe],
            },
          },
        },
      };
    },

    async configResolved() {
      for (const name of handle._names) {
        const built = await handle.resolve(name);
        resolutionByName.set(name, built);
        built.subpaths.forEach((_info, specifier) => {
          specifierToBundle.set(specifier, name);
        });
      }
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      handler(source) {
        if (source.startsWith(VIRTUAL_PREFIX)) {
          return source;
        }
        const bundleName = specifierToBundle.get(source);
        return bundleName === undefined ? null : proxyVirtualId(bundleName, source);
      },
    },

    load: {
      filter: { id: /^virtual:precook:/ },
      handler(id) {
        // The proxy's code does
        // `export { slot_x as x, ... } from "<abs-bundle-file>"` —
        // vitest's `_shouldExternalize` matches the bundle path via
        // the regex our `config` hook pushed into
        // `server.deps.external`, so workers `import()` the bundle
        // natively (skipping vite's SSR transform pipeline entirely).
        const parsed = parseVirtualId(id);
        if (!parsed) {
          return null;
        }
        const built = resolutionByName.get(parsed.bundleName);
        if (!built) {
          return null;
        }
        const sub = built.subpaths.get(parsed.specifier);
        if (!sub) {
          return null;
        }
        return generateProxyCode(built.file, sub);
      },
    },

    /**
     * Subscribe to handle-level rebuild events for each bundle. The
     * handle owns one watcher per bundle (regardless of how many vite
     * dev servers reference it), so all subscribers get notified once
     * per file change. Each plugin instance updates ITS own
     * resolutionByName map and invalidates ITS own server's module
     * graph for the bundle's virtual ids.
     */
    configureServer(server: Parameters<NonNullable<VitePluginPrecooked["configureServer"]>>[0]) {
      for (const name of handle._names) {
        const unsubscribe = handle._subscribe(name, (built) => {
          resolutionByName.set(name, built);
          // After a rebuild the bundle file's fingerprint suffix changes,
          // so the proxy modules' `export ... from "<abs-path>"` need to
          // re-run their load step to pick up the new path. Invalidate
          // every per-specifier proxy this server has loaded; vite
          // re-imports them on next consumer request.
          const graph = server.moduleGraph;
          built.subpaths.forEach((_info, specifier) => {
            const mod = graph.getModuleById(proxyVirtualId(name, specifier));
            if (mod) {
              graph.invalidateModule(mod);
            }
          });
        });
        unsubscribers.push(unsubscribe);
      }
    },

    /**
     * Detach our handle subscriptions when the dev server / build closes.
     * Idempotent — surviving multiple `closeBundle` calls is harmless.
     */
    closeBundle() {
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
      unsubscribers.length = 0;
    },
  };
}

function isHandle(x: PrecookedOptions["bundles"]): x is PrecookedBundlesHandle {
  return !Array.isArray(x) && typeof x === "object" && x !== null && "id" in x && typeof x.id === "symbol";
}

/**
 * Decide whether a bundle's watcher should run. Explicit `cfg.watch` wins;
 * when omitted, every entry's realpath is checked — if all entries live
 * inside `node_modules`, default to `false` (vendor packages don't change
 * during a session). If any entry is outside `node_modules` (a workspace
 * package, a generated source dir), default to `true`.
 */
function resolveWatchSetting(cfg: PrecookedBundleConfig): boolean {
  if (cfg.watch !== undefined) {
    return cfg.watch;
  }
  const entries = cfg.entries;
  const keys = Object.keys(entries);
  for (let i = 0, len = keys.length; i < len; ++i) {
    if (!isUnderNodeModules(safeRealpath(entries[keys[i] as string] as string))) {
      return true;
    }
  }
  return false;
}
