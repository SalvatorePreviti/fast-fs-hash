import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { findProjectRootSync, removeFiles } from "fast-fs-hash";
import { memoizePromise, memoizePromiseByKey } from "./async-utils.ts";
import { expandSubpaths } from "./build-bundle.ts";
import type { BundleCacheSlot } from "./cache.ts";
import { ARTIFACT_SUFFIXES, artifactGlobs, resolvePrune, resolveWithCache } from "./cache.ts";
import { clearResolutionMemos, resolveConditions, resolveWithConditions } from "./conditions.ts";
import type {
  BuiltBundle,
  DefinePrecookedBundlesOptions,
  InvalidateByFile,
  PrecookedBundleConfig,
  PrecookedBundleListener,
  PrecookedBundlesHandle,
  PrecookedLogger,
  PrecookedTarget,
  ResolvedConditions,
  ResolvedSourceMaps,
  SourceMapsOption,
} from "./define-bundles-types.ts";
import { computeContextDigest } from "./fingerprint.ts";
import { loadPrecookedVersion, loadResolverCtor, loadRolldownVersion } from "./lazy-loaders.ts";
import { defaultLoggerEnabled, PrecookedDefaultLogger } from "./logger.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { inputFilesContain, isUnderNodeModules, realpathAllowingMissing, safeRealpath } from "./path-utils.ts";
import { resolveFilesSupplier, resolveProjectMarkers } from "./project-markers.ts";

/** Coalesces flurries of save events (atomic-write-rename, multi-file refactors). */
const DEFAULT_REBUILD_DEBOUNCE_MS = 30;
/** Keep the watcher alive briefly so vite config reloads don't churn it. */
const DEFAULT_WATCHER_LINGER_MS = 200;

/** Extract just `mode` from a {@link SourceMapsOption}; `undefined` when the object form omits it. Allocation-free. */
function extractSourceMapsMode(opt: SourceMapsOption | undefined): ResolvedSourceMaps["mode"] | undefined {
  if (opt === undefined) {
    return undefined;
  }
  if (opt === false || opt === "none") {
    return "none";
  }
  if (opt === true || opt === "internal") {
    return "internal";
  }
  if (opt === "all-external") {
    return "all-external";
  }
  return opt.mode;
}

/** Escalation order, so a handle can report the strongest mode across its bundles. */
const SOURCE_MAP_MODE_RANK: Record<ResolvedSourceMaps["mode"], number> = { none: 0, internal: 1, "all-external": 2 };

/** Resolve just the mode. Allocation-free. */
function resolveSourceMapsMode(
  perBundle: SourceMapsOption | undefined,
  handleLevel: SourceMapsOption | undefined,
  vendor: boolean | undefined
): ResolvedSourceMaps["mode"] {
  return extractSourceMapsMode(perBundle) ?? extractSourceMapsMode(handleLevel) ?? (vendor ? "none" : "internal");
}

/**
 * Normalize {@link SourceMapsOption} into the three knobs the build path
 * consumes. Precedence: per-bundle > handle-level > default `"internal"`, then
 * the target's own policy — which wins outright, since it is a hard requirement
 * of the runtime rather than a preference.
 */
export function resolveSourceMaps(
  perBundle: SourceMapsOption | undefined,
  handleLevel: SourceMapsOption | undefined,
  target: PrecookedTarget,
  vendor?: boolean | undefined
): ResolvedSourceMaps {
  // `vendor` moves the starting point only, so an explicit setting at either scope still wins.
  const out: ResolvedSourceMaps = {
    mode: vendor ? "none" : "internal",
    includeSourceMappingURL: false,
    includeSourcesContent: false,
  };
  applySourceMaps(out, handleLevel);
  applySourceMaps(out, perBundle);
  // A browser can't read the sibling `.map` the way our Node worker setup does:
  // it needs the directive, and the embedded sources keep vite's dev server from
  // reading (and rejecting, with an "outside its package" warning) each original
  // off disk. Both are in the fingerprint, so the targets never share an artifact.
  if (target === "browser" && out.mode !== "none") {
    out.includeSourceMappingURL = true;
    out.includeSourcesContent = true;
  }
  return out;
}

