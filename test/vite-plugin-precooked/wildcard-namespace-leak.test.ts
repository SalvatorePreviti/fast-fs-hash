import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/wild-reexport-pkg/index.js");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/wild-reexport-consumer.mjs");

interface Result {
  namespaceKeys: string[];
  leakedSlots: string[];
  forwardedExternal: boolean;
  localExport: string;
}

describe("vite-plugin-precooked: wildcard entry (`export *` from an external)", () => {
  test("a namespace import exposes real exports but not internal `__precooked_*` slots", async () => {
    const { module } = await runnerImport<Result>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "wild",
              entries: { "@precooked-fixtures/wild-reexport-pkg": fixtureEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    // Real exports still resolve: the external `export *` is forwarded, and the
    // entry's own named export survives.
    expect(module.forwardedExternal).toBe(true);
    expect(module.localExport).toBe("local-value");
    // But the internal slot names must NOT bleed into the consumer namespace.
    expect(module.leakedSlots).toEqual([]);
  });
});
