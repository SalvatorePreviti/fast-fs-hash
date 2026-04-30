/// <reference types="node" />
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import type ParcelWatcherNs from "@parcel/watcher";
import type { RolldownOptions } from "rolldown";
import type * as RolldownExperimentalNs from "rolldown/experimental";
import { buildIntrinsicsBanner, buildIntrinsicsRuntime, INTRINSICS_DEFINE } from "./intrinsics.ts";
import { loadFastFsHash, loadParcelWatcher, loadRolldown, loadRolldownExperimental } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { buildMergePlugin, generateProxyCode, parseVirtualId, proxyVirtualId, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { readNearestPackageJson } from "./package-json.ts";
import {
  escapeRegex,
  INTRINSICS_FILE_RE,
  isCjsSource,
  isUnderNodeModules,
  realpathishDir,
  safeRealpath,
} from "./path-utils.ts";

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
 * Bumped when the on-disk cache format changes. Forces all caches to
 * regenerate when this differs.
 */
const CACHE_VERSION = 7;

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
 * - `string[]`: hashed in order (encoding is array-stable).
 * - `Record<string,string>`: hashed with sorted keys (key order doesn't matter).
 */
export type ExtraFingerprint = string | readonly string[] | Record<string, string>;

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
   * Optional opaque salt mixed into the cache key. Use when a custom rolldown
   * configurer changes behavior in a way that depends on values the plugin
   * cannot see (e.g. environment variables). Different salts → different
   * cache entries.
   */
  cacheKey?: string | undefined;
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
 * Distinctive infix sitting before the extension on every artifact:
 *   `<bundle>.<fp10>.precook.mjs`
 *   `<bundle>.<fp10>.precook.mjs.map`
 * Lets us push a tight `server.deps.external` regex that matches only
 * our bundles (not unrelated `.mjs` files in the same cacheDir).
 */
const PRECOOK_INFIX = "precook";

/**
 * Regex tail matching the `.<fp10>.precook.mjs` portion of a bundle
 * artifact filename. Combined with the realpath'd cacheDir prefix
 * into the externalize regex; the same shape is also re-declared in
 * `setup-source-maps.mjs` for the runtime stack-trace remap (a couple
 * of duplicated bytes are cheaper than a shared module across the
 * TS/JS boundary).
 */
const PRECOOK_BUNDLE_FILE_RE_TAIL = `\\.[0-9a-f]{10}\\.${PRECOOK_INFIX}\\.mjs$`;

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
      const expanded = await expandSubpaths(cfg, getResolverPromise);
      const [extraInputs, projectMarkers] = await Promise.all([
        getExtraInputFiles(expanded.name, expanded.extraInputFiles),
        getProjectMarkers(),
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
        globalExtraFingerprint: options.extraFingerprint,
        handleTransitivePackages: options.transitivePackages,
        extraInputs,
        projectMarkers,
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
        for (const specifier of built.subpaths.keys()) {
          specifierToBundle.set(specifier, name);
        }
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
        if (!parsed || parsed.kind !== "proxy") {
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
          for (const specifier of built.subpaths.keys()) {
            const mod = graph.getModuleById(proxyVirtualId(name, specifier));
            if (mod) {
              graph.invalidateModule(mod);
            }
          }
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
 * For each entry, walk to its package.json, enumerate the keys of its
 * `exports` field, and (subject to the bundle's `subpaths` option) add
 * additional specifier→entryPath pairs for every declared subpath.
 *
 * Resolution of each subpath to its on-disk file is delegated to rolldown's
 * `ResolverFactory`, which honors `exports` conditions, `imports` maps,
 * symlinks, and the rest of the Node resolution algorithm. We only read
 * `package.json` to enumerate the *keys* of `exports` — the resolver tells
 * us where each one points.
 *
 * Returns a new bundle config with the expanded entries map. The original
 * caller-provided entries always take precedence over discovered ones.
 */
async function expandSubpaths(
  config: PrecookedBundleConfig,
  getResolver: () => Promise<RolldownExperimentalNs.ResolverFactory>
): Promise<PrecookedBundleConfig> {
  const subpathsOpt: SubpathsOption = config.subpaths ?? false;
  if (subpathsOpt === false) {
    return config;
  }

  // Subpaths are on for this bundle — resolver is needed.
  const resolver = await getResolver();
  const allowList = Array.isArray(subpathsOpt) ? new Set(subpathsOpt) : null;
  const expanded: Record<string, string> = { ...config.entries };
  const tasks: Array<Promise<void>> = [];

  const entries = config.entries;
  const specifiers = Object.keys(entries);
  for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
    const specifier = specifiers[i] as string;
    const entryPath = entries[specifier] as string;
    const pkg = readNearestPackageJson(entryPath);
    if (!pkg || typeof pkg.json.exports !== "object" || pkg.json.exports === null) {
      continue;
    }
    const exportsField = pkg.json.exports as Record<string, unknown>;
    const exportKeys = Object.keys(exportsField);
    for (let j = 0, kLen = exportKeys.length; j < kLen; ++j) {
      const exportKey = exportKeys[j] as string;
      if (exportKey === "." || exportKey.charCodeAt(0) !== 46 || exportKey.charCodeAt(1) !== 47) {
        // Not "./..."  (46 = '.', 47 = '/').
        continue;
      }
      const subpathSuffix = exportKey.slice(2);
      if (allowList && !allowList.has(subpathSuffix)) {
        continue;
      }
      const subSpecifier = `${specifier}/${subpathSuffix}`;
      if (subSpecifier in expanded) {
        // Caller-provided entry wins.
        continue;
      }
      tasks.push(
        resolver.async(pkg.dir, subSpecifier).then((result) => {
          if (!result.error && result.path) {
            expanded[subSpecifier] = result.path;
          }
        })
      );
    }
  }

  await Promise.all(tasks);
  return { ...config, entries: expanded };
}

/**
 * The intrinsics plugin: rewrites `__dirname`, `__filename`, and
 * `import.meta.*` per-source-file so each module sees its original
 * on-disk path. See `intrinsics.ts` for the full design.
 */
function buildIntrinsicsPlugin() {
  return {
    name: "vite-plugin-precooked:intrinsics",
    transform: {
      filter: { id: INTRINSICS_FILE_RE },
      handler(code: string, id: string): { code: string; map: null } | null {
        const banner = buildIntrinsicsBanner(code, id, isCjsSource(id, undefined));
        return banner !== null ? { code: banner + code, map: null } : null;
      },
    },
    intro: () => buildIntrinsicsRuntime({ isCjsOutput: false, platform: "node" }),
  };
}

/**
 * Resolve a {@link TransitivePackagesOption} static value to a concrete
 * decision. Callbacks are NOT consulted here — they're called separately
 * (async-capable) by the externals plugin. Default (undefined / function /
 * "external") → external; only the explicit "auto"/"bundle" strings flip
 * to bundle-inline.
 */
function staticTransitiveDecision(opt: TransitivePackagesOption | undefined): TransitivePackagesDecision {
  if (opt === "auto" || opt === "bundle") {
    return "bundle";
  }
  return "external";
}

/**
 * Build the externals-decision plugin. Async-capable so user-provided
 * {@link TransitivePackagesResolver} callbacks can be async. Decision
 * precedence (high → low):
 *
 *   1. Always-internal: relative / absolute / virtual ids and the user's
 *      declared bundle entries.
 *   2. Always-external: `node:*` built-ins.
 *   3. Per-bundle `transitivePackages` callback if present.
 *   4. Handle-level `transitivePackages` callback if present.
 *   5. Per-bundle static value, else handle-level static value, else
 *      `"external"` (the default).
 */
/** Subset of rolldown's PluginContext we use inside `resolveId`. */
interface ResolveIdCtx {
  resolve(source: string, importer?: string, options?: { skipSelf?: boolean }): Promise<{ id: string } | null>;
}

function buildExternalsPlugin(opts: {
  internalSpecifiers: ReadonlySet<string>;
  perBundle: TransitivePackagesOption | undefined;
  handleLevel: TransitivePackagesOption | undefined;
}) {
  const { internalSpecifiers, perBundle, handleLevel } = opts;

  /**
   * Externalize a bare specifier while preserving the **importer's**
   * resolution context.
   *
   * Returning `{ id: "whatwg-mimetype", external: true }` would emit
   * `__require("whatwg-mimetype")` in the bundle — which is anchored at
   * the bundle file's location and could resolve to a *different copy*
   * than what the source code intended (e.g. jsdom ships its own nested
   * `whatwg-mimetype@5`; a top-level `@3` would shadow it from the
   * bundle's path).
   *
   * Instead we resolve the specifier NOW, against the importer's source
   * directory, and emit a runtime `__require("/abs/path/...")`. Node's
   * `createRequire` resolves absolute paths trivially regardless of the
   * caller location, so we get the exact version the source code expects.
   *
   * Falls back to the bare specifier if resolution fails (the runtime
   * loader will surface a clear MODULE_NOT_FOUND error).
   */
  async function externalizePreservingResolution(
    ctx: ResolveIdCtx,
    source: string,
    importer: string | undefined
  ): Promise<{ id: string; external: true }> {
    if (importer) {
      const resolved = await ctx.resolve(source, importer, { skipSelf: true });
      if (
        resolved &&
        typeof resolved.id === "string" &&
        (resolved.id.startsWith("/") || /^[A-Za-z]:[\\/]/.test(resolved.id))
      ) {
        return { id: resolved.id, external: true };
      }
    }
    return { id: source, external: true };
  }

  return {
    name: "vite-plugin-precooked:externals",
    resolveId: {
      // Exclude in rust the ids that always fall through to default
      // resolution: relative paths (`./`, `../`), absolute paths (`/`),
      // and virtual ids (`\0...`). Bare specifiers + `node:*` reach our
      // handler. This avoids a JS round-trip for every internal source
      // file rolldown encounters while traversing the dep graph.
      filter: { id: { exclude: /^[./\0]/ } },
      async handler(this: ResolveIdCtx, source: string, importer: string | undefined) {
        // The user's declared bundle entries are internal even when bare.
        if (internalSpecifiers.has(source)) {
          return null;
        }
        // Node built-ins are always external (no resolution needed).
        if (source.startsWith("node:")) {
          return { id: source, external: true };
        }

        // Per-bundle callback wins; then handle-level callback.
        for (const opt of [perBundle, handleLevel]) {
          if (typeof opt === "function") {
            const decision = await opt(source, importer);
            if (decision === "external") {
              return externalizePreservingResolution(this, source, importer);
            }
            if (decision === "bundle") {
              return null;
            }
          }
        }

        // Static fallback (per-bundle then handle-level).
        const staticDecision = staticTransitiveDecision(perBundle ?? handleLevel);
        if (staticDecision === "external") {
          return externalizePreservingResolution(this, source, importer);
        }
        return null;
      },
    },
  };
}

interface BuildBundleOptions {
  globalConfigure: RolldownConfigure | undefined;
  /** Handle-level transitive-packages default; per-bundle wins when both are set. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /**
   * Absolute path where the merged bundle file is written. The sibling
   * `${file}.map` is written alongside it (rolldown's default convention).
   * Workers `import()` this path directly (vitest externalizes any
   * `.mjs` under `node_modules/`), bypassing the SSR transform pipeline.
   */
  file: string;
}

async function buildBundle(config: PrecookedBundleConfig, opts: BuildBundleOptions): Promise<BuiltBundle> {
  const { globalConfigure, handleTransitivePackages, file } = opts;
  // Build a single rolldown bundle whose only input is a virtual module
  // that re-exports from every declared entry. Output is one merged chunk
  // containing all sources. Per-specifier proxies (generated lazily by the
  // vite plugin's load hook) re-export only the names each specifier owns.
  const specifiers = Object.keys(config.entries);
  const internalSpecifiers = new Set<string>(specifiers);
  const mergedInputId = `\0precooked-merged:${config.name}`;
  // Multiple specifiers pointing at the same entry path share an index.
  const uniqueEntryPaths: string[] = [];
  const entryIndexByPath = new Map<string, number>();
  for (let i = 0; i < specifiers.length; i++) {
    const entryPath = config.entries[specifiers[i] as string] as string;
    if (!entryIndexByPath.has(entryPath)) {
      entryIndexByPath.set(entryPath, uniqueEntryPaths.length);
      uniqueEntryPaths.push(entryPath);
    }
  }

  const subpathInfo = new Map<string, SubpathInfo>();
  const preservePaths = config.preservePaths !== false;

  const mergePlugin = buildMergePlugin({
    entries: config.entries,
    mergedInputId,
    uniqueEntryPaths,
    entryIndexByPath,
    subpathInfo,
  });

  const externalsPlugin = buildExternalsPlugin({
    internalSpecifiers,
    perBundle: config.transitivePackages,
    handleLevel: handleTransitivePackages,
  });

  const plugins: RolldownOptions["plugins"] = preservePaths
    ? [mergePlugin, externalsPlugin, buildIntrinsicsPlugin()]
    : [mergePlugin, externalsPlugin];

  const defaults: RolldownOptions = {
    input: mergedInputId,
    platform: "node",
    logLevel: "warn",
    plugins,
    output: {
      format: "esm",
      // Emit a sibling `<bundle>.<fp>.precook.mjs.map`. Workers that
      // load the bundle via Node's native ESM loader find it through
      // the `//# sourceMappingURL=` comment rolldown appends.
      sourcemap: true,
      // Drop `sourcesContent` from the map. Position remap (file:line:col
      // in stack frames) only needs `mappings`; vitest's code-frame
      // display reads original source content from disk via
      // `readFileSync(frame.file)`. For jsdom-class bundles this halves
      // the map size with no behavioral cost.
      sourcemapExcludeSources: true,
      // ESM live bindings across chunks are unnecessary — we emit one
      // merged chunk per bundle. Disabling lets rolldown emit more
      // compact re-export forms.
      externalLiveBindings: false,
      // Full minify (DCE + simplifications + mangle + whitespace
      // removal) with **function and class names preserved**. The
      // mangler still shortens locals (huge size win on jsdom-class
      // bundles), but `error.stack` keeps showing the original
      // function/class names — debugging a thrown error doesn't
      // require source maps just to read the frame name. Override
      // via the `rolldown` configurer to disable or tighten further.
      minify: {
        compress: { keepNames: { function: true, class: true } },
        mangle: { keepNames: { function: true, class: true } },
        codegen: { removeWhitespace: true },
      },
    },
  };
  if (preservePaths) {
    defaults.transform = { define: { ...INTRINSICS_DEFINE } };
  }

  let resolved = defaults;
  if (globalConfigure) {
    resolved = globalConfigure(resolved);
  }
  if (config.rolldown) {
    resolved = config.rolldown(resolved);
  }

  const { output: outputOptions, ...inputOptions } = resolved;
  if (Array.isArray(outputOptions)) {
    throw new Error(
      `vite-plugin-precooked: bundle "${config.name}" must return a single OutputOptions object, not an array`
    );
  }

  // Pin rolldown's output to <dir>/<basename>: we want the bundle file
  // at exactly `file` so the plugin can return that abs path from
  // `resolveId` and Node imports it directly. The sibling map is named
  // `<basename>.map` by rolldown's default — V8 finds it via the
  // `//# sourceMappingURL=<basename>.map` comment rolldown appends.
  const outputDir = dirname(file);
  const baseName = basename(file);
  const finalOutputOptions = {
    ...outputOptions,
    dir: outputDir,
    entryFileNames: baseName,
  };

  const { rolldown } = await loadRolldown();
  const bundle = await rolldown(inputOptions);
  // `bundle.write()` emits the entry chunk + its source map to disk
  // directly. We still need the returned `output` to read the entry
  // chunk's `moduleIds` for the watcher's input-file set.
  const { output } = await bundle.write(finalOutputOptions);
  await bundle.close();

  const entryChunk = findEntryChunk(output);
  if (!entryChunk) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk`);
  }
  backfillSubpathInfo(specifiers, config.entries, entryIndexByPath, subpathInfo);

  // Capture every real source file rolldown consumed (skipping the
  // synthetic merged virtual id) so the watch hook can match changed
  // files against the bundle's input set.
  const inputFiles = new Set<string>();
  const ids = entryChunk.moduleIds;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i] as string;
    if (id.charCodeAt(0) !== 0) {
      inputFiles.add(id);
    }
  }

  return {
    name: config.name,
    file,
    subpaths: subpathInfo,
    inputFiles,
  };
}

/**
 * Find the single emitted entry chunk in rolldown's output. With one input
 * we expect exactly one entry chunk; if a custom configurer added more
 * inputs we take the first entry chunk seen.
 */
function findEntryChunk(
  output: ReadonlyArray<{ type: string; isEntry?: boolean; moduleIds?: string[] }>
): { moduleIds: readonly string[] } | undefined {
  for (let i = 0; i < output.length; i++) {
    const item = output[i] as (typeof output)[number];
    if (item.type === "chunk" && item.isEntry) {
      return { moduleIds: item.moduleIds ?? [] };
    }
  }
  return undefined;
}

/**
 * Make sure every declared specifier has an entry in `subpathInfo` even if
 * the merge plugin's buildEnd didn't see its module (defensive — covers
 * user-supplied rolldown configurers that bypass the merge plugin).
 */
function backfillSubpathInfo(
  specifiers: readonly string[],
  entries: Readonly<Record<string, string>>,
  entryIndexByPath: ReadonlyMap<string, number>,
  subpathInfo: Map<string, SubpathInfo>
): void {
  for (let i = 0; i < specifiers.length; i++) {
    const specifier = specifiers[i] as string;
    if (subpathInfo.has(specifier)) {
      continue;
    }
    const entryPath = entries[specifier];
    const entryIndex = (entryPath !== undefined ? entryIndexByPath.get(entryPath) : undefined) ?? 0;
    subpathInfo.set(specifier, { exports: [], entryIndex, hasDefault: false, wildcards: false });
  }
}

/**
 * Shape of the small JSON metadata blob stored in the `.fsh` cache.
 *
 * The bundle's code + source map live on disk as the
 * `<bundle>.<fp>.precook.mjs` and `<bundle>.<fp>.precook.mjs.map` files
 * written by rolldown — they don't appear here. Only the per-specifier
 * exports table (small) and the input-files list (used by the watcher
 * after a cache hit so we don't have to rebuild just to learn what
 * to watch).
 */
interface CacheManifestMeta {
  name: string;
  subpaths: Record<
    string,
    {
      exports: ReadonlyArray<{ name: string; slot: string }>;
      entryIndex: number;
      hasDefault: boolean;
      wildcards: boolean;
    }
  >;
  inputFiles: readonly string[];
}

/**
 * Memoize `Function.prototype.toString()` per function identity. User
 * configurers and resolver callbacks can be multi-kilobyte closures,
 * and we call `.toString()` once per build × N bundles. Cache by ref
 * so a shared global configurer pays the toString cost once.
 */
const _fnToStringCache = new WeakMap<(...args: never[]) => unknown, string>();
function fnToString(fn: ((...args: never[]) => unknown) | undefined): string | null {
  if (!fn) {
    return null;
  }
  let s = _fnToStringCache.get(fn);
  if (s === undefined) {
    s = fn.toString();
    _fnToStringCache.set(fn, s);
  }
  return s;
}

/**
 * Compute the 16-byte fingerprint that identifies a bundle's *configuration*
 * (vs. its source files, which FileHashCache tracks separately). Different
 * subpaths/cacheKey/configurer values produce different fingerprints; the
 * FileHashCache rejects stale entries cheaply on open() before doing any
 * file work.
 */
async function computeBundleFingerprint(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<Uint8Array> {
  const [{ digestString, toRelativePath }, { VERSION: ROLLDOWN_VERSION }] = await Promise.all([
    loadFastFsHash(),
    loadRolldown(),
  ]);
  // Project-relative storage so the fingerprint survives project
  // relocations. Paths outside the project root fall back to absolute
  // (rare; degenerate but stable within one machine). We can't use
  // `normalizeFilePaths` here — it silently drops outside-root paths,
  // which would let an extraInputs change escape the fingerprint.
  const projectRoot = ctx.projectMarkers.projectRoot;
  const relPath = (p: string): string => toRelativePath(projectRoot, p) ?? p;
  const entries = config.entries;
  const entryKeys = Object.keys(entries).sort();
  const portableEntries: Array<[string, string]> = new Array(entryKeys.length);
  for (let i = 0, len = entryKeys.length; i < len; ++i) {
    const k = entryKeys[i] as string;
    portableEntries[i] = [k, relPath(entries[k] as string)];
  }
  const portableExtraInputs = new Array<string>(ctx.extraInputs.length);
  for (let i = 0, len = ctx.extraInputs.length; i < len; ++i) {
    portableExtraInputs[i] = relPath(ctx.extraInputs[i] as string);
  }
  portableExtraInputs.sort();
  const digest = digestString(
    JSON.stringify({
      // Automatic environment fingerprint. Keep tight: only values
      // that genuinely change bundle output belong here.
      env: {
        NODE_ENV: process.env.NODE_ENV ?? "",
        platform: process.platform,
        arch: process.arch,
        nodeMajor: process.versions.node.split(".")[0] ?? "",
        rolldownVersion: ROLLDOWN_VERSION,
      },
      name: config.name,
      entries: portableEntries,
      extraInputs: portableExtraInputs,
      subpaths: config.subpaths ?? false,
      preservePaths: config.preservePaths !== false,
      cacheKey: config.cacheKey ?? null,
      configurer: fnToString(config.rolldown as ((...args: never[]) => unknown) | undefined),
      globalConfigurer: fnToString(ctx.globalConfigure as ((...args: never[]) => unknown) | undefined),
      // transitivePackages affects what's bundled inline vs left external,
      // so the resulting bundle output is different. Functions encode
      // via `.toString()` so semantically-distinct callbacks invalidate.
      transitivePackages: encodeTransitivePackages(config.transitivePackages),
      handleTransitivePackages: encodeTransitivePackages(ctx.handleTransitivePackages),
      // Consumer's project markers (root package.json + tsconfig +
      // handle-level extraConfigFiles). Hashed once at handle scope.
      projectMarkers: ctx.projectMarkers.digest,
      // User-extensible. Handle-level applies first; per-bundle
      // composes on top so a bundle can override the handle-wide value.
      extraFingerprint: [
        encodeExtraFingerprint(ctx.globalExtraFingerprint),
        encodeExtraFingerprint(config.extraFingerprint),
      ],
    })
  );
  return digest.subarray(0, 16);
}

/**
 * Stable encoding for {@link TransitivePackagesOption} so a change invalidates
 * the cache. Static strings encode as themselves; callbacks encode via
 * `.toString()` (good enough to detect when the user changes the function
 * source — won't catch closure-captured state, but the user can use
 * `extraFingerprint` for that).
 */
function encodeTransitivePackages(value: TransitivePackagesOption | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "function") {
    return `fn:${fnToString(value as (...args: never[]) => unknown) ?? ""}`;
  }
  return value;
}

/**
 * Stable encoding for {@link ExtraFingerprint}. Strings stay strings, arrays
 * keep their order, records get sorted-key encoding so JS object insertion
 * order doesn't affect the cache key.
 */
function encodeExtraFingerprint(value: ExtraFingerprint | undefined): string | string[] | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return [...value];
  }
  const obj = value as Record<string, string>;
  const keys = Object.keys(obj).sort();
  const out: string[] = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    out[i] = `${k}=${obj[k]}`;
  }
  return out;
}

/**
 * Static-list-or-thunk supplier of file paths. Used by `extraConfigFiles`
 * (handle-level) and `extraInputFiles` (per-bundle).
 */
type FilesSupplier = readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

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
  for (let i = 0; i < keys.length; i++) {
    if (!isUnderNodeModules(safeRealpath(entries[keys[i] as string] as string))) {
      return true;
    }
  }
  return false;
}

/** Resolve a {@link FilesSupplier} to a concrete absolute-path array, realpath-normalized. */
async function resolveFilesSupplier(supplier: FilesSupplier | undefined, startPath: string): Promise<string[]> {
  if (!supplier) {
    return [];
  }
  const list = typeof supplier === "function" ? await supplier() : supplier;
  const out: string[] = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    out[i] = safeRealpath(resolvePath(startPath, list[i] as string));
  }
  return out;
}

/**
 * Discover this consumer project's root directory + auto-tracked
 * config files (root `package.json` + nearest/root `tsconfig.json`),
 * located via fast-fs-hash's native project-root walker. Bounded by
 * the enclosing `.git` so unrelated parent directories don't pollute
 * the result.
 *
 * `projectRoot` is the canonical anchor: `gitRoot` if present, else
 * the directory of `rootPackageJson`, else the start path. We use it
 * to (a) anchor FileHashCache rootPaths so stored file paths are
 * project-relative — making the cache portable across project
 * relocations — and (b) make absolute-path entries in the bundle
 * fingerprint relative for the same reason.
 */
async function discoverProjectMarkers(startPath: string): Promise<{ projectRoot: string; markers: string[] }> {
  const { findProjectRootSync } = await loadFastFsHash();
  const project = findProjectRootSync(startPath);
  const projectRoot = project.gitRoot ?? (project.rootPackageJson ? dirname(project.rootPackageJson) : startPath);
  const markers: string[] = [];
  if (project.rootPackageJson) {
    markers.push(project.rootPackageJson);
  }
  if (project.nearestTsconfigJson) {
    markers.push(project.nearestTsconfigJson);
  }
  if (project.rootTsconfigJson && project.rootTsconfigJson !== project.nearestTsconfigJson) {
    markers.push(project.rootTsconfigJson);
  }
  return { projectRoot, markers };
}

/**
 * Resolve auto-discovered project markers + the user's `extraConfigFiles`
 * to a deduped absolute-path list, and hash them via a dedicated
 * {@link FileHashCache} so subsequent runs skip re-hashing unchanged
 * files (mtime/size compare only).
 */
interface ProjectMarkers {
  /**
   * Project root directory — the natural anchor for storing relative
   * paths in the per-bundle FileHashCache. `.git`-based when available,
   * else the package.json directory, else `startPath`.
   */
  projectRoot: string;
  /** Absolute paths, in declaration order (auto markers first). */
  files: readonly string[];
  /**
   * Stable hex string mixed into every bundle's fingerprint. Empty
   * string when there are no markers to hash.
   */
  digest: string;
}

async function resolveProjectMarkers(
  startPath: string,
  cacheDir: string,
  extraConfigFiles: FilesSupplier | undefined
): Promise<ProjectMarkers> {
  const [{ projectRoot, markers: auto }, extras] = await Promise.all([
    discoverProjectMarkers(startPath),
    resolveFilesSupplier(extraConfigFiles, startPath),
  ]);
  const seen = new Set<string>();
  const files: string[] = [];
  for (let i = 0, autoLen = auto.length; i < autoLen; ++i) {
    const f = auto[i] as string;
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  for (let i = 0, extrasLen = extras.length; i < extrasLen; ++i) {
    const f = extras[i] as string;
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  if (files.length === 0) {
    return { projectRoot, files, digest: "" };
  }

  // Single FileHashCache for the marker set. Lives next to the per-bundle
  // caches; reused on every run so the stat-skip fast path applies. The
  // aggregate digest mixed into the bundle fingerprint is the xxhash of
  // every entry's per-file content hash, so identical content → identical
  // digest regardless of which bundle is being built.
  const { findCommonRootPath, FileHashCache, XxHash128Stream, hashToHex, toRelativePath } = await loadFastFsHash();
  const rootPath = findCommonRootPath(files) || startPath;
  const cache = new FileHashCache({
    cachePath: join(cacheDir, "__project_markers__.fsh"),
    rootPath,
    version: CACHE_VERSION,
    files,
  });
  const session = await cache.open();
  try {
    const entries = await session.resolve();
    const aggregator = new XxHash128Stream();
    const entryCount = entries.length;
    for (let i = 0; i < entryCount; i++) {
      const entry = entries.get(i);
      if (entry) {
        aggregator.addBuffer(entry.contentHash);
      }
    }
    const digest = aggregator.digest();
    if (session.wouldNeedWrite) {
      try {
        await session.write();
      } catch {
        // Cache write failures must not break the fingerprint path.
      }
    }
    const relPieces: string[] = new Array(files.length);
    for (let i = 0, fLen = files.length; i < fLen; ++i) {
      const f = files[i] as string;
      relPieces[i] = toRelativePath(startPath, f) ?? f;
    }
    return { projectRoot, files, digest: `${relPieces.join("|")}:${hashToHex(digest)}` };
  } finally {
    session[Symbol.dispose]();
  }
}

/**
 * Encode a built bundle's metadata into FileHashCache write options.
 *
 * The bundle's code and source map live on disk as `<file>` and
 * `<file>.map` — written by rolldown's `bundle.write()`. The `.fsh`
 * cache only carries the small JSON metadata (per-specifier exports +
 * the input-files list) so on a cache hit we can reconstruct the
 * BuiltBundle without re-running rolldown.
 *
 * Layout:
 *   - compressedPayloads[0]: small JSON metadata
 */
function payloadFromBuilt(built: BuiltBundle): {
  compressedPayloads: Buffer[];
} {
  const subpaths: CacheManifestMeta["subpaths"] = {};
  for (const specifier of built.subpaths.keys()) {
    const info = built.subpaths.get(specifier) as SubpathInfo;
    subpaths[specifier] = {
      exports: info.exports,
      entryIndex: info.entryIndex,
      hasDefault: info.hasDefault,
      wildcards: info.wildcards,
    };
  }
  const meta: CacheManifestMeta = {
    name: built.name,
    subpaths,
    inputFiles: [...built.inputFiles],
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
  return { compressedPayloads: [metaBuf] };
}

/**
 * Reconstruct a BuiltBundle from a cache hit's session data, or `undefined`
 * if the payload is corrupt or doesn't match the expected layout. See
 * {@link payloadFromBuilt} for the layout.
 */
function builtFromPayload(file: string, compressedPayloads: readonly Buffer[]): BuiltBundle | undefined {
  if (compressedPayloads.length !== 1) {
    return undefined;
  }
  const metaBuf = compressedPayloads[0];
  if (!metaBuf) {
    return undefined;
  }

  let meta: CacheManifestMeta;
  try {
    meta = JSON.parse(metaBuf.toString("utf8")) as CacheManifestMeta;
  } catch {
    return undefined;
  }

  const subpaths = new Map<string, SubpathInfo>();
  const subpathsObj = meta.subpaths ?? {};
  const specifiers = Object.keys(subpathsObj);
  for (let i = 0; i < specifiers.length; i++) {
    const specifier = specifiers[i] as string;
    const info = subpathsObj[specifier] as CacheManifestMeta["subpaths"][string];
    subpaths.set(specifier, {
      exports: info.exports ?? [],
      entryIndex: typeof info.entryIndex === "number" ? info.entryIndex : 0,
      hasDefault: !!info.hasDefault,
      wildcards: !!info.wildcards,
    });
  }

  return {
    name: meta.name,
    file,
    subpaths,
    inputFiles: new Set(meta.inputFiles ?? []),
  };
}

/**
 * Try to satisfy a bundle from the FileHashCache; fall back to building.
 *
 * Cache hit conditions checked cheaply on `cache.open()`:
 *   - {@link CACHE_VERSION} matches.
 *   - 16-byte fingerprint (config digest) matches.
 *   - Every tracked input file (entries, package.json files, the bundle
 *     `.mjs` + `.mjs.map` artifacts) still hashes to its recorded value.
 *
 * On a hit we reconstruct the BuiltBundle from the small manifest blob
 * (subpaths + inputFiles); the bundle artifact is already on disk and
 * was hash-verified by the cache itself. On a miss we build, write the
 * manifest, and return.
 *
 * Bundle code/map: written to disk by rolldown's `bundle.write()` inside
 * `buildBundle`, NOT into the `.fsh` payload — the `.fsh` is just the
 * fingerprint + small metadata.
 */
interface ResolveWithCacheCtx {
  cacheDir: string;
  /**
   * When true, skip the FileHashCache hit-check entirely and always
   * rebuild + overwrite the on-disk `.mjs`/`.map`. Used for the
   * `cache: false` per-bundle setting. The bundle file is still
   * written deterministically at `<cacheDir>/<name>.<fp>.mjs` so
   * concurrent processes converge on the same artifact.
   */
  skipCacheCheck: boolean;
  globalConfigure: RolldownConfigure | undefined;
  globalExtraFingerprint: ExtraFingerprint | undefined;
  /** Handle-level transitive-packages default; per-bundle wins when set. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Per-bundle extraInputFiles, already resolved to absolute paths. */
  extraInputs: readonly string[];
  /** Handle-level project markers, already hashed and resolved. */
  projectMarkers: ProjectMarkers;
}

async function resolveWithCache(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<BuiltBundle> {
  const fingerprint = await computeBundleFingerprint(config, ctx);
  // Default: encode the fingerprint into the filename so distinct
  // configurations (e.g. NODE_ENV=development vs production) coexist on
  // disk instead of overwriting each other on every alternation.
  // Opt-in: `cacheFile` pins a fixed filename — single stable cache file
  // that overwrites itself on fingerprint change. Useful for CI artifacts.
  // Use the first 5 bytes (10 hex chars) of the 128-bit fingerprint for the
  // filename suffix. 40-bit collision threshold is ~1M fingerprints — far
  // beyond what any project accumulates. Shorter filenames are easier to
  // grep and recognize in error messages.
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, 5).toString("hex");
  // Naming:
  //   `<bundle>.<fp10>.fsh`            — FileHashCache lock + metadata.
  //   `<bundle>.<fp10>.precook.mjs`    — bundle artifact (workers import it).
  //   `<bundle>.<fp10>.precook.mjs.map` — sibling source map.
  //
  // The `.precook.` infix on the artifact lets the plugin's `config`
  // hook push a tight `server.deps.external` regex matching just OUR
  // bundles in cacheDir — not unrelated `.mjs` files a user might keep
  // in the same dir. The .fsh keeps the bare extension since fast-fs-hash
  // and related tooling key off `.fsh`.
  const filename = config.cacheFile ?? `${config.name}.${fpHex}.fsh`;
  const cachePath = join(ctx.cacheDir, filename);
  // Bundle artifact path. Workers `import()` this directly — vitest's
  // `_shouldExternalize` matches it via the `server.deps.external`
  // regex our plugin pushes in its `config` hook
  // (see PRECOOK_BUNDLE_FILE_RE_TAIL). The fingerprint suffix means
  // concurrent processes with different configs don't stomp each other.
  const bundleFile = join(ctx.cacheDir, `${config.name}.${fpHex}.${PRECOOK_INFIX}.mjs`);
  const bundleMapFile = `${bundleFile}.map`;
  // fast-fs-hash stores entries RELATIVE to `rootPath` and SILENTLY
  // DROPS files outside it. The anchor must therefore enclose the
  // cacheDir (where artifacts live) AND every input rolldown might
  // pull in. Typical layout (cacheDir under `node_modules/.vite/
  // precooked/`) collapses to `projectRoot`, keeping the .fsh
  // portable across project relocations. /tmp-based cacheDirs widen
  // to the common ancestor — relocation portability is impossible
  // there anyway. Seeding with `cachePath` + entry sources covers the
  // up-front knowns; transitive `node_modules/...` paths are enclosed
  // by `projectRoot` by construction.
  const { FileHashCache, findCommonRootPath } = await loadFastFsHash();
  const projectRoot = ctx.projectMarkers.projectRoot;
  const rootSeed: string[] = [cachePath, ...Object.values(config.entries), ...ctx.extraInputs];
  const rootPath = findCommonRootPath(rootSeed, projectRoot || undefined) || dirname(cachePath);

  // `files: null` reuses the list stored in the existing .fsh on disk;
  // the full transitive set is only known after rolldown runs, and
  // guessing it up front would either miss changes (under-track) or
  // miss the cache (over-track). First run: stored list is empty, so
  // `status` is `'missing'` — we build and persist. Later runs: stored
  // list is re-hashed; `'upToDate'` means every file still matches.
  const cache = new FileHashCache({
    cachePath,
    rootPath,
    version: CACHE_VERSION,
    fingerprint,
    files: null,
  });

  // try/finally over `using`: Node's type-stripping loader (which
  // loads our config) doesn't transform the `using` keyword.
  const session = await cache.open();
  try {
    // `'upToDate'` already proves the .mjs/.map are intact (their hash
    // matches what we wrote last time) — no existsSync needed.
    // `skipCacheCheck` (set when `cache: false`) forces a rebuild.
    if (!ctx.skipCacheCheck && session.status === "upToDate") {
      const cached = builtFromPayload(bundleFile, session.compressedPayloads);
      if (cached) {
        return cached;
      }
      // Corrupt or unexpected metadata shape: fall through and rebuild.
    }

    const built = await buildBundle(config, {
      file: bundleFile,
      globalConfigure: ctx.globalConfigure,
      handleTransitivePackages: ctx.handleTransitivePackages,
    });

    if (session.status !== "lockFailed") {
      try {
        // Track the artifacts (so a partial CI restore or manual
        // delete invalidates) plus rolldown's full input set plus
        // per-bundle extraInputs. FileHashCache dedupes/normalizes
        // against rootPath inside `session.write()`.
        const inFiles = built.inputFiles;
        const extras = ctx.extraInputs;
        const out = new Array<string>(2 + inFiles.size + extras.length);
        let n = 0;
        out[n++] = bundleFile;
        out[n++] = bundleMapFile;
        for (const f of inFiles) {
          out[n++] = f;
        }
        for (let i = 0, len = extras.length; i < len; ++i) {
          out[n++] = extras[i] as string;
        }
        cache.files = out;
        await session.write(payloadFromBuilt(built));
      } catch {
        // Cache write failures must not break the build. The .mjs/.map
        // are already on disk; the next run rebuilds.
      }
    }

    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
