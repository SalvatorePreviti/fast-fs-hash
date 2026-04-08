export type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
export { BaseBundler, EsbuildBundler, RolldownBundler, ViteBundler } from "./bundlers";
export type { CacheMainEntry, CacheSubpathEntry, CacheSubpathExportEntry } from "./cache/cache-helpers";
export { FuseCache, type FuseFileContents } from "./cache/FuseCache";
export { FusedPackage } from "./core/FusedPackage";
export { FusedPackageSubpaths } from "./core/FusedPackageSubpaths";
export { FuseLogHandler, type FuseLogLevel, LOG_PREFIX } from "./core/FuseLogHandler";
export { ViteFuse } from "./core/ViteFuse";
export { compileExternalRegexFromInternal, escapeRegex } from "./core/externals";
export * from "./events";
export type {
  BuildPackageOptions,
  FuseBundleFormat,
  FuseBundler,
  FusedBundleData,
  FuseFilterPattern,
  FuseFilterPatternItem,
  FuseLoadOptions,
  FusePackageConfig,
  FusePackageInfo,
  FusePackageMode,
  FuseResolveOptions,
  FuseSharedOptions,
  FuseViteConfig,
  LoadBundleResult,
  ProcessChunksResult,
  SubpathExportInfo,
  ViteFuseOptions,
} from "./types";
export { formatBytes } from "./utils/format";
export type { InvalidationGlobEntry } from "./utils/glob-hash";
