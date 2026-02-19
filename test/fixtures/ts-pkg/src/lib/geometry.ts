import type { DistanceResult, Point } from "../types";

/** Options for computing distance with an optional label. */
export interface DistanceOptions {
  readonly label?: string;
  readonly squared?: boolean;
}

/** Creates a Point. */
export function createPoint(x: number, y: number): Point {
  return { x, y };
}

/** Computes the Euclidean distance between two points. */
export function distance(a: Point, b: Point, options?: DistanceOptions): DistanceResult {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = options?.squared ? dx * dx + dy * dy : Math.sqrt(dx * dx + dy * dy);
  return { from: a, to: b, distance: d };
}

/** Throws an error from the subfolder for stack-trace verification. */
export function throwSubGeometryError(msg?: string): never {
  throw new Error(msg || "geometry error");
}