function applySourceMaps(out: ResolvedSourceMaps, opt: SourceMapsOption | undefined): void {
  if (opt === undefined) {
    return;
  }
  if (typeof opt !== "object") {
    out.mode = extractSourceMapsMode(opt) ?? out.mode;
    return;
  }
  if (opt.mode !== undefined) {
    out.mode = opt.mode;
  }
  if (opt.includeSourceMappingURL !== undefined) {
    out.includeSourceMappingURL = opt.includeSourceMappingURL;
  }
  if (opt.includeSourcesContent !== undefined) {
    out.includeSourcesContent = opt.includeSourcesContent;
  }
}

/**
 * Default `watch` to true only if some entry lives outside `node_modules`
 * (vendor packages don't change mid-session).
 */
function resolveWatchSetting(cfg: PrecookedBundleConfig): boolean {
  if (cfg.watch !== undefined) {
    return cfg.watch;
  }
  // `vendor` says so directly, which the entry paths cannot when the entry is a local file that only
  // re-exports the dependency — the shape every "bundle this package as one file" wrapper takes.
  if (cfg.vendor) {
    return false;
  }
  const entries = cfg.entries;
  const keys = Object.keys(entries);
  for (let i = 0, len = keys.length; i < len; ++i) {
    const raw = entries[keys[i] as string] as string;
    if (isUnderNodeModules(raw)) {
      continue;
    }
    if (!isUnderNodeModules(safeRealpath(raw))) {
      return true;
    }
  }
  return false;
}

