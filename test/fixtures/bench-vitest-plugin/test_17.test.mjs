import { compute_17, DATA_17 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 17", () => {
  expect(compute_17(17)).toBeDefined();
  expect(DATA_17).toBeDefined();
});
