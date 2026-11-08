// biome-ignore-all assist/source/organizeImports: the path must be evaluated before the helper names the package.
import { state as viaOwnerPath } from "./node_modules/deep-lib/src/state.mjs";
import { viaHelperBarrel } from "./helper.mjs";
import { expect, test } from "vitest";

/**
 * The path is evaluated before anything in the run has named `deep-lib`: whether it is served from the
 * chunk cannot depend on which module happened to resolve the package first.
 */
test("a path into the package imported before anything names it reaches the same instance", () => {
  expect(viaOwnerPath.marker).toBe("deep-lib-inlined-source");
  expect(viaOwnerPath).toBe(viaHelperBarrel);
});
