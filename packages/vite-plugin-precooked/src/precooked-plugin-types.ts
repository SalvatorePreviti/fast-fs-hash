import type {
  DefinePrecookedBundlesOptions,
  PrecookedBundleConfig,
  PrecookedBundlesHandle,
} from "./define-bundles-types.ts";

/**
 * Subset of vite's plugin context read by `resolveId` and `load`. One plugin instance serves
 * several environments; outside vitest, `environment.config.consumer` tells whether THIS request is
 * client- or server-bound, so the right per-target build is picked. Under vitest, or without an
 * environment, the config hook's detection decides.
 */
export interface PrecookedPluginContext {
  environment?: { config?: { consumer?: "client" | "server" | undefined } | undefined } | undefined;
  /**
   * Vite's resolver, aliases and every plugin included: `load` asks it whether a package is routed
   * here, `resolveId` where the specifier of a proxy id no build serves any more resolves now.
   */
  resolve?:
    | ((
        source: string,
        importer: string | undefined,
        options: { skipSelf: boolean },
      ) => Promise<VitePluginPrecookedResolveResult | null>)
    | undefined;
}

/** What vitest passes a cache key generator for each module it is about to cache. */
export interface VitePluginPrecookedCacheKeyContext {
  id: string;
  environment?: { config?: { consumer?: "client" | "server" | undefined } | undefined } | undefined;
}

/** A string joins the module's cache key; `false` keeps the module out of the cache. */
export type VitePluginPrecookedCacheKeyGenerator = (context: VitePluginPrecookedCacheKeyContext) => string | false;

/**
 * The slice of vitest's `configureVitest` context the plugin uses: the generator's 5.x name, and the
 * name vitest 4.0.11+ gave it while `fsModuleCache` was experimental.
 */
export interface VitePluginPrecookedVitestContext {
  defineCacheKeyGenerator?: ((generator: VitePluginPrecookedCacheKeyGenerator) => void) | undefined;
  experimental_defineCacheKeyGenerator?: ((generator: VitePluginPrecookedCacheKeyGenerator) => void) | undefined;
}

/** Id pre-filter, evaluated in rust so non-matching ids never reach JS. */
export interface VitePluginPrecookedIdFilter {
  /** Ids matching this pattern reach the handler. */
  id?: RegExp | undefined;
}

/**
 * A rollup-style hook: an optional rust-evaluated `filter` plus the JS handler
 * that runs only for the ids it lets through.
 */
export interface VitePluginPrecookedHook<THandler> {
  /** Narrows candidate ids before the handler is called. */
  filter?: VitePluginPrecookedIdFilter | undefined;
  /** Runs for ids the filter admitted. */
  handler: THandler;
}

/** What `load` returns for a proxy module: source, and never a map (it is generated). */
export interface VitePluginPrecookedLoadResult {
  /** The proxy module's source. */
  code: string;
  /** Always absent — the proxy is generated, not transformed. */
  map?: string | null | undefined;
}

/** The slice of vite's dev server the plugin touches, to drop what a rebuild made stale. */
export interface VitePluginPrecookedServer {
  /** Each environment (vite's `server.environments`): where a rebuilt bundle's modules get dropped. */
  environments: Readonly<Record<string, VitePluginPrecookedEnvironment>>;
}

/** A dev server environment, reduced to what a rebuild reads. */
export interface VitePluginPrecookedEnvironment {
  /** Whom it serves: a browser or the server. */
  config: { consumer: "client" | "server" };
  /** Its module graph. */
  moduleGraph: VitePluginPrecookedModuleGraph;
  /** Its HMR channel, to reload what it serves once a rebuild drops the old build. */
  hot: { send(payload: { type: "full-reload"; path: "*" }): void };
}

/** A vite module-graph node, reduced to the fields a rebuild matches. */
export interface VitePluginPrecookedModuleNode {
  /** The module's id, as vite stores it. */
  id: string | null;
  /** The module's id without its query: the file's path for a module on disk. */
  file: string | null;
}

/** The members of an environment's module graph a rebuild needs. */
export interface VitePluginPrecookedModuleGraph {
  /** Every module the environment loaded, by id. */
  idToModuleMap: ReadonlyMap<string, VitePluginPrecookedModuleNode>;
  /** Drop it and its importers, so the next request loads and transforms them again; `seen` collects them. */
  invalidateModule(mod: VitePluginPrecookedModuleNode, seen: Set<VitePluginPrecookedModuleNode>): void;
}

/**
 * A resolution as an object, in vite's shape: a declared entry's on-disk node-entry proxy, marked
 * external so node loads it, or vite's own answer for a proxy id no build serves any more.
 */
