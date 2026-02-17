import { add, greet, multiply, VERSION } from "smoke-test-lib";
import { describe, expect, it } from "vitest";

describe("smoke-test-lib via CJS config (vite-plugin-pre-bundle/cjs)", () => {
  it("exports add()", () => {
    expect(add(2, 3)).toBe(5);
  });

  it("exports multiply()", () => {
    expect(multiply(4, 5)).toBe(20);
  });

  it("exports greet()", () => {
    expect(greet("World")).toBe("Hello, World!");
  });

  it("exports VERSION", () => {
    expect(VERSION).toBe("1.0.0");
  });
});
