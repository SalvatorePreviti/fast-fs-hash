export type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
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
  FusedBundleData,
  FuseExternalOption,
  FusePackageConfig,
  FusePackageInfo,
  FusePackageMode,
  LoadBundleResult,
  ProcessChunksResult,
  SubpathExportInfo,
  ViteFuseOptions,
} from "./types";
export { runWithLock } from "./utils/async-lock";
export { formatBytes, removeOrphanedTempFiles } from "./utils/fs-utils";
export type { InvalidationGlobEntry } from "./utils/glob-hash";