export interface VitePluginPrecookedResolveResult {
  /** The resolved id: for the node-entry proxy, its absolute path. */
  id: string;
  /** Whether the module leaves vite's graph, as vite reads it. */
  external?: boolean | "absolute" | "relative" | undefined;
}

/**
 * The fields of vite's resolved config the plugin reads. `_vitest` is vitest's own resolved options,
 * which is where the watch flag survives CLI merging; `server.watch` is nulled by vitest in run mode.
 */
export interface VitePluginPrecookedResolvedConfig {
  readonly _vitest?: { readonly watch?: boolean };
  readonly server?: { readonly watch?: unknown };
}

/**
 * The fields of the user config the `config` hook reads: whether this is a browser project, and the
 * aliases a declared specifier has to be claimed back from — see `declaredAliasClaims`.
 */
export interface VitePluginPrecookedUserConfig {
  test?: { browser?: { enabled?: boolean } };
  /** Either shape vite accepts: the array form, or the `{ find: replacement }` object. */
  resolve?: { alias?: unknown };
}

/**
 * Structural shape returned by `precooked()`, declared without a `vite`
 * dependency so consumers needn't install vite to import this package. Each
 * member mirrors the vite hook of the same name.
 */
export interface VitePluginPrecooked {
  /** Plugin name, as vite reports it in errors and timings. */
  name: string;
  /** `"pre"`: the precooked specifiers must resolve before vite's own resolver sees them. */
  enforce?: "pre" | "post" | undefined;
  /** Contributes the worker setup file, the artifact externals list and `optimizeDeps.exclude`. */
  config?: (
    userConfig: VitePluginPrecookedUserConfig,
    env?: { command?: "build" | "serve"; isSsrBuild?: boolean },
  ) => Record<string, unknown> | undefined;
  /**
   * Builds the bundles opted into `prebuild` and, under vitest, checks every bundle an earlier run built (rebuilt
   * when its inputs changed); the rest stay lazy. Keeps the resolved config.
   */
  configResolved?: (config?: VitePluginPrecookedResolvedConfig) => void | Promise<void>;
  /**
   * Maps a precooked specifier to its virtual proxy id, or — for a declared entry under
   * `externalizeEntries` — to its on-disk node-entry proxy, marked external so node loads it. A proxy
   * id no build serves any more resolves as its specifier does now (another bundle's proxy, or its
   * source); a proxy id of another handle (another cache directory) is left to the plugin serving it.
   */
  resolveId?: VitePluginPrecookedHook<
    (
      source: string,
      importer?: string,
    ) =>
      | string
      | VitePluginPrecookedResolveResult
      | null
      | undefined
      | Promise<string | VitePluginPrecookedResolveResult | null | undefined>
  >;
  /**
   * Emits the proxy module that re-exports from the on-disk artifact. Async only when it must first
   * build the bundle a proxy id names (an earlier run minted it, or a rebuild is in flight), or ask
   * vite's resolver whether a path's package is routed through the plugin.
   */
  load?: VitePluginPrecookedHook<
    (
      id: string,
    ) =>
      | string
      | VitePluginPrecookedLoadResult
      | null
      | undefined
      | Promise<string | VitePluginPrecookedLoadResult | null | undefined>
  >;
  /** Tells vitest's `fsModuleCache` what the served modules depend on beyond their own source. */
  configureVitest?: (context: VitePluginPrecookedVitestContext) => void;
  /** Subscribes to rebuilds, so a dev server drops the old build and reloads what served it. */
  configureServer?: (server: VitePluginPrecookedServer) => void;
  /** Drops those subscriptions. */
  closeBundle?: () => void;
}

/**
 * The plugin carries no configuration of its own: everything is declared on the
 * handle, and the array shorthand is that same option set inline. A handle is
 * already configured, so pairing it with options is a type error rather than the
 * silent no-op it would otherwise be.
 */
export type PrecookedOptions =
  | ({
      /** A handle from `definePrecookedBundles`, shared so each bundle builds at
       *  most once (per target) across every project that uses it. */
      handle: PrecookedBundlesHandle;
      bundles?: never;
      // Spelled out rather than omitted: a union member only needs ONE match for
      // excess-property checking, so leaving these off would let `cacheDir` in
      // silently through the shorthand branch — the very no-op this shape exists
      // to prevent.
    } & { [K in keyof DefinePrecookedBundlesOptions]?: never })
  | ({
      /** Bundle definitions for a single project; a handle is built internally. */
      bundles: readonly PrecookedBundleConfig[];
      handle?: never;
    } & DefinePrecookedBundlesOptions);
