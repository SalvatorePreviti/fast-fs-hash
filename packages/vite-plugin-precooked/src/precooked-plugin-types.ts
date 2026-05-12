/**
 * Type surface for the `precooked()` vite plugin entry point.
 *
 * Plugin-side types only — handle-side types
 * (`PrecookedBundleConfig`, `PrecookedBundlesHandle`, `BuiltBundle`,
 * etc.) live in `./define-bundles-types.ts`.
 */

import type { PrecookedBundleConfig, PrecookedBundlesHandle, SourceMapsOption } from "./define-bundles-types.ts";

/**
 * Shape returned by `precooked()`. Declared structurally so consumers
 * don't need `vite` installed just to import this package — vite's
 * `Plugin` is a structural superset, so passing this value into
 * `defineConfig({ plugins: [precooked()] })` still type-checks for vite
 * users.
 */
export interface VitePluginPrecooked {
  name: string;
  enforce?: "pre" | "post" | undefined;
  config?: (userConfig: Record<string, unknown>) => Record<string, unknown> | undefined;
  configResolved?: () => void | Promise<void>;
  resolveId?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (source: string) => string | null | undefined;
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
   * Bundles to make available in this project.
   *
   * Pass a handle from `definePrecookedBundles` to share builds across
   * projects (recommended for vitest workspaces). Or pass an array
   * directly for the single-project case — precooked will create an
   * internal handle scoped to this plugin instance.
   */
  bundles: PrecookedBundlesHandle | readonly PrecookedBundleConfig[];
  /**
   * Source-map emission and stack-trace remap. See {@link SourceMapsOption}.
   * Default `"internal"` (rolldown emits sibling `.map` files; the
   * worker-side wrapper rewrites frames inside `.precook.mjs` artifacts).
   *
   * Set to `false` / `"none"` to skip sourcemap generation entirely
   * (smaller bundles, faster builds, raw bundled coordinates in
   * `error.stack`).
   */
  sourceMaps?: SourceMapsOption | undefined;
}
