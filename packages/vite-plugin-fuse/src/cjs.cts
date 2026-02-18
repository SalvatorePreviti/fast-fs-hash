export type { ViteFuse } from "./core/ViteFuse";
export type {
  FusePackageConfig,
  FusePackageInfo,
  ViteFuseOptions,
} from "./types";

let lib: Promise<typeof import("./index")> | undefined;

/**
 * Dynamically loads the vite-plugin-fuse ESM module.
 * Use this in CommonJS environments where direct ESM import is not available.
 * The result is cached — subsequent calls return the same promise.
 */
export function getViteFuse(): Promise<typeof import("./index")> {
  lib ??= import("./index");
  return lib;
}
