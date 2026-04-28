import { expect, test } from "vitest";
import { compute_7, DATA_7 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 7", () => {
  expect(compute_7(7)).toBeDefined();
  expect(DATA_7).toBeDefined();
});
