import { compute_13, DATA_13 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 13", () => {
  expect(compute_13(13)).toBeDefined();
  expect(DATA_13).toBeDefined();
});
