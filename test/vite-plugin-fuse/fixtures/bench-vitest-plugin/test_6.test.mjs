import { compute_6, DATA_6 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 6", () => {
  expect(compute_6(6)).toBeDefined();
  expect(DATA_6).toBeDefined();
});
