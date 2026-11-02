import { state as viaOwnerBarrel } from "deep-lib";
import { state as viaOwnerSubpath } from "deep-lib/state";
import { midState as viaMidBarrel } from "mid-lib";
import { MID_MARKER, midState as viaMidSubpath } from "mid-lib/consumer";
import { expect, test } from "vitest";
import { state as viaOwnerPath } from "./node_modules/deep-lib/src/state.mjs";

/**
 * Two bundles, two hops: `mid-lib` never names `deep-lib`, only a module INSIDE it, and this file
 * reaches `mid-lib` the same way. Every route below has to land on one object — the deep module holds
 * module-level state, so a second copy is equal-but-distinct and reports itself nowhere else.
 */
test("every route into a package a sibling owns reaches one instance", () => {
  expect(viaOwnerSubpath.marker).toBe("deep-lib-inlined-source");
  expect(MID_MARKER).toBe("mid-lib-inlined-source");

  // A Set rather than a chain of `===`: it counts instances, which is the thing that has to be 1, and
  // it cannot pass by comparing something to itself.
  const instances = new Set([viaOwnerPath, viaOwnerBarrel, viaOwnerSubpath, viaMidBarrel, viaMidSubpath]);
  expect(instances.size).toBe(1);
});
