import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const namedEntry = path.resolve(dir, "fixtures/cjs-named-pkg/index.cjs");
const namedConsumer = path.resolve(dir, "fixtures/cjs-named-consumer.mjs");
const objEntry = path.resolve(dir, "fixtures/cjs-objexports-pkg/index.cjs");
const objConsumer = path.resolve(dir, "fixtures/cjs-objexports-consumer.mjs");

describe("vite-plugin-precooked: CJS export forms through the proxy", () => {
  test("transpiled-ESM form (__esModule + exports.x) surfaces named exports as named imports", async () => {
    const { module } = await runnerImport<{ result: { VERSION: string; greeted: string; EXTRA: string } }>(
      namedConsumer,
      {
        configFile: false,
        plugins: [
          precooked({
            bundles: [{ name: "cjsnamed", entries: { "@precooked-fixtures/cjs-named-pkg": namedEntry }, cache: false }],
          }),
        ],
      },
    );
    expect(module.result.VERSION).toBe("1.2.3");
    expect(module.result.greeted).toBe("hi x");
    expect(module.result.EXTRA).toBe("extra-named");
  });

  test("whole-object `module.exports = {}` form is default-only (members via the default object)", async () => {
    const { module } = await runnerImport<{
      result: { defaultA: string; defaultB: string; namedA: string | undefined };
    }>(objConsumer, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [{ name: "cjsobj", entries: { "@precooked-fixtures/cjs-objexports-pkg": objEntry }, cache: false }],
        }),
      ],
    });
    // `default` is the whole module.exports object — members reachable off it.
    expect(module.result.defaultA).toBe("a-val");
    expect(module.result.defaultB).toBe("b-val");
    // No named export is synthesized for the whole-object form (documented).
    expect(module.result.namedA).toBeUndefined();
  });
});
