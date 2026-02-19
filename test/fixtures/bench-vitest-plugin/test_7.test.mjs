import { compute_7, DATA_7 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 7", () => {
  expect(compute_7(7)).toBeDefined();
  expect(DATA_7).toBeDefined();
});
