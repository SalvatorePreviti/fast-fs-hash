import { expect, test } from "vitest";
import { compute_8, DATA_8 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 8", () => {
  expect(compute_8(8)).toBeDefined();
  expect(DATA_8).toBeDefined();
});
