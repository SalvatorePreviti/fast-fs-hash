import { compute_9, DATA_9 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 9", () => {
  expect(compute_9(9)).toBeDefined();
  expect(DATA_9).toBeDefined();
});
