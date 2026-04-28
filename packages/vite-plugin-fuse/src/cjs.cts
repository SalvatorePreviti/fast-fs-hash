export type { FusedPackageOptions } from "./fused-package/types";
export type { ViteFuseOptions } from "./vite-fuse/types";
export type { ViteFuse } from "./vite-fuse/ViteFuse";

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
