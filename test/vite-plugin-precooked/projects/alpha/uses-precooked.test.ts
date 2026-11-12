import { add, greeting } from "@precooked-fixtures/hello-pkg";
import { expect, test } from "vite-plus/test";

declare const __PROJECT_NAME__: string;

test("alpha resolves the bare specifier through the precooked bundle", () => {
  // Proves this ran as the `alpha` PROJECT, not merely as a file the root
  // config happened to collect.
  expect(__PROJECT_NAME__).toBe("alpha");
  expect(greeting).toBe("hello from precooked");
  expect(add(2, 5)).toBe(7);
});
