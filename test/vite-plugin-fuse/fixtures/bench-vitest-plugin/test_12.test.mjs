import { compute_12, DATA_12 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 12", () => {
  expect(compute_12(12)).toBeDefined();
  expect(DATA_12).toBeDefined();
});
