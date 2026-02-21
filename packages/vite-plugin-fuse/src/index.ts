export type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
export { BaseBundler, EsbuildBundler, RolldownBundler, ViteBundler } from "./bundlers";
export type {
  CacheInputFile,
  CacheMainEntry,
  CacheSubpathEntry,
  CacheSubpathExportEntry,
  FuseCacheMetadata,
} from "./cache/cache-helpers";
export { FuseCache } from "./cache/FuseCache";
export {
  FUSE_FORMAT_VERSION,
  FUSE_HEADER_SIZE,
  FUSE_MAGIC,
  type FuseFileContents,
  type FuseMetadataResult,
  readFuseFile,
  writeFuseFile,
} from "./cache/fuse-format";
export { FusedPackage } from "./core/FusedPackage";
export { FusedPackageSubpaths } from "./core/FusedPackageSubpaths";
export { FuseLogHandler, type FuseLogLevel, LOG_PREFIX } from "./core/FuseLogHandler";
export { ViteFuse } from "./core/ViteFuse";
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
export { compileExternalRegexFromInternal, escapeRegex } from "./core/externals";
export { runWithLock } from "./utils/async-lock";
export { formatBytes } from "./utils/format";
export { removeOrphanedTempFiles } from "./utils/fs-utils";
export type { InvalidationGlobEntry } from "./utils/glob-hash";
