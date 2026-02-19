import { expect, test } from "vitest";
import { compute_14, DATA_14 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 14", () => {
  expect(compute_14(14)).toBeDefined();
  expect(DATA_14).toBeDefined();
});
