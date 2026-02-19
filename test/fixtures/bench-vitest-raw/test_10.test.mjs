import { expect, test } from "vitest";
import { compute_10, DATA_10 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 10", () => {
  expect(compute_10(10)).toBeDefined();
  expect(DATA_10).toBeDefined();
});
