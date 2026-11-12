import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const jsdomEntry = path.resolve(import.meta.dirname, "../../node_modules/jsdom/lib/api.js");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/jsdom-consumer.mjs");

interface Result {
  paragraphText: string;
  spanText: string;
  isJSDOM: boolean;
  hasDocument: boolean;
}

describe("vite-plugin-precooked: jsdom as a precooked bundle", () => {
  test("jsdom bundles cleanly: `new JSDOM(...)` constructs a working DOM with circular CJS internals intact", async () => {
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "jsdom",
              entries: { jsdom: jsdomEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.paragraphText).toBe("hello from jsdom");
    expect(module.result.spanText).toBe("world");
    expect(module.result.isJSDOM).toBe(true);
    expect(module.result.hasDocument).toBe(true);
  }, 30_000);
});
