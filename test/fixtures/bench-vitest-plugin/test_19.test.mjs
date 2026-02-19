import { compute_19, DATA_19 } from "chunky-pkg";
import { expect, test } from "vitest";

test("chunky-pkg fused 19", () => {
  expect(compute_19(19)).toBeDefined();
  expect(DATA_19).toBeDefined();
});
