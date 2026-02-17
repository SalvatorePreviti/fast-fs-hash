export type {
  PreBundlePackageConfig,
  PreBundlePackageInfo,
  VitePreBundleOptions,
} from "./types";
export type { VitePreBundle } from "./vite-pre-bundle";

let lib: Promise<typeof import("./index")> | undefined;

/**
 * Dynamically loads the vite-plugin-pre-bundle ESM module.
 * Use this in CommonJS environments where direct ESM import is not available.
 * The result is cached — subsequent calls return the same promise.
 */
export function getPreBundler(): Promise<typeof import("./index")> {
  lib ??= import("./index");
  return lib;
}
