import { add, greeting } from "@precooked-fixtures/hello-pkg";
import { expect, test } from "vite-plus/test";

declare const __PROJECT_NAME__: string;

test("beta resolves the same specifier from the same shared handle", () => {
  expect(__PROJECT_NAME__).toBe("beta");
  expect(greeting).toBe("hello from precooked");
  expect(add(20, 22)).toBe(42);
});
