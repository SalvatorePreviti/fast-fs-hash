import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { findProjectRootSync, removeFiles } from "fast-fs-hash";
import { memoizePromise, memoizePromiseByKey } from "./async-utils.ts";
import { expandSubpaths } from "./build-bundle.ts";
import type { BundleCacheSlot } from "./cache.ts";
import { ARTIFACT_SUFFIXES, artifactFileName, artifactGlobs, resolvePrune, resolveWithCache } from "./cache.ts";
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
import { computeBundleFingerprint, computeContextDigest } from "./fingerprint.ts";
import { loadPrecookedVersion, loadResolverCtor, loadRolldownVersion } from "./lazy-loaders.ts";
import { defaultLoggerEnabled, PrecookedDefaultLogger } from "./logger.ts";
import { clearLiveEntries, clearWorkerManifestClaims, nodeEntryPath, writeNodeEntry } from "./node-entry.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { inputFilesContain, isUnderNodeModules, realpathAllowingMissing, safeRealpath } from "./path-utils.ts";
import type { DependencyExternals } from "./plugins.ts";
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

const NO_SHARED_PATHS: readonly string[] = [];

/**
 * Normalize {@link DefinePrecookedBundlesOptions.shareSourceText}. Resolved and canonicalized here,
 * once per handle, because the worker matches them as plain string prefixes on a hook that runs for
 * every module it loads — and because the path it compares against is the one node resolved, which is
 * a realpath.
 */
function resolveShareSourceText(
  option: boolean | readonly string[] | undefined,
  projectRoot: string
): PrecookedBundlesHandle["shareSourceText"] {
  if (option === false) {
    return { nodeModules: false, paths: NO_SHARED_PATHS };
  }
  if (option === undefined || option === true) {
    return { nodeModules: true, paths: NO_SHARED_PATHS };
  }
  const paths: string[] = [];
  for (let i = 0, len = option.length; i < len; ++i) {
    paths.push(safeRealpath(resolvePath(projectRoot, option[i] as string)));
  }
  return { nodeModules: true, paths };
}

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

/** Shared empty list, so a bundle with no `dependsOn` allocates nothing on every build. */
const NO_DEPENDENCIES: readonly string[] = [];

/** A bundle's identity on disk, computed from configuration without building it. */
interface DerivedArtifact {
  /** Artifact filename. Absolute paths are the caller's business — `cacheDir` is fixed per handle. */
  file: string;
  /** The specifiers it serves: expanded entry keys, which is what a build keys `subpaths` by. */
  specifiers: readonly string[];
}

/** What one bundle's `dependsOn` siblings contribute to its build. */
interface ResolvedDeps {
  /** Specifiers they expose, or `undefined` when there are no dependencies. */
  dependencies: DependencyExternals | undefined;
  /** Their artifact filenames, sorted — fingerprint input. */
  dependencyArtifacts: readonly string[];
}

/** The answer for the overwhelmingly common no-dependencies case, shared rather than reallocated. */
const NO_DEPENDENCY_STATE: ResolvedDeps = { dependencies: undefined, dependencyArtifacts: NO_DEPENDENCIES };

/**
 * Reject unknown `dependsOn` names and cycles before anything builds.
 *
 * Only covers *declared* edges. An auto-wired one is discovered mid-build, and two bundles that import
 * each other's entries deadlock rather than erroring — each side's build waits on the other's proxies.
 * Left as a hang on purpose: packages that import each other in a loop are already broken by design,
 * and paying a wait-for graph on every build to name one would cost more than it saves.
 */
