import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const cjsEntry = path.resolve(dir, "fixtures/cjs-pkg/index.cjs");
const consumerEntry = path.resolve(dir, "fixtures/cjs-consumer.mjs");
const defaultConsumerEntry = path.resolve(dir, "fixtures/cjs-default-consumer.mjs");

interface ResultModule {
  result: { joined: string; helper: string };
}

describe("vite-plugin-precooked: CJS source interop", () => {
  test("CJS source calling require() against external (node:) deps works in ESM output", async () => {
    const { module } = await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "cjs-test",
              entries: { "@precooked-fixtures/cjs-pkg": cjsEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    // `require("./helper.cjs")` is internal — rolldown inlines it.
    expect(module.result.helper).toBe("c");
    // `require("node:path")` is external — must be available at runtime.
    expect(module.result.joined).toBe(path.join("a", "b", "c"));
  });

  test("default import of a CJS package with named `exports.x =` keys is module.exports, not undefined", async () => {
    const { module } = await runnerImport<{ result: { isObject: boolean; joined: string; helper: string } }>(
      defaultConsumerEntry,
      {
        configFile: false,
        plugins: [
          precooked({
            bundles: [{ name: "cjs-default", entries: { "@precooked-fixtures/cjs-pkg": cjsEntry }, cache: false }],
          }),
        ],
      },
    );

    // Regression: previously `default` was dropped because rolldown surfaced
    // named exports, so `import def from` yielded undefined.
    expect(module.result.isObject).toBe(true);
    expect(module.result.joined).toBe(path.join("a", "b", "c"));
    expect(module.result.helper).toBe("c");
  });
});
