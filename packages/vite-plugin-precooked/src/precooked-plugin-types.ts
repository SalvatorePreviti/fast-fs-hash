import type { PrecookedBundleConfig, PrecookedBundlesHandle, SourceMapsOption } from "./define-bundles-types.ts";

/**
 * Subset of vite's plugin context read during `resolveId`. Under vite 6+ a
 * single plugin instance serves several environments; `environment.config.consumer`
 * tells us whether THIS request is client- or server-bound so we pick the right
 * per-target build. Absent on vite 5 (we fall back to the config-hook detection).
 */
export interface PrecookedPluginContext {
  environment?: { config?: { consumer?: "client" | "server" | undefined } | undefined } | undefined;
}

/**
 * Structural shape returned by `precooked()`, declared without a `vite`
 * dependency so consumers needn't install vite to import this package.
 */
export interface VitePluginPrecooked {
  name: string;
  enforce?: "pre" | "post" | undefined;
  config?: (
    userConfig: { test?: { browser?: { enabled?: boolean } } },
    env?: { command?: "build" | "serve"; isSsrBuild?: boolean; ssrBuild?: boolean }
  ) => Record<string, unknown> | undefined;
  configResolved?: () => void | Promise<void>;
  resolveId?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (source: string, importer?: string) => string | null | undefined | Promise<string | null | undefined>;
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

export interface PrecookedOptions {
  /**
   * Bundles to expose in this project. Pass a handle from
   * `definePrecookedBundles` to share builds across vitest workspace
   * projects, or an array shorthand for a single project.
   */
  bundles: PrecookedBundlesHandle | readonly PrecookedBundleConfig[];
  /**
   * Source-map emission and worker-side stack-trace remap.
   * Default `"internal"`. See {@link SourceMapsOption}.
   */
  sourceMaps?: SourceMapsOption | undefined;
  /**
   * Outermost default for {@link PrecookedBundleConfig.prebuild}: per-bundle →
   * handle-level → plugin-level → `false`. Default `false` (bundles build on first
   * matching resolveId); set `true` for dev warm-up or CI where every bundle runs.
   */
  prebuild?: boolean | undefined;
  /**
   * Cache directory, forwarded to `definePrecookedBundles` only when `bundles`
   * is the array shorthand. Ignored when `bundles` is a pre-built handle — set
   * `cacheDir` on the handle instead. Default `<projectRoot>/node_modules/.precooked`.
   */
  cacheDir?: string | undefined;
}
