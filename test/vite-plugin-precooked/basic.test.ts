import path from "node:path";
import { runnerImport } from "vite";
import { precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

describe("vite-plugin-precooked: basic slice", () => {
  test("a bare specifier resolves into the precooked bundle", async () => {
    const consumerEntry = path.resolve(import.meta.dirname, "fixtures/consumer.mjs");

    const { module } = await runnerImport<{ result: { greeting: string; sum: number } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "hello",
              entries: {
                "@precooked-fixtures/hello-pkg": fixtureEntry,
              },
            },
          ],
        }),
      ],
    });

    expect(module.result.greeting).toBe("hello from precooked");
    expect(module.result.sum).toBe(7);
  });
});
