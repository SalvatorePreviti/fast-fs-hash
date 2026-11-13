/**
 * Re-exported so a config that already imports this plugin needs nothing else: a precooked run is
 * exactly what fills node's compile cache — many short-lived workers over one `NODE_COMPILE_CACHE`
 * — and nothing in node ever reclaims a build directory an upgrade left behind.
 */
export type { PruneCompileCacheOptions } from "fast-fs-hash";
export { pruneNodeCompileCache, pruneNodeCompileCacheSync } from "fast-fs-hash";
export { definePrecookedBundles } from "./define-bundles.ts";
export type {
  BuiltBundle,
  CjsResolutionOption,
  CjsResolutionResolver,
  ConditionsObject,
  ConditionsOption,
  DefinePrecookedBundlesOptions,
  ExtraFingerprint,
  InvalidateByFile,
  PrecookedAlias,
  PrecookedBuildContext,
  PrecookedBundleConfig,
  PrecookedBundleListener,
  PrecookedBundlesHandle,
  PrecookedErrorContext,
  PrecookedImport,
  PrecookedImportHook,
  PrecookedImportOverride,
  PrecookedImportPlacement,
  PrecookedLogger,
  PrecookedRolldownOptions,
  PrecookedTarget,
  ResolvedConditions,
  RolldownConfigure,
  SourceMapsObject,
  SourceMapsOption,
  SubpathsOption,
  TransitivePackagesDecision,
  TransitivePackagesOption,
  TransitivePackagesResolver,
} from "./define-bundles-types.ts";
export { PrecookedDefaultLogger } from "./logger.ts";
export type { SubpathExport, SubpathInfo, SubpathMap } from "./merge-plugin.ts";
export { precookedNodeEntry } from "./node-entry.ts";
export { precooked } from "./precooked-plugin.ts";
export type {
  PrecookedOptions,
  VitePluginPrecooked,
  VitePluginPrecookedCacheKeyContext,
  VitePluginPrecookedCacheKeyGenerator,
  VitePluginPrecookedEnvironment,
  VitePluginPrecookedHook,
  VitePluginPrecookedIdFilter,
  VitePluginPrecookedLoadResult,
  VitePluginPrecookedModuleGraph,
  VitePluginPrecookedModuleNode,
  VitePluginPrecookedResolvedConfig,
  VitePluginPrecookedResolveResult,
  VitePluginPrecookedServer,
  VitePluginPrecookedVitestContext,
} from "./precooked-plugin-types.ts";
export type { StubHost } from "./precooked-setup.ts";
export { precookedSetup } from "./precooked-setup.ts";
