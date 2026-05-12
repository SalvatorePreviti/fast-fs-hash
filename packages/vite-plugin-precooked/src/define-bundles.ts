/**
 * Bundle handle: build lifecycle, watcher state machine, subscriptions.
 *
 * The handle owns one rolldown build per bundle, deduped by name across
 * any number of vite plugin instances that reference it. It also owns
 * the parcel-watcher subscriptions for watch-enabled bundles (started
 * lazily on first subscriber, torn down with a small linger after the
 * last subscriber leaves so brief vite handoffs don't churn the watcher).
 */

import { readdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import type ParcelWatcherNs from "@parcel/watcher";
import { findProjectRootSync } from "fast-fs-hash";
import { expandSubpaths } from "./build-bundle.ts";
import { FP_HEX_LENGTH, PRECOOK_INFIX, resolveWithCache } from "./cache.ts";
import type {
  BuiltBundle,
  DefinePrecookedBundlesOptions,
  InvalidateByFile,
  PrecookedBundleConfig,
  PrecookedBundleListener,
  PrecookedBundlesHandle,
} from "./define-bundles-types.ts";
import { computeContextDigest } from "./fingerprint.ts";
import { loadFastFsHash, loadParcelWatcher, loadResolverFactory, loadRolldown } from "./lazy-loaders.ts";
import { defaultLoggerEnabled, hasLoggerLevel, PrecookedDefaultLogger } from "./logger.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { escapeRegex, isUnderNodeModules, safeRealpath } from "./path-utils.ts";
import type { FilesSupplier, ProjectMarkers } from "./project-markers.ts";
import { resolveFilesSupplier, resolveProjectMarkers } from "./project-markers.ts";

// Defaults — overridable via DefinePrecookedBundlesOptions.
//
// Debounce file change → rebuild so a flurry of editor-save events
// (atomic-write-then-rename, multi-file refactors) coalesces into one.
const DEFAULT_REBUILD_DEBOUNCE_MS = 30;
// When the last subscriber leaves, keep the watcher alive briefly so
// vite config reloads / workspace re-attaches don't churn it.
const DEFAULT_WATCHER_LINGER_MS = 200;

/**
 * Decide whether a bundle's watcher should run. Explicit `cfg.watch`
 * wins; otherwise default to `true` only if some entry lives outside
 * `node_modules` (vendor packages don't change mid-session — saving
 * the per-watch-event cost).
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

/**
 * Declare a stable set of precooked bundles. Returns a handle that can
 * be passed to one or more {@link precooked} plugin instances.
 *
 * Pure synchronous validation only — does not read package.json, does
 * not run the resolver, does not start any builds. All async work
 * happens lazily inside the handle's `resolve(name)`.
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
    /** Linger timer scheduled when listener count drops to zero. */
    lingerTimer: NodeJS.Timeout | undefined;
  }

  const rebuildDebounceMs = options.watchDebounceMs ?? DEFAULT_REBUILD_DEBOUNCE_MS;
  const watcherLingerMs = options.watchLingerMs ?? DEFAULT_WATCHER_LINGER_MS;

  const states = new Map<string, BundleState>();
  const byName = new Map<string, PrecookedBundleConfig>();
  const declaredKeys: string[] = [];
  const names: string[] = new Array(bundles.length);
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    byName.set(b.name, b);
    names[i] = b.name;
    const keys = Object.keys(b.entries);
    for (let j = 0, kLen = keys.length; j < kLen; ++j) {
      declaredKeys.push(keys[j] as string);
    }
  }
  // Resolve the project root ONCE at handle construction. All four
  // cwd-like call sites (cacheDir default, project-markers walk,
  // extraInputFiles supplier, invalidate({filePath}) resolution) flow
  // through this anchor — `process.cwd()` is the wrong default for
  // monorepos, IDE-launched tests, or any flow that doesn't run
  // `vitest`/`vite` from the project root.
  //
  // If the user didn't pass `projectRoot`, walk up from cwd via
  // fast-fs-hash to find the nearest `.git` ancestor, falling back to
  // the directory of the nearest `package.json`. The walk caps depth
  // (128) and bails at $HOME, so this is bounded and cheap (~5ms on
  // a warm filesystem). Synchronous on purpose: we need this before
  // anything else, and async would force `definePrecookedBundles` to
  // become a Promise.
  const projectRoot =
    options.projectRoot !== undefined
      ? resolvePath(options.projectRoot)
      : (() => {
          const cwd = process.cwd();
          const found = findProjectRootSync(cwd);
          return found.gitRoot ?? (found.rootPackageJson ? dirname(found.rootPackageJson) : cwd);
        })();

  // Cache lives at `<projectRoot>/node_modules/.precooked/` — NOT under
  // `.vite/` because vitest 2.x's vite-node would false-match the path
  // against its built-in deps-cache handler that rewrites our bundle
  // ids by joining them under the project root.
  const cacheDir = options.cacheDir ?? join(projectRoot, "node_modules/.precooked");

  // Project markers (root package.json + tsconfig + extraConfigFiles)
  // are identical across every bundle in the handle — memoize at handle
  // scope: one filesystem walk, one FileHashCache, one digest.
  // On rejection, drop the memo so the next caller retries — otherwise
  // a transient FS hiccup poisons the handle for its lifetime.
  let projectMarkersPromise: Promise<ProjectMarkers> | undefined;
  const getProjectMarkers = (): Promise<ProjectMarkers> => {
    if (!projectMarkersPromise) {
      const p = resolveProjectMarkers(projectRoot, cacheDir, options.extraConfigFiles);
      p.catch(() => {
        if (projectMarkersPromise === p) {
          projectMarkersPromise = undefined;
        }
      });
      projectMarkersPromise = p;
    }
    return projectMarkersPromise;
  };

  // Precompute the handle-level fingerprint prefix once; per-bundle
  // fingerprint then only hashes its own per-bundle fields plus this.
  let contextDigestPromise: Promise<string> | undefined;
  const getContextDigest = (): Promise<string> => {
    if (!contextDigestPromise) {
      const p = getProjectMarkers().then((projectMarkers) =>
        computeContextDigest({
          globalConfigure: options.rolldown,
          globalExtraFingerprint: options.extraFingerprint,
          handleTransitivePackages: options.transitivePackages,
          projectMarkers,
        })
      );
      p.catch(() => {
        if (contextDigestPromise === p) {
          contextDigestPromise = undefined;
        }
      });
      contextDigestPromise = p;
    }
    return contextDigestPromise;
  };

  // Per-bundle memo for the user's extraInputFiles supplier.
  const extraInputsByName = new Map<string, Promise<readonly string[]>>();
  const getExtraInputFiles = (name: string, supplier: FilesSupplier | undefined): Promise<readonly string[]> => {
    let cached = extraInputsByName.get(name);
    if (!cached) {
      cached = resolveFilesSupplier(supplier, projectRoot);
      cached.catch(() => {
        if (extraInputsByName.get(name) === cached) {
          extraInputsByName.delete(name);
        }
      });
      extraInputsByName.set(name, cached);
    }
    return cached;
  };
  let disposed = false;

  // Resolved logger: user-provided wins; otherwise, install the default
  // console.error-based debug logger if `PRECOOKED_DEBUG=1`. When
  // neither applies, `logger` stays undefined and the call sites
  // short-circuit on `hasLoggerLevel`.
  const logger = options.logger ?? (defaultLoggerEnabled() ? new PrecookedDefaultLogger() : undefined);
  const hasDebug = hasLoggerLevel(logger, "debug");
  const hasInfo = hasLoggerLevel(logger, "info");
  const hasError = hasLoggerLevel(logger, "error");

  /** Invoke a user callback, swallow throws (and route them to logger.error). */
  const invokeUserCallback = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      if (hasError) {
        logger?.error?.(`user ${label} callback threw`, err);
      }
    }
  };

  // Pre-warm native addons in the background. `definePrecookedBundles`
  // is typically called at vite-config load time; the first
  // `resolve()` lands microseconds later. Kicking the imports off now
  // (no await) hides the ~23 ms rolldown + ~5 ms fast-fs-hash native
  // addon load behind config evaluation. Pre-warming the
  // ResolverFactory only happens if some bundle actually uses subpaths
  // — most bundles don't.
  void loadRolldown().catch(() => undefined);
  void loadFastFsHash().catch(() => undefined);
  for (let i = 0, len = bundles.length; i < len; ++i) {
    if ((bundles[i] as PrecookedBundleConfig).subpaths) {
      void loadResolverFactory().catch(() => undefined);
      break;
    }
  }

  // Subpath resolver: shared module-level singleton across handles.
  // See `loadResolverFactory` in lazy-loaders.ts for the rationale
  // (createRequire is CJS-default and misses the `import` condition;
  // rolldown's ResolverFactory honors it, and one resolver across all
  // handles in the process means a shared resolution cache).
  const resolveSubpath = async (importerDir: string, specifier: string): Promise<string | undefined> => {
    const resolver = await loadResolverFactory();
    const result = await resolver.async(importerDir, specifier);
    return result.error ? undefined : result.path;
  };

  const onBuiltCb = options.onBundleBuilt;
  const onErrorCb = options.onBundleError;

  /**
   * Build a bundle once. `fromWatch=true` means this is a rebuild
   * triggered by a watch event (vs. the initial resolve, a manual
   * invalidate, etc.) — surfaced to user callbacks via
   * `context.fromWatch`.
   */
  const buildOnce = async (cfg: PrecookedBundleConfig, fromWatch: boolean): Promise<BuiltBundle> => {
    const startedAt = performance.now();
    // One package.json reader per build: its memo dies with the
    // build, so a watch-mode rebuild after a `package.json` edit sees
    // fresh content. Shared across expandSubpaths + the merge plugin.
    const readNearestPackageJson = createPackageJsonReader();
    // expandSubpaths, extraInputs, projectMarkers, contextDigest are
    // independent — parallelize the four pre-build awaits. expanded
    // doesn't change cfg.extraInputFiles (subpath enumeration only
    // grows the entries map), so we read it from cfg directly.
    if (hasDebug) {
      logger?.debug?.("build start", { name: cfg.name, fromWatch });
    }
    try {
      const [expanded, extraInputs, projectMarkers, contextDigest] = await Promise.all([
        expandSubpaths(cfg, resolveSubpath, readNearestPackageJson),
        getExtraInputFiles(cfg.name, cfg.extraInputFiles),
        getProjectMarkers(),
        getContextDigest(),
      ]);
      // Per-bundle wins; otherwise handle-level; otherwise default
      // `"internal"`. Only the false/"none" distinction propagates to
      // rolldown — the remap-mode is plugin-side.
      const sourceMapsOpt = cfg.sourceMaps ?? options.sourceMaps;
      const emitSourceMap = sourceMapsOpt !== false && sourceMapsOpt !== "none";
      // `resolveWithCache` folds `extraInputs` + `projectMarkers.files`
      // into `built.inputFiles` for us via `buildBundle`'s watchExtras,
      // so we don't need a post-hoc Set merge here. The returned
      // BuiltBundle's `fromCache` flag tells us which branch fired
      // (cache hit vs fresh rolldown build).
      const built = await resolveWithCache(expanded, {
        cacheDir,
        skipCacheCheck: expanded.cache === false,
        globalConfigure: options.rolldown,
        handleTransitivePackages: options.transitivePackages,
        emitSourceMap,
        extraInputs,
        projectMarkers,
        contextDigest,
        readNearestPackageJson,
      });
      const durationMs = performance.now() - startedAt;
      if (hasInfo) {
        logger?.info?.("build complete", {
          name: cfg.name,
          durationMs: Math.round(durationMs),
          fromCache: built.fromCache,
          fromWatch,
        });
      }
      if (onBuiltCb) {
        invokeUserCallback("onBundleBuilt", () =>
          onBuiltCb(built, { name: cfg.name, durationMs, fromCache: built.fromCache, fromWatch })
        );
      }
      return built;
    } catch (err) {
      const durationMs = performance.now() - startedAt;
      if (hasError) {
        logger?.error?.("build failed", err, {
          name: cfg.name,
          durationMs: Math.round(durationMs),
          fromWatch,
        });
      }
      if (onErrorCb) {
        invokeUserCallback("onBundleError", () => onErrorCb(err, { name: cfg.name, durationMs, fromWatch }));
      }
      throw err;
    }
  };

  const unknownBundleError = (name: string): Error =>
    new Error(`precooked: unknown bundle "${name}" in handle. Known bundles: ${names.join(", ")}`);

  const ensureState = (name: string): BundleState => {
    const existing = states.get(name);
    if (existing) {
      return existing;
    }
    const cfg = byName.get(name);
    if (!cfg) {
      throw unknownBundleError(name);
    }
    const initial = buildOnce(cfg, /* fromWatch */ false);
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
        // Drop the failed state so the next `ensureState()` rebuilds
        // — otherwise a transient error (e.g. mid-edit syntax error)
        // would poison the cache forever, with every test file across
        // the run seeing the same rejection. Errors still surface to
        // whoever awaited `current` for this attempt.
        if (states.get(name) === st) {
          states.delete(name);
        }
      });
    return st;
  };

  /** Walk up `inputFiles` to find common-root directories to subscribe to. */
  const watchRootsFor = async (inputFiles: ReadonlySet<string>): Promise<string[]> => {
    if (inputFiles.size === 0) {
      return [];
    }
    const { findCommonRootPath } = await loadFastFsHash();
    const root = findCommonRootPath([...inputFiles]);
    return root ? [root] : [];
  };

  const startWatching = async (st: BundleState, name: string): Promise<void> => {
    if (resolveWatchSetting(st.cfg) === false || disposed || st.subscriptions.length > 0) {
      return;
    }
    let built: BuiltBundle;
    try {
      built = await st.current;
    } catch {
      return; // build failed; nothing to watch yet
    }
    if (disposed || st.subscriptions.length > 0 || st.listeners.size === 0) {
      return;
    }

    const roots = await watchRootsFor(built.inputFiles);

    const onEvents: ParcelWatcherNs.SubscribeCallback = (err, events) => {
      if (err || disposed) {
        return;
      }
      // Read the LATEST `inputFiles` each time — `st.latest` is replaced
      // on every successful rebuild. Capturing the first build's set by
      // closure here would miss legitimate change events for files that
      // entered the dep graph in a later rebuild (and trigger spurious
      // rebuilds for files that have left it). Fall back to the original
      // build's set if `latest` hasn't been written yet (race between
      // the dispatched build promise and its `.then` handler).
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
        const next = buildOnce(st.cfg, /* fromWatch */ true);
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
            // existing subscription).
            const nextRoots = (await watchRootsFor(nextBuilt.inputFiles)).join("|");
            if (nextRoots !== roots.join("|")) {
              void resubscribe(st, name);
            }
          })
          .catch(() => {
            // Build failure on rebuild: keep serving the previous bundle.
          });
      }, rebuildDebounceMs);
    };

    try {
      const watcher = await loadParcelWatcher();
      if (disposed || st.subscriptions.length > 0 || st.listeners.size === 0) {
        // Race: state changed while we were dynamic-importing. Bail out.
        return;
      }
      const subs = await Promise.all(roots.map((root) => watcher.subscribe(root, onEvents)));
      if (disposed || st.listeners.size === 0) {
        // Race: disposed or unsubscribed while subscribing.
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

  /**
   * Drop the in-memory state for a resolved bundle. Shared by every
   * form of `invalidate()` and by `invalidateDisk()`. Idempotent —
   * if the bundle has never been resolved, this is a no-op.
   */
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
    bundles,
    projectRoot,
    cacheDir,
    _names: names,
    _declaredKeys: declaredKeys,

    invalidate(target?: string | InvalidateByFile): void {
      if (disposed) {
        return;
      }
      // No arg → invalidate every resolved bundle. Snapshot the keys
      // before iterating because `_invalidateName` mutates the map.
      if (target === undefined) {
        for (const n of [...states.keys()]) {
          _invalidateName(n);
        }
        return;
      }
      // String → bundle name.
      if (typeof target === "string") {
        if (!byName.has(target)) {
          throw unknownBundleError(target);
        }
        _invalidateName(target);
        return;
      }
      // { filePath } → walk every resolved bundle's inputFiles. Resolve
      // relative paths against cwd up-front so the comparison is a
      // simple `Set.has`.
      const filePath = isAbsolute(target.filePath) ? target.filePath : resolvePath(projectRoot, target.filePath);
      for (const [name, st] of states) {
        if (st.latest?.inputFiles.has(filePath)) {
          _invalidateName(name);
        }
      }
    },

    async invalidateDisk(name?: string): Promise<number> {
      if (name !== undefined && !byName.has(name)) {
        throw unknownBundleError(name);
      }
      // First drop in-memory state so the next `resolve()` rebuilds
      // from scratch instead of returning a now-orphaned BuiltBundle
      // whose `file` we're about to unlink.
      const targets = name === undefined ? names : [name];
      for (const n of targets) {
        _invalidateName(n);
      }
      // Find every artifact in cacheDir that belongs to the named
      // bundle(s). The artifact triple is
      // `<name>.<fp10>.{fsh, precook.mjs, precook.mjs.map}` where fp10
      // is 10 hex chars. Matching by regex sweeps every stale
      // fingerprint suffix from previous configs in one pass.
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
      const unlinks: Array<Promise<boolean>> = [];
      for (let i = 0, len = entries.length; i < len; ++i) {
        const file = entries[i] as string;
        if (artifactRe.test(file)) {
          unlinks.push(
            unlink(join(cacheDir, file))
              .then(() => true)
              .catch(() => false)
          );
        }
      }
      const results = await Promise.all(unlinks);
      let removed = 0;
      for (let i = 0, len = results.length; i < len; ++i) {
        if (results[i]) {
          removed += 1;
        }
      }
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
      // A new subscriber within the linger grace period — keep the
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
        // Defer the actual close: a new subscriber may arrive within
        // the grace window.
        if (st.lingerTimer) {
          clearTimeout(st.lingerTimer);
        }
        st.lingerTimer = setTimeout(() => {
          st.lingerTimer = undefined;
          if (!disposed && st.listeners.size === 0) {
            void stopWatching(st);
          }
        }, watcherLingerMs);
        // Don't keep the event loop alive just for the linger timer.
        st.lingerTimer.unref?.();
      };
    },
  };

  return handle;
}
