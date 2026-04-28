import { compute_10, DATA_10 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 10", () => {
  expect(compute_10(10)).toBeDefined();
  expect(DATA_10).toBeDefined();
});
