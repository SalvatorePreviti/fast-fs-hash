import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/deep-pkg/index.mjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/deep-consumer.mjs");

describe("vite-plugin-precooked: deep imports into a precooked package's source", () => {
  // A path INTO the package (rather than through its name) cannot be recognised in `resolveId`:
  // the specifier alone says nothing about which package it lands in. Loading it as a second copy
  // silently breaks anything that patches or compares module state — the failure has no error.
  test("a path into the package resolves to the chunk's module, not a second copy", async () => {
    const { module } = await runnerImport<{ result: { sameInstance: boolean; id: string } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "deep",
              entries: { "@precooked-fixtures/deep-pkg": fixtureEntry },
              subpaths: true,
              cache: false,
              watch: false,
            },
          ],
        }),
      ],
    });

    expect(module.result).toEqual({ sameInstance: true, id: "deep" });
  });
});