/**
 * Declare a set of precooked bundles. Returns a handle passable to one
 * or more {@link precooked} plugin instances. Validation only — no I/O,
 * no builds; everything async runs inside the handle.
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
    /** Bundle name (state is keyed by name+target, so carry the name explicitly). */
    name: string;
    /** Target runtime for this state — targets resolve different export conditions. */
    target: PrecookedTarget;
    /** Promise of the latest build. Replaced on rebuilds. */
    current: Promise<BuiltBundle>;
    /** The most recently resolved build, if any. */
    latest: BuiltBundle | undefined;
    /** Retained cache across this state's builds; it also owns the watcher. */
    cacheSlot: BundleCacheSlot;
    /** Reservation guard: a watch setup is in-flight or its watcher is live. */
    watching: boolean;
    /** Linger timer scheduled when listener count drops to zero. */
    lingerTimer: NodeJS.Timeout | undefined;
  }

  // State identity is (name, target): one handle shared by a browser project and
  // a node project builds a distinct artifact for each — a single slot would be
  // last-writer-wins. NUL-separated so no bundle name can forge another's key.
  const stateKey = (name: string, target: PrecookedTarget): string => name + "\0" + target;

  // Listeners live here, keyed by state key, NOT on BundleState — a state is
  // freely deleted on invalidate / first-build failure, but subscribers
  // (the plugin's watch wiring) outlive it and must re-arm the next build.
  const listenersByKey = new Map<string, Set<PrecookedBundleListener>>();
  const listenerCount = (key: string): number => listenersByKey.get(key)?.size ?? 0;

  const rebuildDebounceMs = options.watchDebounceMs ?? DEFAULT_REBUILD_DEBOUNCE_MS;
  const watcherLingerMs = options.watchLingerMs ?? DEFAULT_WATCHER_LINGER_MS;

  const states = new Map<string, BundleState>();
  const byName = new Map<string, PrecookedBundleConfig>();
  const declaredKeys: string[] = [];
  const names: string[] = new Array(bundles.length);
  // Materialize effective configs: per-bundle `prebuild` wins, else
  // handle-level `options.prebuild`. Other fields untouched.
  const effectiveBundles: PrecookedBundleConfig[] = new Array(bundles.length);
  /** The resolved conditions by name, so no later reader re-normalizes — nor breaks the resolver
   *  cache keyed on this object's identity by handing it a fresh equal one. */
  const conditionsByName = new Map<string, ResolvedConditions>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    // Conditions are folded in here, resolved, so every later reader — build, fingerprint, and the
    // plugin's own cherry-pick resolution — sees one composed answer instead of re-deriving it.
    const conditions = resolveConditions(b.conditions, options.conditions);
    const effective: PrecookedBundleConfig = {
      ...b,
      conditions,
      ...(b.prebuild === undefined && options.prebuild !== undefined ? { prebuild: options.prebuild } : {}),
    };
    conditionsByName.set(effective.name, conditions);
    effectiveBundles[i] = effective;
    byName.set(effective.name, effective);
    names[i] = effective.name;
    const keys = Object.keys(effective.entries);
    for (let j = 0, kLen = keys.length; j < kLen; ++j) {
      declaredKeys.push(keys[j] as string);
    }
  }
  // Single native root walk seeds both projectRoot and marker discovery.
  // Explicit projectRoot wins so cacheDir root and fingerprint base can't
  // diverge; cwd is wrong for monorepos / IDE-launched runs.
  // Canonicalized for the same reason as `cacheDir` below, and so the two agree:
  // the native walker's roots are already realpath'd, so a raw user-supplied root
  // would be the one value in a different path space, silently widening the cache
  // root to `/` (which costs the manifest its relocatability).
  const explicitRoot = options.projectRoot !== undefined ? realpathAllowingMissing(options.projectRoot) : undefined;
  const rootWalkStart = explicitRoot ?? process.cwd();
  const rootInfo = findProjectRootSync(rootWalkStart);
  const projectRoot =
    explicitRoot ?? rootInfo.gitRoot ?? (rootInfo.rootPackageJson ? dirname(rootInfo.rootPackageJson) : rootWalkStart);

  // NOT under `.vite/` — vitest 2.x's vite-node rewrites ids whose path
  // includes its deps cache dir, mangling our bundle locations.
  // Canonicalized because it seeds the cache root, which is compared against
  // realpath'd input paths: a raw `/var/...` here shares no prefix with the
  // `/private/var/...` inputs, collapsing the root to the cache dir itself.
  const cacheDir = realpathAllowingMissing(options.cacheDir ?? join(projectRoot, "node_modules/.precooked"));

  const getProjectMarkers = memoizePromise(() =>
    resolveProjectMarkers(projectRoot, rootInfo, cacheDir, options.extraConfigFiles)
  );

  const getContextDigest = memoizePromise(async () => {
    const [rolldownVersion, precookedVersion, projectMarkers] = await Promise.all([
      loadRolldownVersion(),
      loadPrecookedVersion(),
      getProjectMarkers(),
    ]);
    return computeContextDigest({
      globalConfigure: options.rolldown,
      globalExtraFingerprint: options.extraFingerprint,
      handleTransitivePackages: options.transitivePackages,
      handleAliases: options.aliases,
      projectMarkers,
      rolldownVersion,
      precookedVersion,
    });
  });

  const getExtraInputFiles = memoizePromiseByKey<readonly string[]>((name) =>
    resolveFilesSupplier(byName.get(name)?.extraInputFiles, projectRoot)
  );
  // Handle-level: settled once, read by every build.
  const prune = resolvePrune(options.prune);
  /** Everything this handle owns in the cache dir; the sweep treats the rest as orphaned. */
  const bundleNames = effectiveBundles.map((b) => b.name);

  // The plugin installs its worker-side remap once per process, so it needs one
  // answer for the whole handle: the strongest mode any bundle asks for. Under-
  // reporting silently disables remapping for that bundle; over-reporting costs
  // a setup file that finds no map.
  let sourceMapsMode: ResolvedSourceMaps["mode"] = "none";
  for (let i = 0, len = effectiveBundles.length; i < len; ++i) {
    const bundle = effectiveBundles[i] as PrecookedBundleConfig;
    const mode = resolveSourceMapsMode(bundle.sourceMaps, options.sourceMaps, bundle.vendor);
    if (SOURCE_MAP_MODE_RANK[mode] > SOURCE_MAP_MODE_RANK[sourceMapsMode]) {
      sourceMapsMode = mode;
    }
  }

  let disposed = false;

  const logger: PrecookedLogger | undefined =
    options.logger ?? (defaultLoggerEnabled() ? new PrecookedDefaultLogger() : undefined);

  /** Invoke a user callback, swallow throws (and route them to logger.error). */
  const invokeUserCallback = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      logger?.error?.(`user ${label} callback threw`, err);
    }
  };

  // Deliberately NOT pre-warming rolldown: nothing on the cache-hit path needs it
  // any more (the fingerprint reads its version from package.json), so a fully
  // cached run should never pay the ~20ms load at all. A cache miss loads it inside
  // `buildBundle` instead of behind config evaluation — 20ms against a build that
  // costs hundreds.
  for (let i = 0, len = bundles.length; i < len; ++i) {
    if ((bundles[i] as PrecookedBundleConfig).subpaths) {
      void loadResolverCtor().catch(() => undefined);
      break;
    }
  }

  // A declared subpath must land on the file the build's own graph lands on, so this resolves with
  // exactly the bundle's conditions — target included. Disagree here and the artifact gets two copies
  // of the same module, with no error to say so.
  const resolveSubpath = (
    importerDir: string,
    specifier: string,
    target: PrecookedTarget,
    name: string
  ): Promise<string | undefined> =>
    resolveWithConditions(importerDir, specifier, target, undefined, conditionsOf(name));

  /** The handle default, for a name none of these bundles declares — unreachable today, and still
   *  the right answer if it ever is. */
  const defaultConditions = resolveConditions(undefined, options.conditions);
  const conditionsOf = (name: string): ResolvedConditions => conditionsByName.get(name) ?? defaultConditions;

  /**
   * Start a background cache sweep, unless the handle is gone. A thunk rather than a promise so a
   * build that lands after dispose never starts one at all — a queued native sweep cannot be
   * cancelled, so not starting it is the only lever there is. Whatever is already running is left
   * to finish on its own: it is best-effort housekeeping, and nothing waits on it.
   */
  const startHousekeeping = (start: () => Promise<void>): void => {
    if (!disposed) {
      void start();
    }
  };

  // Hoist handle-level options read on every build into locals.
  const onBuiltCb = options.onBundleBuilt;
  const onErrorCb = options.onBundleError;
  const globalRolldown = options.rolldown;
  const globalTransitivePackages = options.transitivePackages;
  const globalSourceMaps = options.sourceMaps;

  /**
   * Build a bundle once. `fromWatch=true` means the trigger was a watch
   * event (vs. initial resolve / manual invalidate). `target` is in the
   * fingerprint, so each target's artifact is separate on disk.
   */
  const buildOnce = async (
    cfg: PrecookedBundleConfig,
    fromWatch: boolean,
    target: PrecookedTarget,
    cacheSlot: BundleCacheSlot
  ): Promise<BuiltBundle> => {
    const startedAt = performance.now();
    const cfgName = cfg.name;
    // Per-build reader — memo dies with the build, so post-edit
    // rebuilds see fresh package.json content. The resolver memos are dropped for the same
    // reason: a dev server outlives an `npm install`, and a stale "does not resolve" with it.
    // A watch rebuild or an explicit invalidate means something on disk actually moved, and only
    // then are the resolver instances thrown away too — oxc caches manifests inside them.
    const readNearestPackageJson = createPackageJsonReader();
    clearResolutionMemos(fromWatch || resolversSuspect);
    resolversSuspect = false;
    logger?.debug?.("build start", { name: cfgName, fromWatch });
    try {
      const [expanded, extraInputs, projectMarkers, contextDigest] = await Promise.all([
        expandSubpaths(cfg, (dir, spec) => resolveSubpath(dir, spec, target, cfgName), readNearestPackageJson),
        getExtraInputFiles(cfgName),
        getProjectMarkers(),
        getContextDigest(),
      ]);
      const built = await resolveWithCache(expanded, {
        cacheDir,
        cacheSlot,
        skipCacheCheck: expanded.cache === false,
        globalConfigure: globalRolldown,
        handleTransitivePackages: globalTransitivePackages,
        handleAliases: options.aliases,
        sourceMaps: resolveSourceMaps(cfg.sourceMaps, globalSourceMaps, target, cfg.vendor),
        conditions: conditionsOf(cfgName),
        target,
        extraInputs,
        projectMarkers,
        contextDigest,
        readNearestPackageJson,
        prune,
        bundleNames,
        track: startHousekeeping,
        logger,
      });
      const durationMs = performance.now() - startedAt;
      logger?.info?.("build complete", {
        name: cfgName,
        durationMs: Math.round(durationMs),
        fromCache: built.fromCache,
        fromWatch,
      });
      if (onBuiltCb) {
        invokeUserCallback("onBundleBuilt", () =>
          onBuiltCb(built, { name: cfgName, durationMs, fromCache: built.fromCache, fromWatch })
        );
      }
      return built;
    } catch (err) {
      const durationMs = performance.now() - startedAt;
      logger?.error?.("build failed", err, {
        name: cfgName,
        durationMs: Math.round(durationMs),
        fromWatch,
      });
      if (onErrorCb) {
        invokeUserCallback("onBundleError", () => onErrorCb(err, { name: cfgName, durationMs, fromWatch }));
      }
      // Name the failing bundle up front — rolldown's raw error mentions neither
      // the bundle nor which of several is at fault. Original kept as `cause`.
      const orig = err instanceof Error ? err : new Error(String(err));
      throw new Error(`vite-plugin-precooked: bundle "${cfgName}" failed to build — ${orig.message}`, { cause: orig });
    }
  };

  /** Look up a bundle config by name; throw one consistent "unknown bundle" error so every name-taking site fails the same way. */
  const requireBundle = (name: string): PrecookedBundleConfig => {
    const cfg = byName.get(name);
    if (!cfg) {
      throw new Error(`precooked: unknown bundle "${name}" in handle. Known bundles: ${names.join(", ")}`);
    }
    return cfg;
  };

  const ensureState = (name: string, target: PrecookedTarget): BundleState => {
    const key = stateKey(name, target);
    const existing = states.get(key);
    if (existing) {
      return existing;
    }
    const cfg = requireBundle(name);
    // Created before the first build so every build of this state, and the
    // watcher it arms, share one cache instance.
    const cacheSlot: BundleCacheSlot = { cache: null };
    const initial = buildOnce(cfg, /* fromWatch */ false, target, cacheSlot);
    const st: BundleState = {
      cfg,
      name,
      target,
      current: initial,
      latest: undefined,
      cacheSlot,
      watching: false,
      lingerTimer: undefined,
    };
    states.set(key, st);
    initial
      .then((built) => {
        if (states.get(key) === st) {
          st.latest = built;
          // First build done — arm the watcher if anyone subscribed while
          // it was still building (or before it started).
          if (listenerCount(key) > 0) {
            void startWatching(key);
          }
        }
      })
      .catch(() => {
        // Drop failed state so the next call retries — a transient
        // mid-edit syntax error otherwise poisons the cache for the
        // run. The errored promise still surfaces to its awaiter.
        if (states.get(key) === st) {
          states.delete(key);
        }
      });
    return st;
  };

  /** True once the state was deleted, disposed, or lost all listeners. */
  const watchAborted = (st: BundleState, key: string): boolean =>
    disposed || states.get(key) !== st || listenerCount(key) === 0;

  /** Rebuild `st` and notify its listeners. Called from the watcher's debounced
   *  batch, so it never overlaps itself for a given state. */
  const rebuildFromWatch = async (st: BundleState, key: string): Promise<void> => {
    if (disposed || states.get(key) !== st) {
      return;
    }
    const next = buildOnce(st.cfg, /* fromWatch */ true, st.target, st.cacheSlot);
    st.current = next;
    let nextBuilt: BuiltBundle;
    try {
      nextBuilt = await next;
    } catch {
      return; // build failure on rebuild: keep serving the previous bundle
    }
    if (disposed || states.get(key) !== st) {
      return;
    }
    st.latest = nextBuilt;
    const listeners = listenersByKey.get(key);
    if (listeners) {
      for (const cb of listeners) {
        try {
          cb(nextBuilt);
        } catch {
          /* listener errors must not break the watcher */
        }
      }
    }
    // The watched set needs no maintenance here: it IS the cache's tracked set,
    // which the build just replaced, and the cache keeps its watcher in step.
  };

  const startWatching = async (key: string): Promise<void> => {
    const st = states.get(key);
    // `watching` reserved synchronously so two concurrent starts (e.g. the
    // ensureState arm racing a fresh _subscribe) can't double-subscribe.
    if (!st || st.watching || resolveWatchSetting(st.cfg) === false || watchAborted(st, key)) {
      return;
    }
    st.watching = true;
    try {
      await st.current;
    } catch {
      st.watching = false; // build failed; nothing to watch yet
      return;
    }
    const cache = st.cacheSlot.cache;
    if (!cache || watchAborted(st, key)) {
      st.watching = false;
      return;
    }

    try {
      // The cache watches its own tracked set and marks each changed file dirty,
      // so the rebuild's `open()` re-stats only those rather than every input.
      // Files-set mode derives the minimal roots itself, so a non-input file
      // never wakes JS and a bundle spanning node_modules + src doesn't escalate
      // to watching the whole project. Debouncing and coalescing are the
      // watcher's too — an async onChange is awaited, so rebuilds can't overlap.
      cache.watch({
        debounceMs: rebuildDebounceMs,
        // The bundle's own artifacts are tracked (so an external delete
        // invalidates) and live here — but waking on them would make every build
        // retrigger itself.
        ignore: [cacheDir],
        onChange: () => rebuildFromWatch(st, key),
        onError: (err) => logger?.error?.("watcher error", err, { name: st.name }),
      });
      if (watchAborted(st, key)) {
        cache.closeWatcher();
        st.watching = false;
      }
    } catch (err) {
      // Watcher failed to start; bundle stays usable without live updates.
      logger?.error?.("watcher failed to start", err, { name: st.name });
      st.watching = false;
    }
  };

  const stopWatching = (st: BundleState): void => {
    st.watching = false;
    st.cacheSlot.cache?.closeWatcher();
  };

  /** Drop in-memory state for one state key. Idempotent. */
  /** An invalidation says "something changed" without saying what: assume a manifest did, so the
   *  next build rebuilds the resolvers rather than trusting oxc's cache of the old one. */
  let resolversSuspect = false;

  function _invalidateKey(key: string): void {
    resolversSuspect = true;
    const st = states.get(key);
    if (!st) {
      return;
    }
    if (st.lingerTimer) {
      clearTimeout(st.lingerTimer);
      st.lingerTimer = undefined;
    }
    stopWatching(st);
    // Drop the retained cache too: invalidation means "forget everything", and a
    // carried-over dirty set would let the next build trust entries nobody
    // re-checked.
    st.cacheSlot.cache = null;
    states.delete(key);
  }

  /** Drop every target's state for a bundle name. */
  function _invalidateName(name: string): void {
    _invalidateKey(stateKey(name, "node"));
    _invalidateKey(stateKey(name, "browser"));
  }

  const handle: PrecookedBundlesHandle = {
    id: Symbol("PrecookedBundlesHandle"),
    bundles: effectiveBundles,
    projectRoot,
    cacheDir,
    sourceMapsMode,
    _names: names,
    _declaredKeys: declaredKeys,
    _setupStubs: new Map(),

    invalidate(target?: string | InvalidateByFile): void {
      if (disposed) {
        return;
      }
      if (target === undefined) {
        // Snapshot keys: _invalidateKey mutates the map.
        for (const k of [...states.keys()]) {
          _invalidateKey(k);
        }
        return;
      }
      if (typeof target === "string") {
        requireBundle(target);
        _invalidateName(target);
        return;
      }
      const filePath = isAbsolute(target.filePath) ? target.filePath : resolvePath(projectRoot, target.filePath);
      for (const [key, st] of states) {
        const files = st.latest?.inputFiles;
        if (files && inputFilesContain(files, filePath)) {
          _invalidateKey(key);
        }
      }
    },

    async invalidateDisk(name?: string): Promise<number> {
      if (name !== undefined) {
        requireBundle(name);
      }
      // Drop in-memory state first so the next resolve() rebuilds
      // instead of returning a BuiltBundle whose `file` we're unlinking.
      const targets = name === undefined ? names : [name];
      for (const n of targets) {
        _invalidateName(n);
      }
      // One native pass over the dir instead of readdir + RegExp + N unlinks.
      // Tolerant of a missing cacheDir, and never touches another bundle's files.
      const { deleted } = await removeFiles(cacheDir, {
        match: artifactGlobs(targets),
        group: ARTIFACT_SUFFIXES,
      });
      return deleted;
    },

    async warmup(): Promise<readonly BuiltBundle[]> {
      if (disposed) {
        throw new Error("precooked: handle has been disposed");
      }
      return Promise.all(names.map((n) => handle.resolve(n)));
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      listenersByKey.clear();
      // Watcher.close() is synchronous, so teardown needs no await.
      for (const st of states.values()) {
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
          st.lingerTimer = undefined;
        }
        stopWatching(st);
      }
      states.clear();
    },

    [Symbol.dispose](): void {
      handle.dispose();
    },

    async [Symbol.asyncDispose](): Promise<void> {
      handle.dispose();
    },

    resolve(name: string, target: PrecookedTarget = "node"): Promise<BuiltBundle> {
      if (disposed) {
        return Promise.reject(new Error("precooked: handle has been disposed"));
      }
      return ensureState(name, target).current;
    },

    _subscribe(name: string, listener: PrecookedBundleListener, target: PrecookedTarget = "node"): () => void {
      if (disposed) {
        return () => undefined;
      }
      requireBundle(name);
      const key = stateKey(name, target);
      let set = listenersByKey.get(key);
      if (!set) {
        set = new Set();
        listenersByKey.set(key, set);
      }
      set.add(listener);
      // Do NOT build here — subscribing is passive. A bundle builds lazily
      // on first `resolve()`; that build arms the watcher. If it's already
      // built, arm now (and cancel any pending linger teardown).
      const st = states.get(key);
      if (st) {
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
          st.lingerTimer = undefined;
        }
        void startWatching(key);
      }
      return () => {
        const current = listenersByKey.get(key);
        if (!current) {
          return;
        }
        if (!current.delete(listener) || current.size > 0) {
          return;
        }
        // Last listener gone — linger before tearing the watcher down so a
        // fast re-subscribe (vite reload) doesn't churn it.
        const s = states.get(key);
        if (!s) {
          return;
        }
        if (s.lingerTimer) {
          clearTimeout(s.lingerTimer);
        }
        s.lingerTimer = setTimeout(() => {
          s.lingerTimer = undefined;
          if (!disposed && listenerCount(key) === 0) {
            stopWatching(s);
          }
        }, watcherLingerMs);
        s.lingerTimer.unref?.();
      };
    },
  };

  return handle;
}
