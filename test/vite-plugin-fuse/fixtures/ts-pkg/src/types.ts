/** A simple point interface to verify TS compilation through the bundle. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Result of a distance calculation, proving interface + generics survive bundling. */
export interface DistanceResult<T extends Point = Point> {
  readonly from: T;
  readonly to: T;
  readonly distance: number;
}
