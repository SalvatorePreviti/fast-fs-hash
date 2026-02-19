import { compute_16, DATA_16 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 16", () => {
  expect(compute_16(16)).toBeDefined();
  expect(DATA_16).toBeDefined();
});
