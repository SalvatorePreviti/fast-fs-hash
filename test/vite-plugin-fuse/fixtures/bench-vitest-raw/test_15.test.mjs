import { expect, test } from "vitest";
import { compute_15, DATA_15 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 15", () => {
  expect(compute_15(15)).toBeDefined();
  expect(DATA_15).toBeDefined();
});
