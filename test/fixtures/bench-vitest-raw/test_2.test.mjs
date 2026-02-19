import { expect, test } from "vitest";
import { compute_2, DATA_2 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 2", () => {
  expect(compute_2(2)).toBeDefined();
  expect(DATA_2).toBeDefined();
});
