import { expect, test } from "vitest";
import { compute_3, DATA_3 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 3", () => {
  expect(compute_3(3)).toBeDefined();
  expect(DATA_3).toBeDefined();
});
