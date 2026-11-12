/**
 * Stack-trace correctness against the real precooked vitest pipeline.
 *
 * This file is run by a CHILD vitest spawned from
 * `../integration.test.ts` — NOT by the root suite.
 *
 * The plugin emits each merged bundle as a real `.mjs` file in the
 * cache dir under `node_modules/.vite/precooked/` with a sibling
 * `<bundle>.<fp>/bundle.precook.mjs.map`. Vitest externalizes those paths
 * (workers `import()` them natively, skipping vite's SSR transform
 * pipeline).
 *
 * Externalized files aren't in vite's module graph, so vite's
 * `Error.prepareStackTrace` interceptor would normally leave their
 * frames un-remapped. The plugin ships a vitest setup file
 * (`setup-source-maps.mjs`) that wraps `Error.prepareStackTrace`:
 * for frames inside `.precook.mjs` artifacts it consults Node's
 * native source-map cache via `module.findSourceMap` and remaps to
 * original source coords; other frames pass through unchanged. The
 * plugin's `config` hook adds the setup file to `test.setupFiles`,
 * so this all happens automatically.
 *
 * This test verifies the raw `error.stack` string — the simplest
 * possible check that source maps work end-to-end through real
 * vitest workers.
 */

import { explode } from "@precooked-fixtures/throwing-pkg";
import type { ExplodeOptions } from "@precooked-fixtures/ts-throwing-pkg";
import { tsExplode } from "@precooked-fixtures/ts-throwing-pkg";
import { describe, expect, test } from "vite-plus/test";

describe("vite-plugin-precooked: stack traces map back to original source", () => {
  test("a throw inside a precooked package shows the original on-disk file in error.stack", () => {
    let caught: Error | undefined;
    try {
      explode();
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("boom from throwing-pkg");

    const stack = caught?.stack as string;
    // The `explode` frame must point at the ORIGINAL on-disk file
    // (not the bundled .precook.mjs) — the throw lives on line 6 of
    // index.mjs.
    expect(stack).toMatch(/throwing-pkg[\\/]index\.mjs:6/);
    // It must NOT show the bundled-output coordinates.
    expect(stack).not.toMatch(/\.precook\.mjs:/);
  });

  test("a TypeScript source file with type-only declarations still maps the throw to the correct line", () => {
    // The TS fixture exports `interface ExplodeOptions` + `type
    // ExplodeResult` BEFORE the throwing function. Type-only
    // declarations are stripped at build time; the source map must
    // compensate so the post-build line numbers don't drift away from
    // the original `index.ts:15` (where `throw new Error(...)` lives).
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
    expect(stack).not.toMatch(/\.precook\.mjs:/);
  });
});
