export type { FuseFilterPattern } from "./fused-package/externals";
export { compileExternalRegexFromInternal, escapeRegex } from "./fused-package/externals";
export { FusedPackage } from "./fused-package/FusedPackage";
export type {
  FusedBundleData,
  FusedPackageOptions,
  LoadBundleResult,
  SubpathExportInfo,
} from "./fused-package/types";
export { formatBytes } from "./utils/format";
export type { FuseLoadOptions, FuseResolveOptions, ViteFuseOptions } from "./vite-fuse/types";
export { ViteFuse } from "./vite-fuse/ViteFuse";
