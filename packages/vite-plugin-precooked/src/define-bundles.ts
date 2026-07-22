import { readdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import type ParcelWatcherNs from "@parcel/watcher";
import { findProjectRootSync } from "fast-fs-hash";
import { memoizePromise, memoizePromiseByKey } from "./async-utils.ts";
import { expandSubpaths } from "./build-bundle.ts";
import { FP_HEX_LENGTH, PRECOOK_INFIX, resolveWithCache } from "./cache.ts";
import type {
  BuiltBundle,
  DefinePrecookedBundlesOptions,
  InvalidateByFile,
  PrecookedBundleConfig,
  PrecookedBundleListener,
  PrecookedBundlesHandle,
  PrecookedLogger,
  ResolvedSourceMaps,
  SourceMapsOption,
} from "./define-bundles-types.ts";
import { computeContextDigest } from "./fingerprint.ts";
import { loadFastFsHash, loadParcelWatcher, loadResolverFactory, loadRolldown } from "./lazy-loaders.ts";
import { defaultLoggerEnabled, PrecookedDefaultLogger } from "./logger.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { escapeRegex, isUnderNodeModules, safeRealpath } from "./path-utils.ts";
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

/**
 * Resolve just the mode (used by the plugin construction site, which
 * doesn't need the `include*` toggles). Allocation-free.
 */
export function resolveSourceMapsMode(
  perBundle: SourceMapsOption | undefined,
  handleLevel: SourceMapsOption | undefined
): ResolvedSourceMaps["mode"] {
  return extractSourceMapsMode(perBundle) ?? extractSourceMapsMode(handleLevel) ?? "internal";
}

/**
 * Normalize {@link SourceMapsOption} into the three knobs the build path
 * consumes. Precedence: per-bundle > handle-level > default `"internal"`.
 */
export function resolveSourceMaps(
  perBundle: SourceMapsOption | undefined,
  handleLevel: SourceMapsOption | undefined
): ResolvedSourceMaps {
  const out: ResolvedSourceMaps = { mode: "internal", includeSourceMappingURL: false, includeSourcesContent: false };
  applySourceMaps(out, handleLevel);
  applySourceMaps(out, perBundle);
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
    /** Promise of the latest build. Replaced on rebuilds. */
    current: Promise<BuiltBundle>;
    /** The most recently resolved build, if any. */
    latest: BuiltBundle | undefined;
    /** Active @parcel/watcher subscriptions (one per watched root directory). */
    subscriptions: ParcelWatcherNs.AsyncSubscription[];
    /** Reservation guard: a watch setup is in-flight or its subs are live. */
    watching: boolean;
    /** Scheduled debounced rebuild, if pending. */
    rebuildTimer: NodeJS.Timeout | undefined;
    /** Linger timer scheduled when listener count drops to zero. */
    lingerTimer: NodeJS.Timeout | undefined;
  }

  // Listeners live here, keyed by name, NOT on BundleState — a state is
  // freely deleted on invalidate / first-build failure, but subscribers
  // (the plugin's watch wiring) outlive it and must re-arm the next build.
  const listenersByName = new Map<string, Set<PrecookedBundleListener>>();
  const listenerCount = (name: string): number => listenersByName.get(name)?.size ?? 0;

  const rebuildDebounceMs = options.watchDebounceMs ?? DEFAULT_REBUILD_DEBOUNCE_MS;
  const watcherLingerMs = options.watchLingerMs ?? DEFAULT_WATCHER_LINGER_MS;

  const states = new Map<string, BundleState>();
  const byName = new Map<string, PrecookedBundleConfig>();
  const declaredKeys: string[] = [];
  const names: string[] = new Array(bundles.length);
  // Materialize effective configs: per-bundle `prebuild` wins, else
  // handle-level `options.prebuild`. Other fields untouched.
  const effectiveBundles: PrecookedBundleConfig[] = new Array(bundles.length);
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    const effective =
      b.prebuild !== undefined || options.prebuild === undefined ? b : { ...b, prebuild: options.prebuild };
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
  const explicitRoot = options.projectRoot !== undefined ? resolvePath(options.projectRoot) : undefined;
  const rootWalkStart = explicitRoot ?? process.cwd();
  const rootInfo = findProjectRootSync(rootWalkStart);
  const projectRoot =
    explicitRoot ?? rootInfo.gitRoot ?? (rootInfo.rootPackageJson ? dirname(rootInfo.rootPackageJson) : rootWalkStart);

  // NOT under `.vite/` — vitest 2.x's vite-node rewrites ids whose path
  // includes its deps cache dir, mangling our bundle locations.
  const cacheDir = options.cacheDir ?? join(projectRoot, "node_modules/.precooked");

  const getProjectMarkers = memoizePromise(() =>
    resolveProjectMarkers(projectRoot, rootInfo, cacheDir, options.extraConfigFiles)
  );

  const getContextDigest = memoizePromise(async () => {
    const [rolldownNs, projectMarkers] = await Promise.all([loadRolldown(), getProjectMarkers()]);
    return computeContextDigest({
      globalConfigure: options.rolldown,
      globalExtraFingerprint: options.extraFingerprint,
      handleTransitivePackages: options.transitivePackages,
      projectMarkers,
      rolldownVersion: (rolldownNs as { VERSION?: string }).VERSION ?? "",
    });
  });

  const getExtraInputFiles = memoizePromiseByKey<readonly string[]>((name) =>
    resolveFilesSupplier(byName.get(name)?.extraInputFiles, projectRoot)
  );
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

  // Pre-warm rolldown in the background — hides its ~23ms load behind
  // vite config evaluation. fast-fs-hash is already resident: the static
  // `findProjectRootSync` import loaded its native addon above.
  void loadRolldown().catch(() => undefined);
  for (let i = 0, len = bundles.length; i < len; ++i) {
    if ((bundles[i] as PrecookedBundleConfig).subpaths) {
      void loadResolverFactory().catch(() => undefined);
      break;
    }
  }

  // Singleton subpath resolver; see loadResolverFactory for rationale.
  const resolveSubpath = async (importerDir: string, specifier: string): Promise<string | undefined> => {
    const resolver = await loadResolverFactory();
    const result = await resolver.async(importerDir, specifier);
    return result.error ? undefined : result.path;
  };

  // Hoist handle-level options read on every build into locals.
  const onBuiltCb = options.onBundleBuilt;
  const onErrorCb = options.onBundleError;
  const globalRolldown = options.rolldown;
  const globalTransitivePackages = options.transitivePackages;
  const globalSourceMaps = options.sourceMaps;

  /**
   * Build a bundle once. `fromWatch=true` means the trigger was a watch
   * event (vs. initial resolve / manual invalidate).
   */
  const buildOnce = async (cfg: PrecookedBundleConfig, fromWatch: boolean): Promise<BuiltBundle> => {
    const startedAt = performance.now();
    const cfgName = cfg.name;
    // Per-build reader — memo dies with the build, so post-edit
    // rebuilds see fresh package.json content.
    const readNearestPackageJson = createPackageJsonReader();
    logger?.debug?.("build start", { name: cfgName, fromWatch });
    try {
      const [expanded, extraInputs, projectMarkers, contextDigest] = await Promise.all([
        expandSubpaths(cfg, resolveSubpath, readNearestPackageJson),
        getExtraInputFiles(cfgName),
        getProjectMarkers(),
        getContextDigest(),
      ]);
      const sourceMaps = resolveSourceMaps(cfg.sourceMaps, globalSourceMaps);
      const built = await resolveWithCache(expanded, {
        cacheDir,
        skipCacheCheck: expanded.cache === false,
        globalConfigure: globalRolldown,
        handleTransitivePackages: globalTransitivePackages,
        sourceMaps,
        extraInputs,
        projectMarkers,
        contextDigest,
        readNearestPackageJson,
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
      throw err;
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

  const ensureState = (name: string): BundleState => {
    const existing = states.get(name);
    if (existing) {
      return existing;
    }
    const cfg = requireBundle(name);
    const initial = buildOnce(cfg, /* fromWatch */ false);
    const st: BundleState = {
      cfg,
      current: initial,
      latest: undefined,
      subscriptions: [],
      watching: false,
      rebuildTimer: undefined,
      lingerTimer: undefined,
    };
    states.set(name, st);
    initial
      .then((built) => {
        if (states.get(name) === st) {
          st.latest = built;
          // First build done — arm the watcher if anyone subscribed while
          // it was still building (or before it started).
          if (listenerCount(name) > 0) {
            void startWatching(name);
          }
        }
      })
      .catch(() => {
        // Drop failed state so the next call retries — a transient
        // mid-edit syntax error otherwise poisons the cache for the
        // run. The errored promise still surfaces to its awaiter.
        if (states.get(name) === st) {
          states.delete(name);
        }
      });
    return st;
  };

  const unsubscribeAll = (subs: readonly ParcelWatcherNs.AsyncSubscription[]): Promise<unknown> =>
    Promise.all(subs.map((s) => s.unsubscribe().catch(() => undefined)));

  const watchRootsFor = async (inputFiles: ReadonlySet<string>): Promise<string[]> => {
    if (inputFiles.size === 0) {
      return [];
    }
    const { findCommonRootPath } = await loadFastFsHash();
    const root = findCommonRootPath(inputFiles);
    return root ? [root] : [];
  };

  /** True once the state was deleted, disposed, or lost all listeners. */
  const watchAborted = (st: BundleState, name: string): boolean =>
    disposed || states.get(name) !== st || listenerCount(name) === 0;

  const startWatching = async (name: string): Promise<void> => {
    const st = states.get(name);
    // `watching` reserved synchronously so two concurrent starts (e.g. the
    // ensureState arm racing a fresh _subscribe) can't double-subscribe.
    if (!st || st.watching || resolveWatchSetting(st.cfg) === false || watchAborted(st, name)) {
      return;
    }
    st.watching = true;
    let built: BuiltBundle;
    try {
      built = await st.current;
    } catch {
      st.watching = false; // build failed; nothing to watch yet
      return;
    }
    if (watchAborted(st, name)) {
      st.watching = false;
      return;
    }

    const roots = await watchRootsFor(built.inputFiles);

    const onEvents: ParcelWatcherNs.SubscribeCallback = (err, events) => {
      if (err || disposed) {
        return;
      }
      // Read the LATEST inputFiles each time — the first build's set would miss
      // files added by later rebuilds; fall back to it until st.latest is set.
      const inputFiles = st.latest?.inputFiles ?? built.inputFiles;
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
      if (st.rebuildTimer) {
        clearTimeout(st.rebuildTimer);
      }
      st.rebuildTimer = setTimeout(() => {
        st.rebuildTimer = undefined;
        if (disposed || states.get(name) !== st) {
          return;
        }
        const next = buildOnce(st.cfg, /* fromWatch */ true);
        st.current = next;
        next
          .then(async (nextBuilt) => {
            if (disposed || states.get(name) !== st) {
              return;
            }
            st.latest = nextBuilt;
            const listeners = listenersByName.get(name);
            if (listeners) {
              for (const cb of listeners) {
                try {
                  cb(nextBuilt);
                } catch {
                  /* listener errors must not break the watcher */
                }
              }
            }
            // Re-subscribe if the watch root set shifted (parcel/watcher
            // can't add files to an existing subscription).
            const nextRoots = await watchRootsFor(nextBuilt.inputFiles);
            if (nextRoots.length !== roots.length || nextRoots[0] !== roots[0]) {
              void resubscribe(name);
            }
          })
          .catch(() => {
            // Build failure on rebuild: keep serving the previous bundle.
          });
      }, rebuildDebounceMs);
    };

    try {
      const watcher = await loadParcelWatcher();
      if (watchAborted(st, name)) {
        st.watching = false;
        return;
      }
      const subs = await Promise.all(roots.map((root) => watcher.subscribe(root, onEvents)));
      if (watchAborted(st, name)) {
        await unsubscribeAll(subs);
        st.watching = false;
        return;
      }
      st.subscriptions.push(...subs);
    } catch {
      // Watcher failed to start; bundle stays usable without live updates.
      st.watching = false;
    }
  };

  const stopWatching = async (st: BundleState): Promise<void> => {
    st.watching = false;
    if (st.rebuildTimer) {
      clearTimeout(st.rebuildTimer);
      st.rebuildTimer = undefined;
    }
    const subs = st.subscriptions;
    st.subscriptions = [];
    await unsubscribeAll(subs);
  };

  const resubscribe = async (name: string): Promise<void> => {
    const st = states.get(name);
    if (!st) {
      return;
    }
    await stopWatching(st);
    if (disposed || listenerCount(name) === 0) {
      return;
    }
    await startWatching(name);
  };

  /** Drop in-memory state for a bundle. Idempotent. */
  function _invalidateName(name: string): void {
    const st = states.get(name);
    if (!st) {
      return;
    }
    if (st.lingerTimer) {
      clearTimeout(st.lingerTimer);
      st.lingerTimer = undefined;
    }
    void stopWatching(st);
    states.delete(name);
  }

  const handle: PrecookedBundlesHandle = {
    id: Symbol("PrecookedBundlesHandle"),
    bundles: effectiveBundles,
    projectRoot,
    cacheDir,
    _names: names,
    _declaredKeys: declaredKeys,

    invalidate(target?: string | InvalidateByFile): void {
      if (disposed) {
        return;
      }
      if (target === undefined) {
        // Snapshot keys: _invalidateName mutates the map.
        for (const n of [...states.keys()]) {
          _invalidateName(n);
        }
        return;
      }
      if (typeof target === "string") {
        requireBundle(target);
        _invalidateName(target);
        return;
      }
      const filePath = isAbsolute(target.filePath) ? target.filePath : resolvePath(projectRoot, target.filePath);
      for (const [name, st] of states) {
        if (st.latest?.inputFiles.has(filePath)) {
          _invalidateName(name);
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
      // Matches every artifact for the named bundle(s):
      // `<name>.<fp10>.{fsh, precook.mjs, precook.mjs.map}`.
      let entries: string[];
      try {
        entries = await readdir(cacheDir);
      } catch {
        return 0;
      }
      const namesAlt = targets.map(escapeRegex).join("|");
      const artifactRe = new RegExp(
        `^(?:${namesAlt})\\.[0-9a-f]{${FP_HEX_LENGTH}}\\.(?:fsh|${PRECOOK_INFIX}\\.mjs(?:\\.map)?)$`
      );
      let removed = 0;
      const unlinks: Array<Promise<void>> = [];
      for (let i = 0, len = entries.length; i < len; ++i) {
        const file = entries[i] as string;
        if (artifactRe.test(file)) {
          unlinks.push(
            unlink(join(cacheDir, file))
              .then(() => {
                removed += 1;
              })
              .catch(() => undefined)
          );
        }
      }
      await Promise.all(unlinks);
      return removed;
    },

    async warmup(): Promise<readonly BuiltBundle[]> {
      if (disposed) {
        throw new Error("precooked: handle has been disposed");
      }
      return Promise.all(names.map((n) => handle.resolve(n)));
    },

    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      listenersByName.clear();
      const tasks: Array<Promise<void>> = [];
      for (const st of states.values()) {
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
          st.lingerTimer = undefined;
        }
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
      requireBundle(name);
      let set = listenersByName.get(name);
      if (!set) {
        set = new Set();
        listenersByName.set(name, set);
      }
      set.add(listener);
      // Do NOT build here — subscribing is passive. A bundle builds lazily
      // on first `resolve()`; that build arms the watcher. If it's already
      // built, arm now (and cancel any pending linger teardown).
      const st = states.get(name);
      if (st) {
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
          st.lingerTimer = undefined;
        }
        void startWatching(name);
      }
      return () => {
        const current = listenersByName.get(name);
        if (!current) {
          return;
        }
        if (!current.delete(listener) || current.size > 0) {
          return;
        }
        // Last listener gone — linger before tearing the watcher down so a
        // fast re-subscribe (vite reload) doesn't churn it.
        const s = states.get(name);
        if (!s) {
          return;
        }
        if (s.lingerTimer) {
          clearTimeout(s.lingerTimer);
        }
        s.lingerTimer = setTimeout(() => {
          s.lingerTimer = undefined;
          if (!disposed && listenerCount(name) === 0) {
            void stopWatching(s);
          }
        }, watcherLingerMs);
        s.lingerTimer.unref?.();
      };
    },
  };

  return handle;
}
