import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const entry = path.resolve(dir, "fixtures/lib-string-names/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/string-names-consumer.mjs");

interface ResultModule {
  result: {
    keys: string[];
    greeting: string;
    kebab: string;
    spaced: string;
  };
}

describe("vite-plugin-precooked: non-identifier export names", () => {
  test("string-name exports (`export { foo as 'kebab-case' }`) round-trip through merged + proxy", async () => {
    const { module } = await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "string-names",
              entries: { "@precooked-fixtures/lib-string-names": entry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.keys).toEqual(["greeting", "kebab-case", "name with space"]);
    expect(module.result.greeting).toBe("hi");
    expect(module.result.kebab).toBe("kebab-value");
    expect(module.result.spaced).toBe("spaced-value");

    // Defensive: no synthetic slot names leaked into the consumer's namespace.
    for (const key of module.result.keys) {
      expect(key).not.toMatch(/^__precooked/);
    }
  });
});
