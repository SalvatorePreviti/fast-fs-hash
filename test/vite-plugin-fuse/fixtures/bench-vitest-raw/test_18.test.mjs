import { expect, test } from "vitest";
import { compute_18, DATA_18 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 18", () => {
  expect(compute_18(18)).toBeDefined();
  expect(DATA_18).toBeDefined();
});
