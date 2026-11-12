/**
 * The CJS banner deliberately leaves `require` alone so rolldown can inline `require("./literal")`.
 * A COMPUTED require has nothing to inline, so it fell through to rolldown's chunk-level polyfill —
 * anchored at the artifact in the cache dir, which resolves a relative specifier nowhere and a bare
 * one to a second copy of the package.
 */
import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const entry = path.resolve(import.meta.dirname, "fixtures/cjs-computed-require/index.cjs");
const consumer = path.resolve(import.meta.dirname, "fixtures/cjs-computed-require-consumer.mjs");

describe("vite-plugin-precooked: computed `require` inside a CJS source", () => {
  test("resolves against the original file, not the artifact", async () => {
    const { module } = await runnerImport<{ result: { value: string } }>(consumer, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [{ name: "cjscomp", entries: { "@precooked-fixtures/cjs-computed-require": entry }, cache: false }],
        }),
      ],
    });
    expect(module.result.value).toBe("from-cjs-dep");
  });
});
