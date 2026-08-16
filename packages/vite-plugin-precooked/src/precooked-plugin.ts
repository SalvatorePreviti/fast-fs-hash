/// <reference types="node" />
import { dirname } from "node:path";
import { PRECOOK_INFIX } from "./cache.ts";
import { resolveConditions, resolveWithConditions } from "./conditions.ts";
import { definePrecookedBundles } from "./define-bundles.ts";
import type {
  BuiltBundle,
  DefinePrecookedBundlesOptions,
  PrecookedBundlesHandle,
  PrecookedTarget,
  ResolvedConditions,
} from "./define-bundles-types.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { generateProxyCode, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { createPackageJsonReader } from "./package-json.ts";
import { escapeRegex, safeRealpath, toComparablePath } from "./path-utils.ts";
import type { PrecookedOptions, PrecookedPluginContext, VitePluginPrecooked } from "./precooked-plugin-types.ts";
import { writeSetupStubs } from "./precooked-setup.ts";

interface LazyProxy {
  quotedFile: string;
  sub: SubpathInfo;
  code: string | undefined;
}

/** Per-bundle inputs for on-demand cherry-pick resolution (Reading B). */
interface ModuleMap {
  quotedFile: string;
  moduleSubpaths: ReadonlyMap<string, SubpathInfo>;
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
  specifierToProxyId: Map<string, string>;
  specifiersByBundle: Map<string, Set<string>>;
  moduleMapsByBundle: Map<string, ModuleMap>;
  cherryAddedByBundle: Map<string, Set<string>>;
  /** Shares an in-flight build+populate across concurrent resolveId calls. */
  populateInFlight: Map<string, Promise<void>>;
}

/** Our artifacts, for vitest's externalization list. Vitest inlines anything
 *  outside `node_modules`, and an SSR-transformed artifact reports coordinates
 *  the sibling `.map` cannot resolve — so a `cacheDir` elsewhere would silently
 *  lose stack remapping, and pay a transform of a multi-MB bundle for it. */
const ARTIFACT_RE = new RegExp(`\\.${PRECOOK_INFIX}\\.mjs$`);

/**
 * Vite's dev-server path for an on-disk file. Used for every mode but `client-build`:
 * `environment: "jsdom"` puts vitest's transform in WEB mode even with browser mode off,
 * and vite's client `import-analysis` cannot resolve a `file://` specifier. `/@fs/` is
 * also the one form vitest 2.x's `toFilePath` handles ahead of its absolute-path rewrite,
 * which is what a `file://` URL was previously needed to dodge.
 */
const fsServedUrl = (file: string): string => "/@fs/" + file.replace(/^[/\\]+/, "").replace(/\\/g, "/");

/** First char of {@link VIRTUAL_PREFIX}, so the common id skips the string compare entirely. */
const VIRTUAL_PREFIX_CODE = VIRTUAL_PREFIX.charCodeAt(0);

interface ViteConfigEnv {
  command?: "build" | "serve" | undefined;
  isSsrBuild?: boolean | undefined;
  ssrBuild?: boolean | undefined;
}

/**
 * Is this run browser-targeted (client) by default? Under vitest, only browser
 * mode is; node pools stay server. Plain vite: `serve`/client-`build` are client,
 * `build --ssr` is server. Refined per-request via the Environment API when present.
 */
