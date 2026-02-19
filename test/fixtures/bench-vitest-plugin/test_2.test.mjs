import { compute_2, DATA_2 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 2", () => {
  expect(compute_2(2)).toBeDefined();
  expect(DATA_2).toBeDefined();
});