function validateDependencies(bundles: readonly PrecookedBundleConfig[], byName: Map<string, PrecookedBundleConfig>) {
  /** 1 = on the current path, 2 = fully explored. */
  const visitState = new Map<string, number>();
  const stack: string[] = [];
  const visit = (name: string): void => {
    const seen = visitState.get(name);
    if (seen === 2) {
      return;
    }
    if (seen === 1) {
      const cycle = [...stack.slice(stack.indexOf(name)), name];
      throw new Error(`definePrecookedBundles: dependsOn cycle ${cycle.map((n) => JSON.stringify(n)).join(" -> ")}`);
    }
    visitState.set(name, 1);
    stack.push(name);
    const deps = byName.get(name)?.dependsOn;
    if (deps) {
      for (let i = 0, len = deps.length; i < len; ++i) {
        const dep = deps[i] as string;
        if (!byName.has(dep)) {
          throw new Error(
            `definePrecookedBundles: bundle ${JSON.stringify(name)} dependsOn unknown bundle ${JSON.stringify(dep)}`
          );
        }
        visit(dep);
      }
    }
    stack.pop();
    visitState.set(name, 2);
  };
  for (let i = 0, len = bundles.length; i < len; ++i) {
    visit((bundles[i] as PrecookedBundleConfig).name);
  }
}

/**
 * Specifier -> owning bundle, for every bundle `cfg` neither is nor depends on. Importing one of these
 * used to be the silent-double-copy bug; it now wires the same edge `dependsOn` would have.
 *
 * Specifiers `cfg` declares itself are excluded, and that is how to keep a second copy on purpose:
 * saying so in `entries` is the explicit decision a blanket `transitivePackages` is not.
 *
 * Declared keys only. A sibling's *expanded* subpaths would need that sibling built to enumerate,
 * which is the one thing this map must not require.
 */
function siblingSpecifiersFor(
  cfg: PrecookedBundleConfig,
  bundles: readonly PrecookedBundleConfig[]
): ReadonlyMap<string, string> | undefined {
  const deps = cfg.dependsOn;
  const out = new Map<string, string>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const other = bundles[i] as PrecookedBundleConfig;
    if (other.name === cfg.name || deps?.includes(other.name)) {
      continue;
    }
    const keys = Object.keys(other.entries);
    for (let j = 0, kLen = keys.length; j < kLen; ++j) {
      const key = keys[j] as string;
      if (!out.has(key) && !Object.hasOwn(cfg.entries, key)) {
        out.set(key, other.name);
      }
    }
  }
  return out.size > 0 ? out : undefined;
}

