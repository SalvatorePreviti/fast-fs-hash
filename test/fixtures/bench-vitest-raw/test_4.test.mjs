import { expect, test } from "vitest";
import { compute_4, DATA_4 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 4", () => {
  expect(compute_4(4)).toBeDefined();
  expect(DATA_4).toBeDefined();
});
