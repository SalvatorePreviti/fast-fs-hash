import { compute_15, DATA_15 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 15", () => {
  expect(compute_15(15)).toBeDefined();
  expect(DATA_15).toBeDefined();
});
