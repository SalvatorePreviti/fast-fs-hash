import { expect, test } from "vitest";
import { compute_1, DATA_1 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 1", () => {
  expect(compute_1(1)).toBeDefined();
  expect(DATA_1).toBeDefined();
});
