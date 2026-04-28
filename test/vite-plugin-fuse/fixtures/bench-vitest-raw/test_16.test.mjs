import { expect, test } from "vitest";
import { compute_16, DATA_16 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 16", () => {
  expect(compute_16(16)).toBeDefined();
  expect(DATA_16).toBeDefined();
});
