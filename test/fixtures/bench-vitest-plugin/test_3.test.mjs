import { compute_3, DATA_3 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 3", () => {
  expect(compute_3(3)).toBeDefined();
  expect(DATA_3).toBeDefined();
});
