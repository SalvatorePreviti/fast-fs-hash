import { compute_5, DATA_5 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 5", () => {
  expect(compute_5(5)).toBeDefined();
  expect(DATA_5).toBeDefined();
});
