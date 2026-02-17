export type { VitePreBundle } from "./plugin";
export type {
  PreBundleBuildResult,
  PreBundleLogger,
  PreBundlePackageConfig,
  PreBundlePackageInfo,
  VitePreBundleOptions,
} from "./types";

let _cached: Promise<typeof import("./index")> | undefined;

/**
 * Dynamically loads the vite-plugin-pre-bundle ESM module.
 * Use this in CommonJS environments where direct ESM import is not available.
 * The result is cached — subsequent calls return the same promise.
 */
export function getPreBundler(): Promise<typeof import("./index")> {
  _cached ??= import("./index");
  return _cached;
}
