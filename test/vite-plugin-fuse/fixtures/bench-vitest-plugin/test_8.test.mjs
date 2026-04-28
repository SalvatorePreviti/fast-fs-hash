import { compute_8, DATA_8 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 8", () => {
  expect(compute_8(8)).toBeDefined();
  expect(DATA_8).toBeDefined();
});
