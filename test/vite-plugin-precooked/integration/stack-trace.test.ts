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
import type { ExplodeOptions } from "@precooked-fixtures/ts-throwing-pkg";
import { tsExplode } from "@precooked-fixtures/ts-throwing-pkg";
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
    // The function name must survive minification — the rolldown
    // minify config sets `mangle.keepNames: { function: true,
    // class: true }` so `error.stack` shows the original name, not a
    // mangled single-letter identifier.
    expect(stack).toMatch(/at explode \(/);
    // It must NOT show the bundled-output coordinates.
    expect(stack).not.toMatch(/virtual:precook:.*:__merged__/);
    expect(stack).not.toContain("\0precooked-merged:");
  });

  test("a TypeScript source file with type-only declarations still maps the throw to the correct line", () => {
    // The TS fixture exports `interface ExplodeOptions` + `type
    // ExplodeResult` BEFORE the throwing function. Type-only
    // declarations are stripped at build time; the source map must
    // compensate so the post-build line numbers don't drift away from
    // the original `index.ts:15` (where `throw new Error(...)` lives).
    //
    // We also import the interface as a type so the resolver actually
    // pulls type information through the precooked virtual module.
    const opts: ExplodeOptions = { message: "boom from ts-throwing-pkg", code: 42 };
    let caught: Error | undefined;
    try {
      tsExplode(opts);
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("boom from ts-throwing-pkg");

    const stack = caught?.stack as string;
    expect(stack).toMatch(/ts-throwing-pkg[\\/]index\.ts:15/);
    expect(stack).toMatch(/at tsExplode \(/);
    expect(stack).not.toMatch(/virtual:precook:.*:__merged__/);
  });
});
