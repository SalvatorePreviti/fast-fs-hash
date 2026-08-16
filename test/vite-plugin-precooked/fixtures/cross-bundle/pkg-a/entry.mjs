// The "A": depends on B and, diamond-wise, on the same installed package B uses.
import { fromB } from "pkg-b";
import { shared } from "vendor-lib";

export const report = {
  // False unless both routes to `vendor-lib` land on one module instance.
  sameSharedObject: shared === fromB.shared,
  bMarker: fromB.marker,
  sharedMarker: shared.marker,
};
