import { compute_14, DATA_14 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 14", () => {
  expect(compute_14(14)).toBeDefined();
  expect(DATA_14).toBeDefined();
});
