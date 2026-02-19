import { expect, test } from "vitest";
import { compute_9, DATA_9 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 9", () => {
  expect(compute_9(9)).toBeDefined();
  expect(DATA_9).toBeDefined();
});
