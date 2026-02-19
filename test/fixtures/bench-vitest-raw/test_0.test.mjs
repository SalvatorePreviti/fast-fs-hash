import { expect, test } from "vitest";
import { compute_0, DATA_0 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 0", () => {
  expect(compute_0(0)).toBeDefined();
  expect(DATA_0).toBeDefined();
});
