import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";

import type { FileHashCache } from "fast-fs-hash";
import { digestString, escapeGlob, findProjectRootSync, hashToHex, removeFiles } from "fast-fs-hash";

import { drainBackground, memoizePromise, memoizePromiseByKey } from "./async-utils.ts";
import { expandSubpaths } from "./build-bundle.ts";
import type { BundleCacheSlot } from "./cache.ts";
import { resolveWithCache } from "./cache.ts";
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
} from "./define-bundles-types.ts";
import { addDependent, buildDependencyGraph } from "./dependency-graph.ts";
import { computeContextDigest } from "./fingerprint.ts";
import { loadPrecookedVersion, loadResolverCtor, loadRolldownVersion } from "./lazy-loaders.ts";
import { defaultLoggerEnabled, PrecookedDefaultLogger } from "./logger.ts";
import {
  clearLiveEntries,
  clearWorkerManifestClaims,
  registerDeclaredBundles,
  sweepCacheDir,
  writeNodeEntry,
} from "./node-entry.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { inputFilesContain, realpathAllowingMissing } from "./path-utils.ts";
import { resolveFilesSupplier, resolveProjectMarkers } from "./project-markers.ts";
import { resolveShareSourceText, resolveSourceMaps, resolveWatchSetting } from "./resolve-options.ts";

