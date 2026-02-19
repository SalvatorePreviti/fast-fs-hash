import { expect, test } from "vitest";
import { compute_17, DATA_17 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 17", () => {
  expect(compute_17(17)).toBeDefined();
  expect(DATA_17).toBeDefined();
});
