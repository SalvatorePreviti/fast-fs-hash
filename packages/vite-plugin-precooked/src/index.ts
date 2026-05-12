/**
 * Public entry point for vite-plugin-precooked.
 *
 * - Runtime exports: {@link precooked} (the vite plugin),
 *   {@link definePrecookedBundles} (the workspace-level handle factory).
 * - Type exports come from `./define-bundles-types.ts` and
 *   `./precooked-plugin-types.ts`. Internal files import types
 *   from those files directly so they don't pull in this barrel.
 */

export { definePrecookedBundles } from "./define-bundles.ts";
export type {
  BuiltBundle,
  DefinePrecookedBundlesOptions,
  ExtraFingerprint,
  InvalidateByFile,
  PrecookedBuildContext,
  PrecookedBundleConfig,
  PrecookedBundleListener,
  PrecookedBundlesHandle,
  PrecookedErrorContext,
  PrecookedLogger,
  RolldownConfigure,
  SourceMapsOption,
  SubpathsOption,
  TransitivePackagesDecision,
  TransitivePackagesOption,
  TransitivePackagesResolver,
} from "./define-bundles-types.ts";
export { PrecookedDefaultLogger } from "./logger.ts";
export type { SubpathExport, SubpathInfo } from "./merge-plugin.ts";
export { precooked } from "./precooked-plugin.ts";
export type {
  PrecookedOptions,
  VitePluginPrecooked,
} from "./precooked-plugin-types.ts";
