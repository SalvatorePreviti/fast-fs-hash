import type { PrecookedBundleConfig, PrecookedBundlesHandle, SourceMapsOption } from "./define-bundles-types.ts";

/**
 * Structural shape returned by `precooked()`. Declared without
 * depending on `vite` so consumers don't need vite installed just to
 * import this package; vite's `Plugin` is a structural superset.
 */
export interface VitePluginPrecooked {
  name: string;
  enforce?: "pre" | "post" | undefined;
  config?: (userConfig: Record<string, unknown>) => Record<string, unknown> | undefined;
  configResolved?: () => void | Promise<void>;
  resolveId?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (source: string) => string | null | undefined | Promise<string | null | undefined>;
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
   * Outermost default for {@link PrecookedBundleConfig.prebuild}. The
   * effective value for each bundle is resolved as:
   * per-bundle → handle-level → plugin-level → `false`.
   *
   * Default `false` — bundles build on demand at the first matching
   * `resolveId`. A workspace declaring 10 bundles where only 2 get
   * imported saves the cost of building the other 8. Set `true` for
   * dev-server warm-up or CI runs where every bundle is used.
   */
  prebuild?: boolean | undefined;
}
