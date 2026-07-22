// Intentionally UNCAUGHT: vitest reports the failure and prints a code frame.
// The parent (`source-frame-integration.test.ts`) captures the output and
// asserts it shows the ORIGINAL source, not the minified `.precook.mjs`.
import { explode } from "@precooked-fixtures/throwing-pkg";
import { test } from "vitest";

test("uncaught throw inside a precooked package", () => {
  explode();
});
