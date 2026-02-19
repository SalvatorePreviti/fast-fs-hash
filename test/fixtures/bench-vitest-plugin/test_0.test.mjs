import { compute_0, DATA_0 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 0", () => {
  expect(compute_0(0)).toBeDefined();
  expect(DATA_0).toBeDefined();
});
