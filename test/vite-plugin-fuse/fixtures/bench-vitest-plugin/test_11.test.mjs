import { compute_11, DATA_11 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 11", () => {
  expect(compute_11(11)).toBeDefined();
  expect(DATA_11).toBeDefined();
});