/** Both name a directory, so both are held to what a directory name may safely contain. */
function validSegment(option: string, value: string): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.replace(/[^\w.-]+/g, "")) {
    throw new Error(
      `definePrecookedBundles: \`${option}\` must be a non-empty string of word characters, \`.\` or \`-\` (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

/** Coalesces flurries of save events (atomic-write-rename, multi-file refactors). */
const DEFAULT_REBUILD_DEBOUNCE_MS = 30;
/** Keep the watcher alive briefly so vite config reloads don't churn it. */
const DEFAULT_WATCHER_LINGER_MS = 200;

/**
 * Declare a set of precooked bundles. Returns a handle passable to one
 * or more {@link precooked} plugin instances. Validation only — no I/O,
 * no builds; everything async runs inside the handle.
 */
export function definePrecookedBundles(
  bundles: readonly PrecookedBundleConfig[],
  options: DefinePrecookedBundlesOptions,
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

  // NOT under `.vite/`, which vite and vitest own for their own caches.
  // Canonicalized because it seeds the cache root, which is compared against
  // realpath'd input paths: a raw `/var/...` here shares no prefix with the
  // `/private/var/...` inputs, collapsing the root to the cache dir itself.
  const cacheRoot = realpathAllowingMissing(options.cacheDir ?? join(projectRoot, "node_modules/.precooked"));

  // Settled here so `cacheDir` is a real path for the whole life of the handle — `precookedSetup`
  // hands vitest a path from sync config code, and nothing may await to name a directory.
  const id = validSegment("id", options.id);
  // NODE_ENV by default, which is what makes dev and prod separate WARM caches without anyone opting
  // in — the alternative is one entry the two evict from each other on every switch.
  const profile = validSegment("profile", options.profile ?? process.env.NODE_ENV ?? "default");
  const runtimeSources = readRuntimeSources();
  /**
   * Everything this handle writes lives here, and nothing of it lives anywhere else. Runtime sources get a folder
   * per set, so their builds are kept apart from the plain ones and from another set's.
   */
  const cacheDir =
    runtimeSources.size === 0
      ? join(cacheRoot, id, profile)
      : join(
          cacheRoot,
          id,
          `${profile}~runtime-${hashToHex(digestString([...runtimeSources].sort().join("\0"))).slice(0, 12)}`,
        );

  const getProjectMarkers = memoizePromise(() =>
    resolveProjectMarkers(projectRoot, rootInfo, options.extraConfigFiles),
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
    resolveFilesSupplier(byName.get(name)?.extraInputFiles, projectRoot),
  );

  const { siblingsByName, siblingPackagesByName } = buildDependencyGraph(effectiveBundles);
  /**
   * Reverse edges: who has to be told when this bundle rebuilds. Empty until a build meets a
   * cross-bundle import — the graph is discovered, not declared, so nothing here is known up front.
   */
  const dependentsOf = new Map<string, string[]>();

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
    name: string,
  ): Promise<string | undefined> =>
    resolveWithConditions(importerDir, specifier, target, undefined, conditionsOf(name));

  /** The handle default, for a name none of these bundles declares — unreachable today, and still
   *  the right answer if it ever is. */
  const defaultConditions = resolveConditions(undefined, options.conditions);
  const conditionsOf = (name: string): ResolvedConditions => conditionsByName.get(name) ?? defaultConditions;

  // Hoist handle-level options read on every build into locals.
  const onBuiltCb = options.onBundleBuilt;
  const onErrorCb = options.onBundleError;
  const globalRolldown = options.rolldown;
  const globalTransitivePackages = options.transitivePackages;
  const globalSourceMaps = options.sourceMaps;

  /**
   * Materialize the proxies a dependent's artifact imports. Every resolve, cache hit included: the
   * dependent's artifact outlives its own build, so a fully cached run must still put these on disk.
   *
   * Every expanded entry, unconditionally — not just what some build statically imported. A specifier
   * with no proxy is one nothing can resolve by name: it costs a vite round-trip where it could have
   * been external, and a runtime `import(computed)` reaches the real package instead of the artifact,
   * which is a second instance with no error to say so. `subpaths` is the package's own `exports`
   * surface, so this is a handful of small files, not the whole module graph.
   */
  const writeNodeEntries = async (built: BuiltBundle): Promise<void> => {
    const writes: Promise<string>[] = [];
    for (const specifier of built.subpaths.keys()) {
      writes.push(writeNodeEntry(cacheDir, handle.token, built, specifier));
    }
    await Promise.all(writes);
  };

  /**
   * Build a bundle once. `fromWatch=true` means the trigger was a watch
   * event (vs. initial resolve / manual invalidate). `target` is in the
   * fingerprint, so each target's artifact is separate on disk.
   */
  const buildOnce = async (
    cfg: PrecookedBundleConfig,
    fromWatch: boolean,
    target: PrecookedTarget,
    cacheSlot: BundleCacheSlot,
  ): Promise<BuiltBundle> => {
    const startedAt = performance.now();
    const cfgName = cfg.name;
    // Per-build reader — memo dies with the build, so post-edit
    // rebuilds see fresh package.json content. The resolver memos are dropped for the same
    // reason: a dev server outlives an `npm install`, and a stale "does not resolve" with it.
    // A watch rebuild or an explicit invalidate means something on disk actually moved, and only
    // then are the resolver instances thrown away too — oxc caches manifests inside them.
    const readNearestPackageJson = createPackageJsonReader();
    if (fromWatch || resolversSuspect) {
      clearResolutionMemos();
    }
    resolversSuspect = false;
    // Filled by the externals plugin as it meets cross-bundle imports: the proxies this build imports,
    // which are tracked as its inputs so the owner moving its artifact misses the cache here.
    const autoDependencyProxies = new Set<string>();
    const siblings = siblingsByName.get(cfgName);
    const siblingEntry = siblings
      ? async (specifier: string, owner: string): Promise<string> => {
          // The reverse edge, so the owner's watch rebuild reaches this bundle. Recorded on discovery
          // rather than after the build: a build that fails still leaves a dependent importing the
          // owner, and the edge is a fact about the graph either way.
          addDependent(dependentsOf, owner, cfgName);
          // Built, not merely derived: this build is about to record the proxy as one of its inputs,
          // and a tracked file that does not exist yet is a file that APPEARS by the next run — one
          // wasted rebuild of every dependent, every time the cache is cold. Memoized per bundle, so a
          // sibling already building is awaited rather than built again.
          const ownerBuilt = await handle.resolve(owner, target);
          const file = await writeNodeEntry(cacheDir, handle.token, ownerBuilt, specifier);
          autoDependencyProxies.add(file);
          return file;
        }
      : undefined;
    const siblingPackages = siblingPackagesByName.get(cfgName);
    // The deep-import twin of `siblingEntry`: same edge, same proxy directory, but the module is one
    // the owner merely REACHES, so only its cherry-pick walk can name it. `undefined` when that walk
    // never got there, which leaves the decision to `transitivePackages` and warns below.
    const siblingModule = siblingPackages
      ? async (specifier: string, owner: string, file: string): Promise<string | undefined> => {
          addDependent(dependentsOf, owner, cfgName);
          const ownerBuilt = await handle.resolve(owner, target);
          try {
            const proxy = await writeNodeEntry(cacheDir, handle.token, ownerBuilt, specifier, file);
            autoDependencyProxies.add(proxy);
            return proxy;
          } catch {
            return undefined;
          }
        }
      : undefined;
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
        siblingSpecifiers: siblings,
        siblingEntry,
        siblingPackages,
        siblingModule,
        onUndeclaredSubpath: (specifier, owner, reason) =>
          logger?.warn?.(
            `${specifier} reaches inside a package bundle ${JSON.stringify(owner)} owns, but ${reason}. ` +
              `It is therefore resolved on its own here — inlined, or externalized to the file itself — ` +
              `which leaves this graph with a SECOND copy of that package, its module state separate ` +
              `from the artifact everything else loads. Nothing downstream can detect that: both copies ` +
              `work. Fix it by declaring the subpath in ${JSON.stringify(owner)}'s \`entries\`, turning on ` +
              `its \`subpaths\`, or importing through a specifier it already declares.`,
            { name: cfgName, specifier, owner },
          ),
        autoDependencyProxies,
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
        runtimeSources,
        logger,
      });
      // Before reporting done: an artifact that imports a proxy nobody has written yet fails at load,
      // not at build. The proxies this bundle IMPORTS are already on disk — `siblingEntry` wrote each
      // one as it met it — so what is left is the ones anything downstream will import from us.
      await writeNodeEntries(built);
      // After a build rather than at handle creation: by now every declaration is registered, and a
      // cache dir nothing ever builds into has nothing to collect.
      sweepCacheDir(cacheDir);
      const durationMs = performance.now() - startedAt;
      logger?.info?.("build complete", {
        name: cfgName,
        durationMs: Math.round(durationMs),
        fromCache: built.fromCache,
        fromWatch,
      });
      if (onBuiltCb) {
        invokeUserCallback("onBundleBuilt", () =>
          onBuiltCb(built, { name: cfgName, durationMs, fromCache: built.fromCache, fromWatch }),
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
    const cacheSlot: BundleCacheSlot = { cache: null, record: "none" };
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
    emit(key, nextBuilt);
    // The watched set needs no maintenance here: it IS the cache's tracked set,
    // which the build just replaced, and the cache keeps its watcher in step.
    notifyDependents(st.name, st.target);
  };

  /** Hand `built` to everything subscribed to `key`. */
  const emit = (key: string, built: BuiltBundle): void => {
    const listeners = listenersByKey.get(key);
    if (listeners) {
      for (const cb of listeners) {
        try {
          cb(built);
        } catch {
          /* listener errors must not break the watcher */
        }
      }
    }
  };

  /**
   * Tell every bundle downstream of `name` to reload — NOT to rebuild. A dependent imports this bundle
   * externally, at a proxy path that survives its every content and export change, so its own artifact
   * is still correct; it only has to stop serving the copy its workers already loaded. Its watcher will
   * never say so itself, since artifacts live in `cacheDir` and that is ignored by design.
   */
  const notifyDependents = (name: string, target: PrecookedTarget, seen?: Set<string>): void => {
    const dependents = dependentsOf.get(name);
    for (let i = 0, len = dependents?.length ?? 0; i < len; ++i) {
      const dependent = (dependents as string[])[i] as string;
      const depState = states.get(stateKey(dependent, target));
      if (depState?.latest) {
        emit(stateKey(dependent, target), depState.latest);
        // Guarded rather than assumed acyclic: only DECLARED cycles are rejected up front, and this
        // graph also carries auto-wired edges, discovered one build at a time.
        const visited = seen ?? new Set<string>([name]);
        if (visited.has(dependent)) {
          continue;
        }
        visited.add(dependent);
        notifyDependents(dependent, target, visited);
      }
    }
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
      // Listed files are watched through their own folders alone, so a non-input file
      // never wakes JS and a bundle spanning node_modules + src doesn't escalate
      // to watching the whole project. Debouncing and coalescing are the
      // watcher's too — an async onChange is awaited, so rebuilds can't overlap.
      cache.watch({
        debounceMs: rebuildDebounceMs,
        // One rebuild per git operation (a checkout, a rebase), never one of a half-switched tree.
        waitForGit: true,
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
        return;
      }
    } catch (err) {
      // Watcher failed to start; bundle stays usable without live updates.
      logger?.error?.("watcher failed to start", err, { name: st.name });
      st.watching = false;
      return;
    }
    await rebuildIfMovedWhileArming(st, key, cache);
    if (!watchAborted(st, key)) {
      logger?.debug?.("watcher started", { name: st.name });
    }
  };

  /** An input edited between the build's read and the watcher's baseline is no event; once the baseline exists the
   *  cache's `open()` re-stats every input against the manifest the build certified and says whether one changed. A
   *  build with no manifest of its own has nothing to compare; one older than its sources (`stale`) is rebuilt. */
  const rebuildIfMovedWhileArming = async (st: BundleState, key: string, cache: FileHashCache): Promise<void> => {
    const watcher = cache.watcher;
    if (!watcher) {
      return;
    }
    watcher.pause(); // the check and its rebuild run alone; what changes meanwhile is delivered after
    try {
      await watcher.flush(); // the baseline is taken, and what came after it was delivered and rebuilt
      const record = st.cacheSlot.record;
      if (watchAborted(st, key) || record === "none") {
        return;
      }
      let moved = record === "stale";
      if (!moved) {
        const session = await cache.open();
        moved = session.status === "changed";
        session.close();
      }
      if (moved && !watchAborted(st, key)) {
        await rebuildFromWatch(st, key);
      }
    } catch (err) {
      logger?.error?.("watcher start check failed", err, { name: st.name });
    } finally {
      watcher.resume();
    }
  };

  const stopWatching = (st: BundleState): void => {
    st.watching = false;
    if (st.cacheSlot.cache?.watching) {
      st.cacheSlot.cache.closeWatcher();
      logger?.debug?.("watcher stopped", { name: st.name });
    }
  };

  /** An invalidation says "something changed" without saying what: assume a manifest did, so the
   *  next build rebuilds the resolvers rather than trusting oxc's cache of the old one. */
  let resolversSuspect = false;

  // No cascade to dependents: they import this bundle externally, at a proxy path that outlives its
  // every rebuild, so their own artifacts stay correct. Watch mode tells them to reload — see
  // `notifyDependents` — and that is all they need.
  /** Drop in-memory state for one state key. Idempotent. */
  function _invalidateKey(key: string): void {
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

  /**
   * After `invalidate()` dropped `st`, build it again at once when something listens (a dev server serving it), and
   * hand the build over as a watch rebuild does: no import would ask for it, the plugin answering from its records.
   */
  function _rebuildForListeners(st: BundleState): void {
    const key = stateKey(st.name, st.target);
    if (listenerCount(key) === 0) {
      return;
    }
    const next = ensureState(st.name, st.target);
    next.current.then(
      (built) => {
        if (!disposed && states.get(key) === next) {
          emit(key, built);
          notifyDependents(st.name, st.target);
        }
      },
      () => undefined, // a failed build is the next resolve()'s to report
    );
  }

  const handle: PrecookedBundlesHandle = {
    id,
    token: Symbol("PrecookedBundlesHandle"),
    bundles: effectiveBundles,
    projectRoot,
    cacheDir,
    _logger: logger,
    // On by default, in every runtime rather than only where it pays: guessing from `process.env.VITEST`
    // meant the answer depended on which module got evaluated first, and the cost it was avoiding is not
    // real — a single-process `vite dev` has already opened the addon for its own cache, so the hooks
    // are a map lookup there and the sharing is simply worth nothing rather than costing something.
    registerHooks: options.registerHooks ?? true,
    shareSourceText: resolveShareSourceText(options.shareSourceText, projectRoot),
    shareResolutions: options.shareResolutions ?? true,
    externalizeEntries: options.externalizeEntries ?? true,
    _names: names,
    _declaredKeys: declaredKeys,
    _setupStubs: new Map(),

    invalidate(target?: string | InvalidateByFile): void {
      if (disposed) {
        return;
      }
      resolversSuspect = true;
      let dropped: BundleState[];
      if (target === undefined) {
        dropped = Array.from(states.values());
      } else if (typeof target === "string") {
        requireBundle(target);
        dropped = Array.from(states.values()).filter((st) => st.name === target);
      } else {
        const filePath = isAbsolute(target.filePath) ? target.filePath : resolvePath(projectRoot, target.filePath);
        dropped = Array.from(states.values()).filter((st) => {
          const files = st.latest?.inputFiles;
          return files !== undefined && inputFilesContain(files, filePath);
        });
      }
      for (const st of dropped) {
        _invalidateKey(stateKey(st.name, st.target));
      }
      for (const st of dropped) {
        _rebuildForListeners(st);
      }
    },

    async invalidateDisk(name?: string): Promise<number> {
      if (name !== undefined) {
        requireBundle(name);
      }
      // Drop in-memory state first so the next resolve() rebuilds
      // instead of returning a BuiltBundle whose `file` we're unlinking.
      resolversSuspect = true;
      const targets = name === undefined ? names : [name];
      const dropped = Array.from(states.values()).filter((st) => targets.includes(st.name));
      for (const n of targets) {
        _invalidateName(n);
      }
      // One native pass over the dir instead of readdir + RegExp + N unlinks. Tolerant of a missing
      // cacheDir, and never touches another bundle's directory.
      const { deleted } = await removeFiles(cacheDir, { unit: "dir", match: targets.map(escapeGlob) });
      // Only now: a rebuild writing into the directories being removed would lose its artifact.
      for (const st of dropped) {
        _rebuildForListeners(st);
      }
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
      // Nothing else drops them: they are held per cache dir, which outlives any one handle. The
      // entries as well as the claims — left behind they keep being published and keep being pinned
      // by the sweep, and a watch session disposes a handle per config reload.
      clearWorkerManifestClaims(cacheDir, handle.token);
      clearLiveEntries(cacheDir, handle.token);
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
      // What the synchronous form cannot do: a sweep already in flight is still unlinking inside the
      // cache dir, so a caller that deletes it right after would race an unlink walking it.
      await drainBackground();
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

  // Before anything can resolve, so the orphan sweep never reads a declared-but-unbuilt bundle of ours
  // as abandoned. Dropped again by `clearLiveEntries` on dispose.
  registerDeclaredBundles(cacheDir, handle.token, names);

  return handle;
}

/**
 * `PRECOOKED_RUNTIME_SOURCES`: a JSON array of files (absolute, or relative to the working directory) whose modules
 * read and run their current text when the artifact runs, instead of the text the build saw. Empty when unset or
 * unreadable.
 */
function readRuntimeSources(): ReadonlySet<string> {
  const raw = process.env.PRECOOKED_RUNTIME_SOURCES;
  if (!raw) {
    return new Set();
  }
  try {
    const list: unknown = JSON.parse(raw);
    // Relative to the working directory, as a tool running in another copy of the project names them.
    return new Set(
      Array.isArray(list)
        ? list.filter((f) => typeof f === "string").map((f) => realpathAllowingMissing(resolvePath(f)))
        : [],
    );
  } catch {
    return new Set();
  }
}
