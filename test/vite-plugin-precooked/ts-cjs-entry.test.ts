import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/ts-cjs-pkg/main.ts");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/ts-cjs-consumer.mjs");

describe("vite-plugin-precooked: TypeScript entries in a CommonJS-typed package", () => {
  // Regression: a `.ts` entry was classified CJS from the package `type` alone, so the merged
  // module re-exported a `default` the ESM source never had and the build died on MISSING_EXPORT.
  test("a `.ts` entry with no default export builds and serves its named exports", async () => {
    const { module } = await runnerImport<{ result: { tag: string; greeting: string; sum: number } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [{ name: "tscjs", entries: { "@precooked-fixtures/ts-cjs-pkg": fixtureEntry }, cache: false }],
        }),
      ],
    });

    expect(module.result).toEqual({ tag: "ts-cjs-pkg", greeting: "hello from ts-cjs-pkg", sum: 7 });
  });
});
