import { expect, test } from "vitest";
import { compute_19, DATA_19 } from "./../chunky-pkg/src/index.js";

test("chunky-pkg raw 19", () => {
  expect(compute_19(19)).toBeDefined();
  expect(DATA_19).toBeDefined();
});
