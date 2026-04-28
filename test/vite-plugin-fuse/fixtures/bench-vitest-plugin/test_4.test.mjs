import { compute_4, DATA_4 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 4", () => {
  expect(compute_4(4)).toBeDefined();
  expect(DATA_4).toBeDefined();
});
