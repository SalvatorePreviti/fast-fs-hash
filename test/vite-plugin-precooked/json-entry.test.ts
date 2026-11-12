import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/json-pkg/data.json");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/json-consumer.mjs");

interface Result {
  defaultTitle: string;
  defaultItemCount: number;
  namedTitle: string;
  itemSum: number;
}

describe("vite-plugin-precooked: JSON entries", () => {
  test("a `.json` file as a bundle entry exposes both default and named imports", async () => {
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "j",
              entries: { "@precooked-fixtures/json-pkg": fixtureEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.defaultTitle).toBe("json-pkg");
    expect(module.result.defaultItemCount).toBe(3);
    expect(module.result.namedTitle).toBe("json-pkg");
    expect(module.result.itemSum).toBe(6);
  });
});
