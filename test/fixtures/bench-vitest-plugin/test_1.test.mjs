import { compute_1, DATA_1 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 1", () => {
  expect(compute_1(1)).toBeDefined();
  expect(DATA_1).toBeDefined();
});
