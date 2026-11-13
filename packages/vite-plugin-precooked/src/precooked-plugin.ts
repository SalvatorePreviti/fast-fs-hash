/// <reference types="node" />
import { dirname } from "node:path";

import { digestString, hashToHex } from "fast-fs-hash";

import { cacheDirIdentity, hasBuiltArtifact, PRECOOK_INFIX } from "./cache.ts";
import { resolveConditions, resolveWithConditions } from "./conditions.ts";
import type {
  BuiltBundle,
  DefinePrecookedBundlesOptions,
  PrecookedBundlesHandle,
  PrecookedLogger,
  PrecookedTarget,
  ResolvedConditions,
} from "./define-bundles-types.ts";
import { definePrecookedBundles } from "./define-bundles.ts";
import type { SubpathMap } from "./merge-plugin.ts";
import { generateProxyCode, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { nodeEntryPath, refreshWorkerManifest } from "./node-entry.ts";
import { safeRealpath, toComparablePath } from "./path-utils.ts";
import type { CherryRoot, DeclaredOwner } from "./plugin-index.ts";
import { createPluginIndex } from "./plugin-index.ts";
import type {
  PrecookedOptions,
  PrecookedPluginContext,
  VitePluginPrecooked,
  VitePluginPrecookedModuleNode,
  VitePluginPrecookedResolvedConfig,
  VitePluginPrecookedResolveResult,
  VitePluginPrecookedUserConfig,
  VitePluginPrecookedVitestContext,
} from "./precooked-plugin-types.ts";
import { publishWorkerManifest, workerExecArgv, workerManifestEnv, writeSetupStubs } from "./precooked-setup.ts";

/**
 * Warn when a consumer alias covers a specifier this handle declares.
 *
 * Vite's alias stage runs before EVERY plugin, `enforce: "pre"` included, so such an alias wins and
 * the package is never offered to precooked at all. Not inlined, not duplicated — simply not
 * precooked: no artifact, no error, every test still green, and the only trace a transform time
 * nobody was watching. That is how a package stops being precooked the moment it moves into a
 * bundle of its own and falls off the consumer's hand-written strip-list.
 *
 * A warning rather than a fix or a failure, and both halves of that are deliberate. Nothing here can
 * fix it: a path into the package is served from the chunk only when vite's resolver routes the
 * package's specifier here, and the alias is what routes it elsewhere — which is how a project aliases
 * a package back to source to test its own internals. Which is also why this cannot throw: that
 * project is not misconfigured, it just wants source.
 */
function warnShadowedSpecifiers(
  userConfig: VitePluginPrecookedUserConfig | undefined,
  handle: PrecookedBundlesHandle,
  logger: PrecookedLogger | undefined,
): void {
  const warn = logger?.warn;
  const alias = normalizeAlias(userConfig?.resolve?.alias);
  if (warn === undefined || alias.length === 0) {
    return;
  }
  for (const bundle of handle.bundles) {
    for (const specifier of Object.keys(bundle.entries)) {
      const hit = alias.find((a) => shadows(a.find, specifier));
      if (hit !== undefined) {
        warn.call(
          logger,
          `resolve.alias entry ${JSON.stringify(String(hit.find))} covers ${JSON.stringify(specifier)}, which ` +
            `bundle ${JSON.stringify(bundle.name)} declares. Vite's alias stage runs before this plugin, so ` +
            `that specifier will NOT be precooked — it will be resolved and transformed as source, per test ` +
            `file. Drop the alias for it if you meant to precook it; if you meant to keep source, drop it ` +
            `from the bundle's \`entries\`.`,
          { name: bundle.name, specifier },
        );
      }
    }
  }
}

/** `resolve.alias` in either shape vite accepts, as the array form. Anything else contributes nothing. */
function normalizeAlias(alias: unknown): { find: string | RegExp }[] {
  if (Array.isArray(alias)) {
    return alias as { find: string | RegExp }[];
  }
  if (typeof alias === "object" && alias !== null) {
    return Object.keys(alias).map((find) => ({ find }));
  }
  return [];
}

/** Vite's own matching rule: a string is exact or a `find/` prefix, a RegExp is tested as written. */
function shadows(find: string | RegExp, specifier: string): boolean {
  if (typeof find !== "string") {
    return find.test(specifier);
  }
  return specifier === find || (specifier.startsWith(find) && specifier.charCodeAt(find.length) === 47);
}

/**
 * A registered proxy id, resolved to source only when something loads it. The export shape is held
 * as `map` + `key` rather than a `SubpathInfo`: on a cache hit the map decodes an entry on demand,
 * and a workspace that declares hundreds of subpaths but imports a handful must not decode the rest
 * just to register them.
 */
interface LazyProxy {
  quotedFile: string;
  map: SubpathMap;
  key: string;
  code: string | undefined;
}

/** A deep import a build serves: the proxy id naming it, and its module's proxy. */
interface CherryPick {
  proxyId: string;
  proxy: LazyProxy;
}

/**
 * One build of a bundle, as a target serves its deep imports. Replaced whole by the next build, so
 * the cherry-picks found in it never outlive it and never need dropping.
 */
interface ModuleMap {
  built: BuiltBundle;
  quotedFile: string;
  moduleSubpaths: SubpathMap;
  /** Deep specifier → what it names in this build, for those asked so far and found. */
  cherryPicks: Map<string, CherryPick>;
}

/**
 * A distinct build+serving mode. The artifact differs by {@link PrecookedTarget};
 * the served proxy string differs by all three: `server` and `client-dev` → `/@fs/`
 * (vite resolves it in both transform modes), `client-build` → real path (rollup
 * bundles it into production output).
 */
type ProxyMode = "server" | "client-dev" | "client-build";

/** Both client modes serve the same browser artifact; only the URL form differs. */
const modeTarget = (mode: ProxyMode): PrecookedTarget => (mode === "server" ? "node" : "browser");

/**
 * Proxy maps for one {@link ProxyMode}. Kept per-target because one plugin
 * instance can serve several environments at once (vite 6 Environment API):
 * the same specifier resolves to a different artifact + proxy id per target.
 */
interface TargetState {
  mode: ProxyMode;
  target: PrecookedTarget;
  proxyIdPrefixByName: Map<string, string>;
  /** What follows the bundle name in each of this target's proxy ids, so one search tells ours apart. */
  proxyIdInfix: string;
  specifierToProxyId: Map<string, string>;
  specifiersByBundle: Map<string, Set<string>>;
  moduleMapsByBundle: Map<string, ModuleMap>;
  /**
   * Misses no importer can change (no owner, a bundle exposing no modules, or the owner's own resolution landing
   * outside the chunk), dropped when a build republishes. One the importer's `node_modules` answers is not kept: an
   * install changes it, not a rebuild.
   */
  unresolved: Set<string>;
  /** Shares an in-flight build+populate across concurrent resolveId calls. */
  populateInFlight: Map<string, Promise<void>>;
  /**
   * Specifier -> its node-entry proxy on disk, for everything `publishRedirects` wrote. Externalizing
   * to this instead of serving a virtual proxy takes the module out of vite's graph entirely — no
   * fetch round-trip, no `AsyncFunction`, and node's bytecode cache applies.
   */
  specifierToNodeEntry: Map<string, string>;
  /** What each bundle published last time, so a rebuild can retract what it no longer serves. */
  publishedByBundle: Map<string, Set<string>>;
  /**
   * Whether this project reaches a package through the plugin, keyed by the specifier list that decides
   * it (see `routeSpecifiersOf`). Asked of vite's resolver once: aliases cannot change within a run.
   */
  routedPaths: Map<readonly string[], boolean>;
}

/** Our artifacts, for vitest's externalization list. Vitest inlines anything
 *  outside `node_modules`, and an SSR-transformed artifact reports coordinates
 *  the sibling `.map` cannot resolve — so a `cacheDir` elsewhere would silently
 *  lose stack remapping, and pay a transform of a multi-MB bundle for it. */
const ARTIFACT_RE = new RegExp(`\\.${PRECOOK_INFIX}\\.mjs$`);

/**
 * Vite's dev-server path for an on-disk file. Used for every mode but `client-build`:
 * `environment: "jsdom"` puts vitest's transform in WEB mode even with browser mode off,
 * and vite's client `import-analysis` cannot resolve a `file://` specifier.
 */
const fsServedUrl = (file: string): string => "/@fs/" + file.replace(/^[/\\]+/, "").replace(/\\/g, "/");

/**
 * Manifests contributed per vitest project, so two plugin instances in one compose rather than
 * overwrite. Weak: a project's config object is dropped on reload, and nothing here should keep it.
 */
const manifestsByProject = new WeakMap<object, Set<string>>();

/** Stand-in key for a config hook called without a user config, which only tests do. */
const EMPTY_PROJECT = {};

/** What follows the bundle name in a proxy id. The cache key carries it, so a new format drops cached importers. */
const proxyIdInfixOf = (mode: string, handleTag: string): string => `:${mode}:${handleTag}:proxy:`;

/** First char of {@link VIRTUAL_PREFIX}, so the common id skips the string compare entirely. */
const VIRTUAL_PREFIX_CODE = VIRTUAL_PREFIX.charCodeAt(0);

interface ViteConfigEnv {
  command?: "build" | "serve" | undefined;
  isSsrBuild?: boolean | undefined;
}

/**
 * Is this run browser-targeted (client) by default? Under vitest, only browser
 * mode is; node pools stay server. Plain vite: `serve`/client-`build` are client,
 * `build --ssr` is server. Refined per-request via the Environment API when present.
 */
const detectClientMode = (
  userConfig: { test?: { browser?: { enabled?: boolean } } } | undefined,
  env: ViteConfigEnv | undefined,
): boolean => {
  if (process.env.VITEST) {
    return userConfig?.test?.browser?.enabled === true;
  }
  if (env?.command === "build") {
    return !(env.isSsrBuild ?? false);
  }
  return true;
};

/**
 * The vite-plugin-precooked vite/vitest plugin. Pre-bundles the declared
 * packages once in the parent process and serves them to vitest workers
 * (and `vite dev` / `vite build`) as already-built ESM artifacts.
 *
 * For a single project, pass an array of bundle definitions; for a
 * workspace, call {@link definePrecookedBundles} once at workspace scope
 * and pass the resulting handle into every `precooked()` so each bundle
 * is built at most once (per target) across all projects.
 */
export function precooked(options: PrecookedOptions): VitePluginPrecooked {
  // A handle passed in is the caller's to dispose — several plugin instances share one, and disposing
  // it here would take every other project's bundles with it. One built from the shorthand has no
  // other owner, so this plugin is what has to release its watchers. See `closeBundle`.
  const ownsHandle = options.handle === undefined;
  const handle: PrecookedBundlesHandle =
    options.handle ?? definePrecookedBundles(options.bundles, options as DefinePrecookedBundlesOptions);
  // Detected in the `config` hook. `baseClientMode` is the instance default
  // (used under vitest, without an environment, and by `configResolved`); `isBuild` distinguishes a
  // production `vite build` (bundle by real path) from a dev server (`/@fs/`).
  let baseClientMode = false;
  let isBuild = false;
  // Set in `config`: whether it was vitest that configured this instance.
  let vitestConfigured = false;
  // Set when vitest calls `configureVitest`: this instance's server is vitest's, whose runs a reload would disrupt.
  let vitestServer = false;

  // Both lookups below run per resolve; the handle's array is a linear scan.
  const bundlesByName = new Map(handle.bundles.map((b) => [b.name, b] as const));

  // Proxy code (a tiny module) is target-independent given its inputs, so keep
  // it in one instance-wide map keyed by the (mode-qualified) proxy id.
  const proxyById = new Map<string, LazyProxy>();
  const targetStates = new Map<ProxyMode, TargetState>();
  /** Vite's resolved config, kept so {@link isWatchMode} can read vitest's options at resolve time. */
  let resolvedConfig: VitePluginPrecookedResolvedConfig | undefined;

  /**
   * Is something going to re-run on file changes? An externalized module leaves vite's graph, so vite
   * stops invalidating its importers when the artifact rebuilds — fine for a one-shot run, wrong for a
   * watch session. `_vitest` is vitest's resolved options (CLI included); `server.watch` is nulled in
   * run mode and covers a vitest that stops exposing it. Anything unrecognized counts as watching,
   * because that is the answer that keeps the module in vite's graph.
   */
  const isWatchMode = (): boolean => resolvedConfig?._vitest?.watch ?? resolvedConfig?.server?.watch !== null;

  /** Whether a node-target declared specifier may resolve to its on-disk proxy (see `externalNodeEntry`). */
  const externalizesEntries = (): boolean => handle.externalizeEntries && !isBuild && !isWatchMode();

  // Bundle names are unique only within a handle, so each id names its handle by its cache dir: stable
  // across runs, as the importers vitest caches need, and shared only by handles sharing one cache.
  const handleTag = hashToHex(digestString(handle.cacheDir)).slice(0, 8);

  const createTargetState = (mode: ProxyMode): TargetState => {
    const proxyIdInfix = proxyIdInfixOf(mode, handleTag);
    const proxyIdPrefixByName = new Map<string, string>();
    for (let i = 0, len = handle._names.length; i < len; ++i) {
      const n = handle._names[i] as string;
      proxyIdPrefixByName.set(n, VIRTUAL_PREFIX + n + proxyIdInfix);
    }
    return {
      mode,
      target: modeTarget(mode),
      proxyIdPrefixByName,
      proxyIdInfix,
      specifierToProxyId: new Map(),
      specifiersByBundle: new Map(),
      moduleMapsByBundle: new Map(),
      unresolved: new Set(),
      populateInFlight: new Map(),
      specifierToNodeEntry: new Map(),
      publishedByBundle: new Map(),
      routedPaths: new Map(),
    };
  };

  const getTargetState = (mode: ProxyMode): TargetState => {
    let ts = targetStates.get(mode);
    if (ts === undefined) {
      ts = createTargetState(mode);
      targetStates.set(mode, ts);
    }
    return ts;
  };

  // The mode for THIS request: prefer the per-environment consumer,
  // else the instance default. Build-vs-serve is instance-global (a dev server
  // is always serve; a build always build), so only client-vs-server varies.
  //
  // Not under vitest, though: there `consumer` reports the TRANSFORM mode, and
  // `environment: "jsdom"` is web-mode while still loading the artifact with
  // node's own loader. Trusting it there builds a package's `browser` variant
  // for code about to run in node — skia-canvas resolves to a browser stub with
  // none of its exports. Only real browser mode is a browser runtime, which is
  // exactly what `detectClientMode` already decided.
  const modeFor = (consumer: "client" | "server" | undefined): ProxyMode => {
    const client = consumer !== undefined && !vitestConfigured ? consumer === "client" : baseClientMode;
    if (!client) {
      return "server";
    }
    return isBuild ? "client-build" : "client-dev";
  };

  // Resolve `specifier` from `baseDir` with the same conditions the bundle was built with — the
  // lookup below is by module path, so anything else silently misses every cherry-pick.
  const resolveModuleFrom = (
    baseDir: string,
    specifier: string,
    target: PrecookedTarget,
    name: string,
  ): Promise<string | undefined> =>
    resolveWithConditions(baseDir, specifier, target, undefined, conditionsForBundle(name));

  /**
   * Normalized once per name, not per resolve: `definePrecookedBundles` already composed handle
   * and bundle conditions onto each config and `resolveConditions` is idempotent over its own
   * output, so this only settles the type. Identity matters too — the resolver cache behind
   * `resolveWithConditions` is keyed on this object.
   */
  const conditionsByName = new Map<string, ResolvedConditions>();
  const conditionsForBundle = (name: string): ResolvedConditions => {
    let cond = conditionsByName.get(name);
    if (cond === undefined) {
      cond = resolveConditions(bundlesByName.get(name)?.conditions);
      conditionsByName.set(name, cond);
    }
    return cond;
  };

  /**
   * `load` realpaths every source file under a cherry-pick package that is not one of the chunk's
   * modules. Valid for one build: a rebuild is the one event that can have moved a link, and
   * clearing it there also bounds it in a dev server that never restarts.
   */
  const realpaths = new Map<string, string>();
  const realpathOf = (file: string): string => {
    let real = realpaths.get(file);
    if (real === undefined) {
      real = safeRealpath(file);
      realpaths.set(file, real);
    }
    return real;
  };

  /**
   * What the deep import `specifier` names in `mm`'s build, if it resolves to one of the bundle's
   * reachable modules. Kept on `mm`, so it is asked once per build and dies with it; a miss goes to
   * `ts.unresolved` only when no importer could change it.
   */
  const cherryPickOf = async (
    ts: TargetState,
    owner: DeclaredOwner,
    mm: ModuleMap,
    specifier: string,
    importer: string | undefined,
  ): Promise<CherryPick | undefined> => {
    const known = mm.cherryPicks.get(specifier);
    if (known !== undefined) {
      return known;
    }
    if (mm.moduleSubpaths.size === 0) {
      ts.unresolved.add(specifier);
      return undefined;
    }
    // Self-reference from inside the owning package first (covers bare deep specifiers via the
    // package's own exports); then the importer, for a layout where only it sees the package.
    let resolved = await resolveModuleFrom(owner.entryDir, specifier, ts.target, owner.name);
    const fromOwner = resolved !== undefined;
    if (!fromOwner && importer !== undefined) {
      resolved = await resolveModuleFrom(dirname(importer), specifier, ts.target, owner.name);
    }
    if (resolved === undefined) {
      return undefined;
    }
    // A realpath, as the chunk's module keys are. `has`, not `get`: on a cache hit `get` decodes the
    // module's whole export shape for a proxy that may never be loaded.
    const key = toComparablePath(resolved);
    if (!mm.moduleSubpaths.has(key)) {
      if (fromOwner) {
        ts.unresolved.add(specifier);
      }
      return undefined;
    }
    const pick: CherryPick = {
      proxyId: (ts.proxyIdPrefixByName.get(owner.name) as string) + specifier,
      proxy: { quotedFile: mm.quotedFile, map: mm.moduleSubpaths, key, code: undefined },
    };
    mm.cherryPicks.set(specifier, pick);
    return pick;
  };
  // Pure functions of the handle's declarations, settled once — see `plugin-index.ts`. Destructured
  // rather than kept as an object so the hooks below still read a closed-over binding.
  const { resolveIdFilter, loadFilter, prebuildNames, specifierByEntryFile, ownerOfSource, cherryRootForFile } =
    createPluginIndex(handle);

  /** `[specifier]` per declared entry file's specifier, built once so it can key `routedPaths`. */
  const entrySpecifierLists = new Map<string, readonly string[]>();

  /**
   * The specifiers whose resolution decides whether a path INTO a precooked package is served from the
   * chunk: a declared entry file's own (`entrySpecifier`), else those of the cherry-pick package `root`
   * it sits in. `undefined` for a file of no precooked package.
   */
  const routeSpecifiersOf = (
    entrySpecifier: string | undefined,
    root: CherryRoot | undefined,
  ): readonly string[] | undefined => {
    if (entrySpecifier === undefined) {
      return root?.specifiers;
    }
    let list = entrySpecifierLists.get(entrySpecifier);
    if (list === undefined) {
      list = [entrySpecifier];
      entrySpecifierLists.set(entrySpecifier, list);
    }
    return list;
  };

  /** The bundle a file served as a path proxy belongs to: a declared entry file's, else its cherry-pick root's. */
  const ownerNameOfPath = (file: string): string | undefined => {
    const entrySpecifier = specifierByEntryFile.get(toComparablePath(file));
    return entrySpecifier === undefined ? cherryRootForFile(file)?.name : ownerOfSource(entrySpecifier)?.name;
  };

  /**
   * Proxy source for a path into a package this project routes through the plugin, so it lands on the
   * chunk's copy rather than loading a second one: a declared entry file reuses its specifier's proxy,
   * any other file its module's cherry-pick slots. `null` leaves the file to load as source.
   */
  const pathProxyCode = (
    ts: TargetState,
    file: string,
    entrySpecifier: string | undefined,
    root: CherryRoot | undefined,
  ): string | null => {
    const proxyId = entrySpecifier === undefined ? undefined : ts.specifierToProxyId.get(entrySpecifier);
    const entry = proxyId === undefined ? undefined : proxyById.get(proxyId);
    if (entry !== undefined) {
      return proxyCodeOf(entry);
    }
    const r = root ?? cherryRootForFile(file);
    const mm = r === undefined ? undefined : ts.moduleMapsByBundle.get(r.name);
    if (!mm || mm.moduleSubpaths.size === 0) {
      return null;
    }
    let sub = mm.moduleSubpaths.get(toComparablePath(file));
    if (sub === undefined) {
      const real = realpathOf(file);
      if (real !== file) {
        sub = mm.moduleSubpaths.get(toComparablePath(real));
      }
    }
    return sub === undefined ? null : generateProxyCode(mm.quotedFile, sub);
  };

  /**
   * Does this project reach the package through the plugin? Vite's resolver answers, so an alias back
   * to source (a package testing its own internals) keeps its paths on source, where its mocks apply.
   * Resolving also builds the bundle, so a path may be the first import of the package in a run.
   */
  const decideRouteThenLoad = async (
    ctx: PrecookedPluginContext | undefined,
    ts: TargetState,
    specifiers: readonly string[],
    file: string,
    entrySpecifier: string | undefined,
    root: CherryRoot | undefined,
  ): Promise<string | null> => {
    let routed = false;
    for (let i = 0, len = specifiers.length; i < len && !routed && ctx?.resolve !== undefined; ++i) {
      const specifier = specifiers[i] as string;
      const id = (await ctx.resolve(specifier, file, { skipSelf: false }))?.id;
      // Vite hands back `/`-separated paths; the node entry is spelled natively.
      const nodeEntry = ts.specifierToNodeEntry.get(specifier);
      routed =
        id !== undefined &&
        (isVirtualId(id) || (nodeEntry !== undefined && toComparablePath(id) === toComparablePath(nodeEntry)));
    }
    ts.routedPaths.set(specifiers, routed);
    return routed ? pathProxyCode(ts, file, entrySpecifier, root) : null;
  };

  /** Is `id` one of our own proxy ids? One char rejects every real specifier and path. */
  const isVirtualId = (id: string): boolean =>
    id.charCodeAt(0) === VIRTUAL_PREFIX_CODE && id.startsWith(VIRTUAL_PREFIX);

  /**
   * Where a `?query` / `#hash` suffix begins, or `-1` when there is none — so map lookups hit the
   * bare specifier and a suffixed id (`pkg/sub?raw`, `virtual:…?v=`) does not miss. An index rather
   * than a pair: this runs on every resolve and load, and the common case now allocates nothing.
   *
   * `indexOf` rather than a `charCodeAt` loop: it is vectorized, so it costs about the same on a
   * 90-char proxy id as on a bare package name where the loop cost 6× more (83ns → 14ns measured).
   *
   * Searching from index 1, because a leading `#` is node's imports-field prefix — `#setup` is a
   * whole specifier, not an empty one with a hash, and that is the shape a precooked setup entry
   * takes. `#` is not a suffix at all in one of our proxy ids: those END in the specifier, whose
   * own `#` would otherwise cut the lookup key short and lose the module.
   */
  const suffixIndex = (id: string, virtual: boolean): number => {
    const q = id.indexOf("?", 1);
    if (virtual) {
      return q;
    }
    const h = id.indexOf("#", 1);
    return h < 0 ? q : q < 0 || h < q ? h : q;
  };

  /** `id`'s specifier without its suffix, allocating only when there is one. */
  const bareOf = (id: string, at: number): string => (at < 0 ? id : id.slice(0, at));

  /** Re-attach whatever suffix `id` carried to a resolved `base`. */
  const withSuffix = (base: string, id: string, at: number): string => (at < 0 ? base : base + id.slice(at));

  const unsubscribers: Array<() => void> = [];

  const populateProxyMaps = (ts: TargetState, name: string, built: BuiltBundle): void => {
    const proxyIdPrefix = ts.proxyIdPrefixByName.get(name) as string;
    const nextSpecifiers = new Set<string>();
    const target = ts.mode === "client-build" ? built.file : fsServedUrl(built.file);
    const quotedFile = JSON.stringify(target);
    // Keys only — reading a value would decode it. Defer the proxy ESM source too: store the
    // inputs and let `load` fill `code` on first hit. Workspaces declaring 100+ subpaths but
    // importing a handful skip the rest entirely.
    for (const specifier of built.subpaths.keys()) {
      nextSpecifiers.add(specifier);
      const proxyId = proxyIdPrefix + specifier;
      ts.specifierToProxyId.set(specifier, proxyId);
      proxyById.set(proxyId, { quotedFile, map: built.subpaths, key: specifier, code: undefined });
    }

    const prevSpecifiers = ts.specifiersByBundle.get(name);
    if (prevSpecifiers) {
      for (const specifier of prevSpecifiers) {
        if (nextSpecifiers.has(specifier)) {
          continue;
        }
        const staleProxyId = proxyIdPrefix + specifier;
        if (ts.specifierToProxyId.get(specifier) === staleProxyId) {
          ts.specifierToProxyId.delete(specifier);
        }
        proxyById.delete(staleProxyId);
      }
    }
    ts.specifiersByBundle.set(name, nextSpecifiers);
    // A fresh record: the cherry-picks found in the previous build go with it.
    ts.moduleMapsByBundle.set(name, {
      built,
      quotedFile,
      moduleSubpaths: built.moduleSubpaths,
      cherryPicks: new Map(),
    });
    // A new chunk can contain a module the last one did not, so every earlier "no" is void — and the
    // realpaths that decided some of them were only ever valid for the build that is now gone.
    ts.unresolved.clear();
    realpaths.clear();
  };

  /**
   * Name every specifier this bundle exposes in the manifest the worker hook redirects with, so
   * anything outside vite's graph — a `require` from an externalised module, a runtime
   * `import(computed)` — reaches the artifact rather than loading its own copy.
   *
   * The bundle's whole `exports` surface, not only its declared entries: a specifier with no proxy is
   * one nothing can resolve by name, which costs a vite round-trip where it could have been external
   * and hands a dynamic import a second instance. Internals reached by cherry-pick are the line — they
   * have no name outside the bundle, so they stay virtual.
   *
   * Node target only; a browser artifact is nothing node's loader could use.
   *
   * Derives each path rather than writing it: the handle wrote every one of them on its way out of
   * the build — cache hit included, since a dependent's artifact outlives its own build — so writing
   * again would only re-read each file to be told it is unchanged.
   */
  const publishRedirects = async (ts: TargetState, name: string, built: BuiltBundle): Promise<void> => {
    if (ts.target !== "node" || (!handle.registerHooks && !handle.externalizeEntries)) {
      return;
    }
    // Cleared by what this bundle used to serve, not by what it just published: a rebuild that stops
    // exposing an entry must stop externalizing to the proxy that fronted it.
    const previous = ts.publishedByBundle.get(name);
    if (previous) {
      for (const specifier of previous) {
        ts.specifierToNodeEntry.delete(specifier);
      }
    }
    const now = new Set<string>();
    for (const specifier of built.subpaths.keys()) {
      ts.specifierToNodeEntry.set(specifier, nodeEntryPath(built.file, specifier));
      now.add(specifier);
    }
    ts.publishedByBundle.set(name, now);
    if (handle.registerHooks) {
      await refreshWorkerManifest(handle.cacheDir);
    }
  };

  /**
   * Hand a declared specifier straight to node instead of serving a virtual proxy: the proxy is
   * already on disk, so this drops a fetch round-trip and an `AsyncFunction` compile per isolate, and
   * node's bytecode cache covers what it loads. A suffixed import keeps the virtual path — the suffix
   * is vite's to interpret, and node would take it as part of the URL.
   */
  const externalNodeEntry = (ts: TargetState, bare: string, at: number): { id: string; external: true } | undefined => {
    if (at >= 0 || ts.target !== "node" || !externalizesEntries()) {
      return undefined;
    }
    const file = ts.specifierToNodeEntry.get(bare);
    return file === undefined ? undefined : { id: file, external: true };
  };

  /**
   * Build (or await an in-flight build of) `name` for `ts`'s target, then populate proxies if the
   * handle answered a build this target has not populated yet. Stampede-safe: concurrent callers
   * share one promise. Cleared on settle so a post-invalidate call rebuilds and re-prunes.
   */
  const ensurePopulated = (ts: TargetState, name: string): Promise<void> => {
    const existing = ts.populateInFlight.get(name);
    if (existing) {
      return existing;
    }
    const task = handle.resolve(name, ts.target).then(async (built) => {
      if (ts.moduleMapsByBundle.get(name)?.built !== built) {
        populateProxyMaps(ts, name, built);
        await publishRedirects(ts, name, built);
      }
    });
    ts.populateInFlight.set(name, task);
    const clear = (): void => {
      if (ts.populateInFlight.get(name) === task) {
        ts.populateInFlight.delete(name);
      }
    };
    task.then(clear, clear);
    return task;
  };

  /** `null` only if the entry outlived its map, which registration makes impossible. */
  const proxyCodeOf = (entry: LazyProxy): string | null => {
    let code = entry.code;
    if (code === undefined) {
      const sub = entry.map.get(entry.key);
      if (sub === undefined) {
        return null;
      }
      code = generateProxyCode(entry.quotedFile, sub);
      entry.code = code;
    }
    return code;
  };

  /**
   * The bundle and specifier one of `ts`'s proxy ids names, with the specifier's declared owner while
   * that bundle still declares it; a bundle since removed included. `undefined` for an id of another
   * mode or another cache directory.
   */
  const parseProxyId = (
    ts: TargetState,
    id: string,
  ): { name: string; owner: DeclaredOwner | undefined; specifier: string } | undefined => {
    const infix = ts.proxyIdInfix;
    const at = id.indexOf(infix, VIRTUAL_PREFIX.length);
    if (at < 0) {
      return undefined;
    }
    const name = id.slice(VIRTUAL_PREFIX.length, at);
    const specifier = id.slice(at + infix.length);
    const owner = ownerOfSource(specifier);
    return { name, owner: owner?.name === name ? owner : undefined, specifier };
  };

  /**
   * The proxy the current build of the bundle `id` names serves it with, if any. Waits for a build in
   * flight, so an id minted before a rebuild, or by an earlier run whose importer vitest cached, is
   * answered by the build that will load it.
   */
  const currentProxy = async (
    ts: TargetState,
    id: string,
    owner: DeclaredOwner,
    specifier: string,
    importer: string | undefined,
  ): Promise<LazyProxy | undefined> => {
    await ensurePopulated(ts, owner.name);
    const declared = proxyById.get(id);
    if (declared !== undefined) {
      return declared;
    }
    const mm = ts.moduleMapsByBundle.get(owner.name) as ModuleMap;
    return (await cherryPickOf(ts, owner, mm, specifier, importer))?.proxy;
  };

  /**
   * `resolveId` of a proxy id: the id while a build serves it, else what its specifier resolves to now
   * (another bundle's proxy, or its source: vitest drops a cached importer of it as stale), else an
   * error, as that import would raise. `null` for an id of another mode or cache directory.
   */
  const resolveProxyId = async (
    ctx: PrecookedPluginContext | undefined,
    id: string,
    importer: string | undefined,
  ): Promise<string | VitePluginPrecookedResolveResult | null> => {
    const at = suffixIndex(id, true);
    const bare = bareOf(id, at);
    const ts = getTargetState(modeFor(ctx?.environment?.config?.consumer));
    const parsed = parseProxyId(ts, bare);
    if (parsed === undefined) {
      return null;
    }
    const { name, owner, specifier } = parsed;
    if (owner !== undefined && (await currentProxy(ts, bare, owner, specifier, importer)) !== undefined) {
      return id;
    }
    // Suffix and all (vite may add a query of its own), this plugin included: another bundle may now
    // declare the specifier. Returned whole, so an externalized node entry stays external.
    const source = withSuffix(specifier, id, at);
    const resolved = await ctx?.resolve?.(source, importer ?? owner?.entryFile, { skipSelf: false });
    if (resolved) {
      return resolved;
    }
    throw new Error(
      `precooked: bundle ${JSON.stringify(name)} no longer holds ${JSON.stringify(specifier)}, ` +
        `and it does not resolve without the bundle either.`,
    );
  };

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(userConfig?: VitePluginPrecookedUserConfig, env?: ViteConfigEnv): Record<string, unknown> {
      baseClientMode = detectClientMode(userConfig, env);
      isBuild = env?.command === "build";
      vitestConfigured = process.env.VITEST !== undefined;
      // No `setupFiles`: a node artifact installs the stack remap from its own prologue, so nothing
      // is injected into the consumer's config and nothing outside the vite root has to be read
      // (which is what used to force a `server.fs.allow` widening on linked installs).
      const config: Record<string, unknown> = {};
      if (!baseClientMode) {
        // `test.env`, so each project's workers get the manifests of the handles THIS project
        // configured — a process running several vitest instances at once must not cross them. Keyed
        // on the user config object, which is the one thing every plugin of a project shares.
        const key = (userConfig ?? EMPTY_PROJECT) as object;
        let siblings = manifestsByProject.get(key);
        if (siblings === undefined) {
          siblings = new Set();
          manifestsByProject.set(key, siblings);
        }
        // `execArgv` beside the env: both are read once per worker spawn, and the preload is what puts
        // the hooks in front of vitest's own boot instead of 110 module loads into it.
        config.test = {
          server: { deps: { external: [ARTIFACT_RE] } },
          env: workerManifestEnv(handle, siblings),
          execArgv: workerExecArgv(handle),
        };
      }
      // Keep vite's own dep optimizer (esbuild) from independently discovering and
      // pre-bundling the precooked specifiers — we resolve them to the merged
      // bundle. vite concatenates every plugin's `exclude`, so this is additive.
      if (handle._declaredKeys.length > 0) {
        config.optimizeDeps = { exclude: [...new Set(handle._declaredKeys)] };
      }
      warnShadowedSpecifiers(userConfig, handle, handle._logger);
      return config;
    },

    async configResolved(config?: VitePluginPrecookedResolvedConfig) {
      // Read at resolve time, not here: vitest attaches `_vitest` in ITS `configResolved`, and this
      // plugin is `enforce: "pre"` — so ours has already run by the time that property exists.
      resolvedConfig = config;
      // Before anything can import one: vitest loads setup files per test file, long after this.
      await writeSetupStubs(handle);
      // Before workers exist, so they inherit where it lives. Under vitest the `config` hook has
      // already told each project through `test.env`, which is narrower than the whole process.
      await publishWorkerManifest(handle, !vitestConfigured);
      // Prebuild opt-ins; the rest build lazily on first matching resolveId. Under vitest, also every bundle an
      // earlier run built: its module cache keeps each test file's import of a bundle's proxy resolved, so
      // resolveId (and with it the check of the bundle's inputs) may never run, and a stale artifact would load.
      // A bundle checked only for that reason fails only the tests importing it: its error is logged, and their
      // resolve retries it.
      const ts = getTargetState(modeFor(undefined));
      const checks: Promise<unknown>[] = [];
      if (vitestConfigured) {
        const all = handle._names;
        for (let i = 0, len = all.length; i < len; ++i) {
          const name = all[i] as string;
          if (!prebuildNames.includes(name) && hasBuiltArtifact(handle.cacheDir, name, ts.target)) {
            checks.push(ensurePopulated(ts, name).catch(() => undefined));
          }
        }
      }
      await Promise.all([...prebuildNames.map((name) => ensurePopulated(ts, name)), ...checks]);
    },

    /**
     * Vitest's `fsModuleCache` keys a module on its source and config only. A path this plugin replaces
     * with a proxy of the artifact's slots stays uncached (unless the project loads it as source); every
     * other key carries what `resolveId`'s answers depend on, which an importer's cached code embeds.
     */
    configureVitest(context: VitePluginPrecookedVitestContext) {
      vitestServer = true;
      const define = context.defineCacheKeyGenerator ?? context.experimental_defineCacheKeyGenerator;
      let resolutionKey: string | undefined;
      define?.((module) => {
        const id = module.id;
        if (!isVirtualId(id) && loadFilter.test(id)) {
          const file = bareOf(id, suffixIndex(id, false));
          const entrySpecifier = specifierByEntryFile.get(toComparablePath(file));
          const specifiers = routeSpecifiersOf(
            entrySpecifier,
            entrySpecifier === undefined ? cherryRootForFile(file) : undefined,
          );
          const ts = getTargetState(modeFor(module.environment?.config?.consumer));
          if (specifiers !== undefined && ts.routedPaths.get(specifiers) !== false) {
            return false;
          }
        }
        resolutionKey ??= `${handle.cacheDir}\0${cacheDirIdentity(handle.cacheDir)}\0${externalizesEntries()}\0${proxyIdInfixOf("", handleTag)}`;
        return resolutionKey;
      });
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      async handler(this: PrecookedPluginContext, source: string, importer?: string) {
        if (isVirtualId(source)) {
          return resolveProxyId(this, source, importer);
        }
        const at = suffixIndex(source, false);
        const bare = bareOf(source, at);
        const ts = getTargetState(modeFor(this?.environment?.config?.consumer));
        // Fast path: already populated (prebuilt at configResolved, or
        // lazily populated by a prior import of this specifier or any
        // sibling specifier in the same bundle) for this target.
        const cached = ts.specifierToProxyId.get(bare);
        if (cached !== undefined) {
          return externalNodeEntry(ts, bare, at) ?? withSuffix(cached, source, at);
        }
        if (ts.unresolved.has(bare)) {
          return null; // Asked and answered; only a rebuild can change it.
        }
        const owner = ownerOfSource(bare);
        if (owner === undefined) {
          ts.unresolved.add(bare);
          return null;
        }
        const known = ts.moduleMapsByBundle.get(owner.name)?.cherryPicks.get(bare);
        if (known !== undefined) {
          return withSuffix(known.proxyId, source, at);
        }
        // Lazy path: build the owning bundle on demand.
        await ensurePopulated(ts, owner.name);
        const proxyId = ts.specifierToProxyId.get(bare);
        if (proxyId !== undefined) {
          return externalNodeEntry(ts, bare, at) ?? withSuffix(proxyId, source, at);
        }
        // Not a declared specifier — under `subpaths`, a deep import may still be
        // a reachable module in the chunk. Resolve → realpath → moduleSubpaths.
        const mm = ts.moduleMapsByBundle.get(owner.name) as ModuleMap;
        const pick = await cherryPickOf(ts, owner, mm, bare, importer);
        return pick === undefined ? null : withSuffix(pick.proxyId, source, at);
      },
    },

    load: {
      filter: { id: loadFilter },
      handler(this: PrecookedPluginContext, id) {
        const virtual = isVirtualId(id);
        const bare = bareOf(id, suffixIndex(id, virtual));
        if (!virtual) {
          // A path INTO a precooked package: its declared entry, or (under cherry-pick) any
          // reachable module of it. Synchronous once the project's route to the package is known.
          const entrySpecifier = specifierByEntryFile.get(toComparablePath(bare));
          const root = entrySpecifier === undefined ? cherryRootForFile(bare) : undefined;
          const specifiers = routeSpecifiersOf(entrySpecifier, root);
          if (specifiers === undefined) {
            return null;
          }
          const ts = getTargetState(modeFor(this?.environment?.config?.consumer));
          const routed = ts.routedPaths.get(specifiers);
          if (routed === undefined) {
            return decideRouteThenLoad(this, ts, specifiers, bare, entrySpecifier, root);
          }
          return routed ? pathProxyCode(ts, bare, entrySpecifier, root) : null;
        }
        const entry = proxyById.get(bare);
        if (entry !== undefined) {
          return proxyCodeOf(entry);
        }
        const ts = getTargetState(modeFor(this?.environment?.config?.consumer));
        const parsed = parseProxyId(ts, bare);
        if (parsed?.owner === undefined) {
          return null;
        }
        const owner = parsed.owner;
        const specifier = parsed.specifier;
        const known = ts.moduleMapsByBundle.get(owner.name)?.cherryPicks.get(specifier);
        if (known !== undefined) {
          return proxyCodeOf(known.proxy);
        }
        // Returned as a promise from a sync handler so the hit paths above stay synchronous.
        return currentProxy(ts, bare, owner, specifier, undefined).then((proxy) =>
          proxy === undefined ? null : proxyCodeOf(proxy),
        );
      },
    },

    /**
     * Subscribe each name for both targets (a dev server may serve SSR and a client): a rebuild refreshes that
     * target's maps, drops the old build from its environments and reloads those that served it.
     */
    configureServer(server: Parameters<NonNullable<VitePluginPrecooked["configureServer"]>>[0]) {
      const environments = Object.values(server.environments);
      const names = handle._names;
      const devModes: ProxyMode[] = ["server", "client-dev"];
      for (let i = 0, len = names.length; i < len; ++i) {
        const name = names[i] as string;
        for (let m = 0; m < devModes.length; ++m) {
          const ts = getTargetState(devModes[m] as ProxyMode);
          const proxyIdPrefix = ts.proxyIdPrefixByName.get(name) as string;
          const unsubscribe = handle._subscribe(
            name,
            (built) => {
              populateProxyMaps(ts, name, built);
              // A rebuild re-reads `exports`, so the subpaths node may be redirected to can change.
              publishRedirects(ts, name, built).catch((err: unknown) =>
                handle._logger?.error?.("publishing a rebuilt bundle's redirects failed", err, { name }),
              );
              // What this target's environments serve from the old build (the bundle, its proxies, paths into it), and
              // a reload of each that served any, as vite does when its own prebundled dependencies change.
              const builtFile = toComparablePath(built.file);
              for (let e = 0; e < environments.length; ++e) {
                const env = environments[e] as (typeof environments)[number];
                if (modeFor(env.config.consumer) !== ts.mode) {
                  continue;
                }
                const graph = env.moduleGraph;
                const seen = new Set<VitePluginPrecookedModuleNode>();
                for (const [id, mod] of graph.idToModuleMap) {
                  const file = mod.file;
                  if (
                    id.startsWith(proxyIdPrefix) ||
                    (file !== null && (toComparablePath(file) === builtFile || ownerNameOfPath(file) === name))
                  ) {
                    graph.invalidateModule(mod, seen);
                  }
                }
                // Not on vitest's server: vitest warns that a reload of its browser tester page disrupts the run.
                if (seen.size > 0 && !vitestServer) {
                  env.hot.send({ type: "full-reload", path: "*" });
                }
              }
            },
            ts.target,
          );
          unsubscribers.push(unsubscribe);
        }
      }
    },

    /**
     * Detach handle subscriptions, and release a handle this plugin owns. Idempotent across calls.
     *
     * Not while building: vite fires this after every build, and `build --watch` has more coming — a
     * disposed handle would reject the next one. Everywhere else it is teardown (a dev server closing,
     * a vitest run ending), which is the only chance to close the watchers the handle armed.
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
      if (ownsHandle && !isBuild) {
        handle.dispose();
      }
    },
  };
}