/** The two static lookups every build reads: reverse edges, and each bundle's forbidden specifiers. */
function buildDependencyGraph(bundles: readonly PrecookedBundleConfig[]) {
  /** Reverse edges. A dependent's artifact embeds a path derived from its dependency's content, so
   *  every invalidation and watch rebuild has to travel this way too. */
  const dependentsOf = new Map<string, string[]>();
  const siblingsByName = new Map<string, ReadonlyMap<string, string>>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    const siblings = siblingSpecifiersFor(b, bundles);
    if (siblings) {
      siblingsByName.set(b.name, siblings);
    }
    const deps = b.dependsOn ?? NO_DEPENDENCIES;
    for (let j = 0, dLen = deps.length; j < dLen; ++j) {
      const dep = deps[j] as string;
      let list = dependentsOf.get(dep);
      if (!list) {
        list = [];
        dependentsOf.set(dep, list);
      }
      list.push(b.name);
    }
  }
  return { dependentsOf, siblingsByName };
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

  /** Derived names, per bundle+target. Dropped whenever the resolvers are, since the expansion uses them. */
  const derivedArtifacts = new Map<string, Promise<DerivedArtifact>>();
  validateDependencies(effectiveBundles, byName);
  const { dependentsOf, siblingsByName } = buildDependencyGraph(effectiveBundles);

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
   * A bundle's artifact filename and the specifiers it serves, from its configuration alone — no
   * bundling, so a dependent never waits on its dependency's build to learn where to point.
   *
   * Sound because every {@link computeBundleFingerprint} input is static config, and `expandSubpaths`
   * yields exactly the keys the build puts in `subpaths`. Memoized: the expansion resolves through
   * node's algorithm, which is not free.
   */
  const deriveArtifact = (name: string, target: PrecookedTarget): Promise<DerivedArtifact> => {
    const key = stateKey(name, target);
    let hit = derivedArtifacts.get(key);
    if (!hit) {
      hit = computeDerivedArtifact(name, target);
      derivedArtifacts.set(key, hit);
    }
    return hit;
  };

  const computeDerivedArtifact = async (name: string, target: PrecookedTarget): Promise<DerivedArtifact> => {
    const cfg = byName.get(name) as PrecookedBundleConfig;
    const [expanded, extraInputs, projectMarkers, contextDigest, dependencyArtifacts] = await Promise.all([
      expandSubpaths(cfg, (dir, spec) => resolveSubpath(dir, spec, target, name), createPackageJsonReader()),
      getExtraInputFiles(name),
      getProjectMarkers(),
      getContextDigest(),
      derivedDependencyArtifacts(cfg, target),
    ]);
    const fingerprint = await computeBundleFingerprint(expanded, {
      contextDigest,
      extraInputs,
      projectMarkers,
      sourceMaps: resolveSourceMaps(cfg.sourceMaps, globalSourceMaps, target, cfg.vendor),
      conditions: conditionsOf(name),
      target,
      dependencyArtifacts,
    });
    return { file: artifactFileName(name, fingerprint), specifiers: Object.keys(expanded.entries) };
  };

  /** Terminates because {@link validateDependencies} already proved the declared graph is a DAG. */
  const derivedDependencyArtifacts = async (
    cfg: PrecookedBundleConfig,
    target: PrecookedTarget
  ): Promise<readonly string[]> => {
    const depNames = cfg.dependsOn ?? NO_DEPENDENCIES;
    if (depNames.length === 0) {
      return NO_DEPENDENCIES;
    }
    const derived = await Promise.all(depNames.map((name) => deriveArtifact(name, target)));
    return derived.map((d) => d.file).sort();
  };

  /**
   * What this bundle's `dependsOn` siblings serve, and where. Derived rather than built: the proxy
   * files are written by each dependency's own resolve, which {@link buildOnce} kicks off in parallel
   * with this build instead of ahead of it.
   */
  const resolveDependencies = async (cfg: PrecookedBundleConfig, target: PrecookedTarget): Promise<ResolvedDeps> => {
    const depNames = cfg.dependsOn ?? NO_DEPENDENCIES;
    if (depNames.length === 0) {
      return NO_DEPENDENCY_STATE;
    }
    const derived = await Promise.all(depNames.map((name) => deriveArtifact(name, target)));
    // First declared wins: two dependencies exposing one specifier is a config problem, not something
    // to resolve by guessing which copy the importer meant.
    const owners = new Map<string, string>();
    for (let i = 0, len = derived.length; i < len; ++i) {
      const dep = derived[i] as DerivedArtifact;
      for (let j = 0, sLen = dep.specifiers.length; j < sLen; ++j) {
        const specifier = dep.specifiers[j] as string;
        if (!owners.has(specifier)) {
          owners.set(specifier, dep.file);
        }
      }
    }
    return {
      dependencies: {
        has: (specifier) => owners.has(specifier),
        entry: (specifier) => nodeEntryPath(cacheDir, owners.get(specifier) as string, specifier),
      },
      // Filenames only. A dependency's *content* deliberately does not appear: it is external, and its
      // proxy path outlives every edit to it, so a dependent reloads rather than rebuilds. Its
      // configuration does, because that moves the artifact — and with it the proxy.
      dependencyArtifacts: derived.map((d) => d.file).sort(),
    };
  };

  /**
   * Materialize the proxies a dependent's artifact imports. Every resolve, cache hit included: the
   * dependent's artifact outlives its own build, so a fully cached run must still put these on disk.
   * Only for bundles something actually depends on — nothing else has a reader.
   */
  const writeNodeEntries = async (built: BuiltBundle): Promise<void> => {
    if (!dependentsOf.has(built.name)) {
      return;
    }
    const writes: Promise<string>[] = [];
    for (const specifier of built.subpaths.keys()) {
      writes.push(writeNodeEntry(cacheDir, handle.id, built, specifier));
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
    if (fromWatch || resolversSuspect) {
      clearResolutionMemos(true);
      derivedArtifacts.clear();
    }
    resolversSuspect = false;
    // Started here rather than awaited before this build: a dependency contributes only its derived
    // name, which needs no build — but its proxy files do, and this bundle's artifact imports them.
    // Awaited after our own build, so the two run concurrently instead of nose to tail.
    const depBuilds = (cfg.dependsOn ?? NO_DEPENDENCIES).map((name) => handle.resolve(name, target));
    // Marks them handled: if OUR build throws first, the await below never runs and node would
    // otherwise report an unhandled rejection for a failure we are about to report anyway.
    for (let i = 0, len = depBuilds.length; i < len; ++i) {
      (depBuilds[i] as Promise<BuiltBundle>).catch(() => undefined);
    }
    // Filled by the externals plugin as it meets undeclared cross-bundle imports: the proxies to
    // track, and the bundles to build so those proxies exist.
    const autoDependencyProxies = new Set<string>();
    const autoRequests = new Map<string, Set<string>>();
    const siblings = siblingsByName.get(cfgName);
    const siblingEntry = siblings
      ? async (specifier: string, owner: string): Promise<string> => {
          let wanted = autoRequests.get(owner);
          if (!wanted) {
            wanted = new Set();
            autoRequests.set(owner, wanted);
          }
          wanted.add(specifier);
          const file = nodeEntryPath(cacheDir, (await deriveArtifact(owner, target)).file, specifier);
          autoDependencyProxies.add(file);
          return file;
        }
      : undefined;
    logger?.debug?.("build start", { name: cfgName, fromWatch });
    try {
      const [expanded, extraInputs, projectMarkers, contextDigest, deps] = await Promise.all([
        expandSubpaths(cfg, (dir, spec) => resolveSubpath(dir, spec, target, cfgName), readNearestPackageJson),
        getExtraInputFiles(cfgName),
        getProjectMarkers(),
        getContextDigest(),
        resolveDependencies(cfg, target),
      ]);
      const built = await resolveWithCache(expanded, {
        cacheDir,
        cacheSlot,
        skipCacheCheck: expanded.cache === false,
        dependencies: deps.dependencies,
        dependencyArtifacts: deps.dependencyArtifacts,
        siblingSpecifiers: siblings,
        siblingEntry,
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
        prune,
        bundleNames,
        track: startHousekeeping,
        logger,
      });
      // Both before reporting done: our own proxies for anything downstream, and every bundle we
      // import from — an artifact that imports a proxy nobody has written yet fails at load, not at
      // build. A cache hit needs no `autoOwners` pass: the proxies are tracked inputs, so the hit
      // itself is proof they are on disk, and artifacts are retained longer than the proxies fronting
      // them.
      const ensure: Promise<unknown>[] = [writeNodeEntries(built), ...depBuilds];
      for (const [owner, wanted] of autoRequests) {
        // Per specifier, not the owner's whole surface: `writeNodeEntries` only fires for a *declared*
        // dependency, and firing it here instead would emit a proxy for every subpath a cherry-picked
        // bundle exposes — thousands, for the handful an auto edge actually imports.
        ensure.push(
          handle
            .resolve(owner, target)
            .then((ownerBuilt) =>
              Promise.all([...wanted].map((specifier) => writeNodeEntry(cacheDir, handle.id, ownerBuilt, specifier)))
            )
        );
      }
      await Promise.all(ensure);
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
  const notifyDependents = (name: string, target: PrecookedTarget): void => {
    const dependents = dependentsOf.get(name);
    for (let i = 0, len = dependents?.length ?? 0; i < len; ++i) {
      const dependent = (dependents as string[])[i] as string;
      const depState = states.get(stateKey(dependent, target));
      if (depState?.latest) {
        emit(stateKey(dependent, target), depState.latest);
        // Cycles are rejected at declaration time, so this terminates.
        notifyDependents(dependent, target);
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

  // No cascade to dependents: they import this bundle externally, at a proxy path that outlives its
  // every rebuild, so their own artifacts stay correct. Watch mode tells them to reload — see
  // `notifyDependents` — and that is all they need.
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
      // Nothing else drops them: they are held per cache dir, which outlives any one handle. The
      // entries as well as the claims — left behind they keep being published and keep being pinned
      // by the sweep, and a watch session disposes a handle per config reload.
      clearWorkerManifestClaims(cacheDir, handle.id);
      clearLiveEntries(cacheDir, handle.id);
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
