import type { DistanceOptions } from "./lib/geometry";
import { createPoint, distance, throwSubGeometryError } from "./lib/geometry";
import type { DistanceResult, Point } from "./types";

export type { DistanceOptions, DistanceResult, Point };

export { createPoint, distance, throwSubGeometryError };

/** Returns import.meta.dirname for this module (verifies TS + intrinsics). */
export function getTsDirname(): string {
  return import.meta.dirname;
}

/** Returns import.meta.filename for this module (verifies TS + intrinsics). */
export function getTsFilename(): string {
  return import.meta.filename;
}

/** Throws an error from the root TS module for stack-trace verification. */
export function throwTsError(msg?: string): never {
  throw new Error(msg || "ts-pkg error");
}
