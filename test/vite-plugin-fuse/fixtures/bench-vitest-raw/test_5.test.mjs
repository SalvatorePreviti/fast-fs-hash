import { expect, test } from "vitest";
import { compute_5, DATA_5 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 5", () => {
  expect(compute_5(5)).toBeDefined();
  expect(DATA_5).toBeDefined();
});