const detectClientMode = (
  userConfig: { test?: { browser?: { enabled?: boolean } } } | undefined,
  env: ViteConfigEnv | undefined
): boolean => {
  if (process.env.VITEST) {
    return userConfig?.test?.browser?.enabled === true;
  }
  if (env?.command === "build") {
    return !(env.isSsrBuild ?? env.ssrBuild ?? false);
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
  const handle: PrecookedBundlesHandle =
    options.handle ?? definePrecookedBundles(options.bundles, options as DefinePrecookedBundlesOptions);
  // Detected in the `config` hook. `baseClientMode` is the instance default
  // (used by vite 5 and by `configResolved`); `isBuild` distinguishes a
  // production `vite build` (bundle by real path) from a dev server (`/@fs/`).
  let baseClientMode = false;
  let isBuild = false;
  // Set in `config`: whether it was vitest that configured this instance.
  let vitestConfigured = false;

  // Proxy code (a tiny module) is target-independent given its inputs, so keep
  // it in one instance-wide map keyed by the (mode-qualified) proxy id.
  const proxyById = new Map<string, LazyProxy>();
  const targetStates = new Map<ProxyMode, TargetState>();

  const createTargetState = (mode: ProxyMode): TargetState => {
    const proxyIdPrefixByName = new Map<string, string>();
    for (let i = 0, len = handle._names.length; i < len; ++i) {
      const n = handle._names[i] as string;
      proxyIdPrefixByName.set(n, `${VIRTUAL_PREFIX}${n}:${mode}:proxy:`);
    }
    return {
      mode,
      target: modeTarget(mode),
      proxyIdPrefixByName,
      specifierToProxyId: new Map(),
      specifiersByBundle: new Map(),
      moduleMapsByBundle: new Map(),
      cherryAddedByBundle: new Map(),
      populateInFlight: new Map(),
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

  // The mode for THIS request: prefer the per-environment consumer (vite 6+),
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
    name: string
  ): Promise<string | undefined> =>
    resolveWithConditions(baseDir, specifier, target, undefined, conditionsForBundle(name));

  const conditionsForBundle = (name: string): ResolvedConditions =>
    resolveConditions(handle.bundles.find((b) => b.name === name)?.conditions);

  // A directory inside the bundle's package, so a bare deep specifier resolves
  // by self-reference (the package's own `exports`, incl. `./*` patterns).
  const entryDirForBundle = (name: string): string => {
    const cfg = handle.bundles.find((b) => b.name === name);
    const first = cfg && Object.values(cfg.entries)[0];
    return first ? dirname(first) : handle.projectRoot;
  };

  // Serve a deep import as a cherry-pick from `name`'s shared chunk if it
  // resolves to one of the bundle's reachable modules. Returns the proxy id.
  const resolveCherryPick = async (
    ts: TargetState,
    name: string,
    bare: string,
    importer: string | undefined
  ): Promise<string | undefined> => {
    const mm = ts.moduleMapsByBundle.get(name);
    if (!mm || mm.moduleSubpaths.size === 0) {
      return undefined;
    }
    // Self-reference from inside the package first (covers bare deep specifiers
    // via the package's own exports); fall back to the importer for relative ids.
    let resolved = await resolveModuleFrom(entryDirForBundle(name), bare, ts.target, name);
    if (resolved === undefined && importer !== undefined) {
      resolved = await resolveModuleFrom(dirname(importer), bare, ts.target, name);
    }
    if (resolved === undefined) {
      return undefined;
    }
    let sub = mm.moduleSubpaths.get(toComparablePath(resolved));
    if (sub === undefined) {
      const real = safeRealpath(resolved);
      if (real !== resolved) {
        sub = mm.moduleSubpaths.get(toComparablePath(real));
      }
    }
    if (sub === undefined) {
      return undefined;
    }
    const proxyIdPrefix = ts.proxyIdPrefixByName.get(name) as string;
    const proxyId = proxyIdPrefix + bare;
    ts.specifierToProxyId.set(bare, proxyId);
    proxyById.set(proxyId, { quotedFile: mm.quotedFile, sub, code: undefined });
    let added = ts.cherryAddedByBundle.get(name);
    if (added === undefined) {
      added = new Set();
      ts.cherryAddedByBundle.set(name, added);
    }
    added.add(bare);
    return proxyId;
  };
  // Declared-key → bundle name, so lazy resolveId maps a bare specifier (or
  // `pkg/subpath`) to its bundle before any build. Last-declared wins on collision.
  const declaredKeyToBundleName = new Map<string, string>();
  for (let i = 0, bLen = handle.bundles.length; i < bLen; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    const keys = Object.keys(b.entries);
    for (let k = 0, kLen = keys.length; k < kLen; ++k) {
      declaredKeyToBundleName.set(keys[k] as string, b.name);
    }
  }

  // Loose filter: declared-key head segments plus our virtual prefix.
  // Sort by length-desc so longer prefixes win the alternation (avoids
  // backtracking when one key is a prefix of another).
  const keysAlt = [...handle._declaredKeys]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join("|");
  const escapedVirtualPrefix = escapeRegex(VIRTUAL_PREFIX);
  // A declared key matches only at a `/`, `?`, `#`, or end boundary so
  // `react` can't swallow `react-dom`.
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*|(?=[?#]|$))|${escapedVirtualPrefix})`)
      : new RegExp(`^${escapedVirtualPrefix}`);
  const readNearestPackageJson = createPackageJsonReader();
  // Package root → bundle, for cherry-pick bundles only. `resolveId` cannot serve a deep
  // import written as a relative (or absolute) path: its filter sees the specifier alone,
  // and nothing in `../../packages/pkg/x` says which package it lands in — only the
  // importer does, which the filter cannot see. By `load` the id IS the resolved absolute
  // path, so one precise root test covers every spelling.
  const cherryRoots: Array<{ root: string; name: string; specifiers: string[] }> = [];
  for (let i = 0, bLen = handle.bundles.length; i < bLen; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    if (b.subpaths === undefined || b.subpaths === false) {
      continue;
    }
    for (const [specifier, entryPath] of Object.entries(b.entries)) {
      const pkg = readNearestPackageJson(entryPath);
      if (!pkg) {
        continue;
      }
      const root = toComparablePath(pkg.dir);
      const existing = cherryRoots.find((r) => r.root === root);
      if (existing) {
        existing.specifiers.push(specifier);
      } else {
        cherryRoots.push({ root, name: b.name, specifiers: [specifier] });
      }
    }
  }
  const cherryRootsAlt = cherryRoots
    .map((r) => r.root)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join("|");
  const loadFilter =
    cherryRootsAlt.length > 0
      ? new RegExp(`^(?:${escapedVirtualPrefix}|(?:${cherryRootsAlt})[/\\\\])`)
      : new RegExp(`^${escapedVirtualPrefix}`);

  /** The cherry-pick package `file` sits inside, if any. */
  const cherryRootForFile = (file: string): (typeof cherryRoots)[number] | undefined => {
    for (let i = 0, len = cherryRoots.length; i < len; ++i) {
      const r = cherryRoots[i] as (typeof cherryRoots)[number];
      const c = file.charCodeAt(r.root.length);
      if ((c === 47 || c === 92) && file.startsWith(r.root)) {
        return r;
      }
    }
    return undefined;
  };

  /**
   * Proxy source for a module imported by a path INTO a precooked package, so it resolves to the
   * chunk's copy rather than being loaded a second time. `null` leaves the file to load normally.
   *
   * Never builds: it serves only what a prior `resolveId` already populated. That is also the scope
   * test — a project that resolves the package elsewhere (an alias back to source, so it can test
   * its own internals) never populates it here, and must go on loading source or its tests meet two
   * copies of the very module they are patching.
   */
  const loadFromPackageSource = (file: string, consumer: "client" | "server" | undefined): string | null => {
    const r = cherryRootForFile(file);
    if (r === undefined) {
      return null;
    }
    const ts = getTargetState(modeFor(consumer));
    let served = false;
    for (let i = 0, len = r.specifiers.length; i < len && !served; ++i) {
      served = ts.specifierToProxyId.has(r.specifiers[i] as string);
    }
    const mm = served ? ts.moduleMapsByBundle.get(r.name) : undefined;
    if (!mm || mm.moduleSubpaths.size === 0) {
      return null;
    }
    let sub = mm.moduleSubpaths.get(toComparablePath(file));
    if (sub === undefined) {
      const real = safeRealpath(file);
      if (real !== file) {
        sub = mm.moduleSubpaths.get(toComparablePath(real));
      }
    }
    return sub === undefined ? null : generateProxyCode(mm.quotedFile, sub);
  };

  /**
   * Where a `?query` / `#hash` suffix begins, or `id.length` when there is none — so map lookups hit
   * the bare specifier and a suffixed id (`pkg/sub?raw`, `virtual:…?v=`) does not miss. An index
   * rather than a pair: this runs on every resolve and load, and the common case now allocates nothing.
   *
   * Scanning from index 1, because a leading `#` is node's imports-field prefix — `#setup` is a whole
   * specifier, not an empty one with a hash, and that is the shape a precooked setup entry takes.
   */
  const suffixIndex = (id: string): number => {
    const len = id.length;
    for (let i = 1; i < len; ++i) {
      const c = id.charCodeAt(i);
      if (c === 63 /* ? */) {
        return i;
      }
      // Tested only on a `#`, which is rare: in one of our own proxy ids the id ENDS in the
      // specifier, whose `#` would otherwise cut the lookup key short and lose the module.
      if (c === 35 && (id.charCodeAt(0) !== VIRTUAL_PREFIX_CODE || !id.startsWith(VIRTUAL_PREFIX))) {
        return i;
      }
    }
    return len;
  };

  /** `id`'s specifier without its suffix, allocating only when there is one. */
  const bareOf = (id: string, at: number): string => (at === id.length ? id : id.slice(0, at));

  /** Re-attach whatever suffix `id` carried to a resolved `base`. */
  const withSuffix = (base: string, id: string, at: number): string => (at === id.length ? base : base + id.slice(at));

  const unsubscribers: Array<() => void> = [];

  // From the handle: the setup file is installed once per process, so it has to
  // reflect what the bundles actually emit, not a plugin-local opinion.

  const populateProxyMaps = (ts: TargetState, name: string, built: BuiltBundle): void => {
    const proxyIdPrefix = ts.proxyIdPrefixByName.get(name) as string;
    const nextSpecifiers = new Set<string>();
    const target = ts.mode === "client-build" ? built.file : fsServedUrl(built.file);
    const quotedFile = JSON.stringify(target);
    built.subpaths.forEach((sub, specifier) => {
      nextSpecifiers.add(specifier);
      const proxyId = proxyIdPrefix + specifier;
      ts.specifierToProxyId.set(specifier, proxyId);
      // Defer the proxy ESM source: store the inputs and let `load` fill
      // `code` on first hit. Workspaces declaring 100+ subpaths but
      // importing a handful skip the rest entirely.
      proxyById.set(proxyId, { quotedFile, sub, code: undefined });
    });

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

    // Drop cherry-picks resolved against the previous build (their file/slots
    // may have changed), then refresh the module map for on-demand resolution.
    const prevCherry = ts.cherryAddedByBundle.get(name);
    if (prevCherry) {
      for (const specifier of prevCherry) {
        const staleProxyId = proxyIdPrefix + specifier;
        if (ts.specifierToProxyId.get(specifier) === staleProxyId) {
          ts.specifierToProxyId.delete(specifier);
        }
        proxyById.delete(staleProxyId);
      }
      prevCherry.clear();
    }
    ts.moduleMapsByBundle.set(name, { quotedFile, moduleSubpaths: built.moduleSubpaths });
  };

  /**
   * Build (or await an in-flight build of) `name` for `ts`'s target, then
   * populate proxies. Stampede-safe: concurrent callers share one promise.
   * Cleared on settle so a post-invalidate call rebuilds and re-prunes.
   */
  const ensurePopulated = (ts: TargetState, name: string): Promise<void> => {
    const existing = ts.populateInFlight.get(name);
    if (existing) {
      return existing;
    }
    const task = handle.resolve(name, ts.target).then((built) => {
      populateProxyMaps(ts, name, built);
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

  const proxyCodeOf = (entry: LazyProxy): string => {
    let code = entry.code;
    if (code === undefined) {
      code = generateProxyCode(entry.quotedFile, entry.sub);
      entry.code = code;
    }
    return code;
  };

  /**
   * A proxy id that resolved but does not load. Cherry-pick proxies are registered by `resolveId`
   * and dropped by the next `populateProxyMaps`, and the two run on separate round-trips from a
   * worker — so an id minted before a rebuild, or by a *different* target's resolve, is gone by the
   * time it is asked for. Recover it the way it was minted: rebuild the bundle, then re-run the
   * cherry-pick for the specifier the id carries. Only a genuinely unknown id stays `null`, which
   * the runner reports as "Cannot find module <virtual id>".
   */
  const reloadProxyAfterRebuild = async (
    consumer: "client" | "server" | undefined,
    bare: string
  ): Promise<string | null> => {
    const ts = getTargetState(modeFor(consumer));
    let name: string | undefined;
    let specifier = "";
    for (const [candidate, prefix] of ts.proxyIdPrefixByName) {
      if (bare.startsWith(prefix)) {
        name = candidate;
        specifier = bare.slice(prefix.length);
        break;
      }
    }
    if (name === undefined) {
      return null;
    }
    await ensurePopulated(ts, name);
    let entry = proxyById.get(bare);
    if (entry === undefined && specifier !== "") {
      // Not restored by the rebuild: `populateProxyMaps` republishes declared specifiers only.
      await resolveCherryPick(ts, name, specifier, undefined);
      entry = proxyById.get(bare);
    }
    return entry === undefined ? null : proxyCodeOf(entry);
  };

  // Per-bundle wins over handle-level, already merged onto `b.prebuild` by
  // definePrecookedBundles — so this is just a read.
  const prebuildNames: string[] = [];
  for (let i = 0, len = handle.bundles.length; i < len; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    if (b.prebuild === true) {
      prebuildNames.push(b.name);
    }
  }

  /**
   * Bundle owning `source`: exact declared key, or the longest `/`-boundary
   * prefix that is a declared key (covers arbitrarily deep cherry-pick paths).
   * The resolveId filter already gates entry to plausibly-precooked specifiers.
   */
  const findBundleNameForSource = (source: string): string | undefined => {
    const exact = declaredKeyToBundleName.get(source);
    if (exact !== undefined) {
      return exact;
    }
    let i = source.lastIndexOf("/");
    while (i > 0) {
      const hit = declaredKeyToBundleName.get(source.slice(0, i));
      if (hit !== undefined) {
        return hit;
      }
      i = source.lastIndexOf("/", i - 1);
    }
    return undefined;
  };

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(userConfig?: { test?: { browser?: { enabled?: boolean } } }, env?: ViteConfigEnv): Record<string, unknown> {
      baseClientMode = detectClientMode(userConfig, env);
      isBuild = env?.command === "build";
      vitestConfigured = process.env.VITEST !== undefined;
      // No `setupFiles`: a node artifact installs the stack remap from its own prologue, so nothing
      // is injected into the consumer's config and nothing outside the vite root has to be read
      // (which is what used to force a `server.fs.allow` widening on linked installs).
      const config: Record<string, unknown> = {};
      if (!baseClientMode) {
        config.test = { server: { deps: { external: [ARTIFACT_RE] } } };
      }
      // Keep vite's own dep optimizer (esbuild) from independently discovering and
      // pre-bundling the precooked specifiers — we resolve them to the merged
      // bundle. vite concatenates every plugin's `exclude`, so this is additive.
      if (handle._declaredKeys.length > 0) {
        config.optimizeDeps = { exclude: [...new Set(handle._declaredKeys)] };
      }
      return config;
    },

    async configResolved() {
      // Before anything can import one: vitest loads setup files per test file, long after this.
      await writeSetupStubs(handle);
      // Only prebuild opt-ins; the rest build lazily on first matching resolveId.
      if (prebuildNames.length === 0) {
        return;
      }
      const ts = getTargetState(modeFor(undefined));
      await Promise.all(prebuildNames.map((name) => ensurePopulated(ts, name)));
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      async handler(this: PrecookedPluginContext, source: string, importer?: string) {
        const at = suffixIndex(source);
        const bare = bareOf(source, at);
        if (bare.startsWith(VIRTUAL_PREFIX)) {
          return source;
        }
        const ts = getTargetState(modeFor(this?.environment?.config?.consumer));
        // Fast path: already populated (prebuilt at configResolved, or
        // lazily populated by a prior import of this specifier or any
        // sibling specifier in the same bundle) for this target.
        const cached = ts.specifierToProxyId.get(bare);
        if (cached !== undefined) {
          return withSuffix(cached, source, at);
        }
        // Lazy path: build the owning bundle on demand.
        const name = findBundleNameForSource(bare);
        if (name === undefined) {
          return null;
        }
        await ensurePopulated(ts, name);
        const proxyId = ts.specifierToProxyId.get(bare);
        if (proxyId !== undefined) {
          return withSuffix(proxyId, source, at);
        }
        // Not a declared specifier — under `subpaths`, a deep import may still be
        // a reachable module in the chunk. Resolve → realpath → moduleSubpaths.
        const cherry = await resolveCherryPick(ts, name, bare, importer);
        return cherry === undefined ? null : withSuffix(cherry, source, at);
      },
    },

    load: {
      filter: { id: loadFilter },
      handler(this: PrecookedPluginContext, id) {
        const bare = bareOf(id, suffixIndex(id));
        if (!bare.startsWith(VIRTUAL_PREFIX)) {
          // Deep import into a precooked package's own source tree.
          return loadFromPackageSource(bare, this?.environment?.config?.consumer);
        }
        const entry = proxyById.get(bare);
        if (!entry) {
          // Returned as a promise from a sync handler so the hit path above stays synchronous.
          return reloadProxyAfterRebuild(this?.environment?.config?.consumer, bare);
        }
        return proxyCodeOf(entry);
      },
    },

    /**
     * Subscribe to handle-level rebuild events. A dev server may serve both a
     * server (SSR) and a client environment, so subscribe each name for both
     * targets; the callback refreshes that target's maps and invalidates its
     * server module graph. Passive subscriptions on an unused target are inert.
     */
    configureServer(server: Parameters<NonNullable<VitePluginPrecooked["configureServer"]>>[0]) {
      const graph = server.moduleGraph;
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
              for (const specifier of built.subpaths.keys()) {
                const mod = graph.getModuleById(proxyIdPrefix + specifier);
                if (mod) {
                  graph.invalidateModule(mod);
                }
              }
            },
            ts.target
          );
          unsubscribers.push(unsubscribe);
        }
      }
    },

    /** Detach handle subscriptions. Idempotent across multiple calls. */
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
