/**
 * Stack-trace correctness against the real precooked vitest pipeline.
 *
 * This file is run by a CHILD vitest spawned from
 * `../integration.test.ts` — NOT by the root suite. The child's config
 * (`./vitest.config.ts`) registers the precooked plugin so that the
 * static `import` below flows through resolveId/load and V8 picks up
 * the load-hook source map.
 */

import { explode } from "@precooked-fixtures/throwing-pkg";
import { describe, expect, test } from "vitest";

describe("vite-plugin-precooked: stack traces map back to original source", () => {
  test("a throw inside a precooked package shows the original on-disk file in the stack", () => {
    let caught: Error | undefined;
    try {
      explode();
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("boom from throwing-pkg");
    expect(caught?.stack).toBeDefined();

    const stack = caught?.stack as string;
    // V8 source-map support should rewrite the `explode` frame to the
    // ORIGINAL on-disk file. The throw lives on line 6 of index.mjs.
    expect(stack).toMatch(/throwing-pkg[\\/]index\.mjs:6/);
    // It must NOT show the bundled-output coordinates.
    expect(stack).not.toMatch(/virtual:precook:.*:__merged__/);
    expect(stack).not.toContain("\0precooked-merged:");
  });
});
