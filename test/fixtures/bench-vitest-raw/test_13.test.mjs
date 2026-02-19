import { expect, test } from "vitest";
import { compute_13, DATA_13 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 13", () => {
  expect(compute_13(13)).toBeDefined();
  expect(DATA_13).toBeDefined();
});
