import { expect, test } from "vitest";
import { compute_6, DATA_6 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 6", () => {
  expect(compute_6(6)).toBeDefined();
  expect(DATA_6).toBeDefined();
});
