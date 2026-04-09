export type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
export type { CacheMainEntry, CacheSubpathEntry, CacheSubpathExportEntry } from "./cache/cache-helpers";
export { FuseCache, type FuseFileContents } from "./cache/FuseCache";
export { compileExternalRegexFromInternal, escapeRegex } from "./core/externals";
export { FusedPackage } from "./core/FusedPackage";
export { FusedPackageSubpaths } from "./core/FusedPackageSubpaths";
export { FuseLogHandler, type FuseLogLevel, LOG_PREFIX } from "./core/FuseLogHandler";
export { ViteFuse } from "./core/ViteFuse";
export * from "./events";
export type {
  FuseBundleFormat,
  FusedBundleData,
  FusedPackageOptions,
  FuseFilterPattern,
  FuseFilterPatternItem,
  FuseLoadOptions,
  FusePackageInfo,
  FusePackageMode,
  FuseResolveOptions,
  LoadBundleResult,
  ProcessChunksResult,
  SubpathExportInfo,
  ViteFuseOptions,
} from "./types";
export { formatBytes } from "./utils/format";
export type { InvalidationGlobEntry } from "./utils/glob-hash";
