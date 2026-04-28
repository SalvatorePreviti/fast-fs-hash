import { expect, test } from "vitest";
import { compute_11, DATA_11 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 11", () => {
  expect(compute_11(11)).toBeDefined();
  expect(DATA_11).toBeDefined();
});
