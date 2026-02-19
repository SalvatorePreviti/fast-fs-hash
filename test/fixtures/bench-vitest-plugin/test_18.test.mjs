import { compute_18, DATA_18 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 18", () => {
  expect(compute_18(18)).toBeDefined();
  expect(DATA_18).toBeDefined();
});
