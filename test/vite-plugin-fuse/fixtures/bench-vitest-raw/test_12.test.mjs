import { expect, test } from "vitest";
import { compute_12, DATA_12 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 12", () => {
  expect(compute_12(12)).toBeDefined();
  expect(DATA_12).toBeDefined();
});
