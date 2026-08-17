import type {
  DefinePrecookedBundlesOptions,
  PrecookedBundleConfig,
  PrecookedBundlesHandle,
} from "./define-bundles-types.ts";

/**
 * Subset of vite's plugin context read during `resolveId`. Under vite 6+ a
 * single plugin instance serves several environments; `environment.config.consumer`
 * tells us whether THIS request is client- or server-bound so we pick the right
 * per-target build. Absent on vite 5 (we fall back to the config-hook detection).
 */
export interface PrecookedPluginContext {
  environment?: { config?: { consumer?: "client" | "server" | undefined } | undefined } | undefined;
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

/** The slice of vite's dev server the plugin touches, to invalidate stale proxies. */
export interface VitePluginPrecookedServer {
  /** Where a rebuilt bundle's stale proxy modules get dropped. */
  moduleGraph: VitePluginPrecookedModuleGraph;
}

/** A vite module-graph node, reduced to the field we key on. */
export interface VitePluginPrecookedModuleNode {
  /** The module's id, as vite stores it. */
  id: string;
}

/** The two `ModuleGraph` methods a rebuild needs. */
export interface VitePluginPrecookedModuleGraph {
  /** Look up a served proxy module by its id. */
  getModuleById(id: string): VitePluginPrecookedModuleNode | null | undefined;
  /** Drop it, so the next request re-runs `load`. */
  invalidateModule(mod: VitePluginPrecookedModuleNode): void;
}

/** A resolution that leaves vite's graph: node loads `id` itself. */
export interface VitePluginPrecookedResolveResult {
  /** Absolute path to the on-disk node-entry proxy. */
  id: string;
  external: true;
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
    env?: { command?: "build" | "serve"; isSsrBuild?: boolean; ssrBuild?: boolean }
  ) => Record<string, unknown> | undefined;
  /** Builds the bundles opted into `prebuild`; the rest stay lazy, and keeps the resolved config. */
  configResolved?: (config?: VitePluginPrecookedResolvedConfig) => void | Promise<void>;
  /**
   * Maps a precooked specifier to its virtual proxy id, or — for a declared entry under
   * `externalizeEntries` — to its on-disk node-entry proxy, marked external so node loads it.
   */
  resolveId?: VitePluginPrecookedHook<
    (
      source: string,
      importer?: string
    ) =>
      | string
      | VitePluginPrecookedResolveResult
      | null
      | undefined
      | Promise<string | VitePluginPrecookedResolveResult | null | undefined>
  >;
  /** Emits the proxy module that re-exports from the on-disk artifact. */
  /** Async on one path only: a proxy whose bundle rebuilt between resolve and load is rebuilt here. */
  load?: VitePluginPrecookedHook<
    (
      id: string
    ) =>
      | string
      | VitePluginPrecookedLoadResult
      | null
      | undefined
      | Promise<string | VitePluginPrecookedLoadResult | null | undefined>
  >;
  /** Subscribes to rebuilds so a watch-mode change invalidates the served proxies. */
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
