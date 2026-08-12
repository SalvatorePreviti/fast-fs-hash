import path from "node:path";
import type { Plugin as RolldownPlugin } from "rolldown";
import { runnerImport } from "vite";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const dir = import.meta.dirname;
const fixtureEntry = path.resolve(dir, "fixtures/hello-pkg/index.mjs");

describe("vite-plugin-precooked: rolldown configurer", () => {
  test("per-bundle rolldown configurer can inject a custom plugin", async () => {
    const seen: string[] = [];
    const observerPlugin: RolldownPlugin = {
      name: "observer",
      transform(_code, id) {
        seen.push(path.basename(id));
        return null;
      },
    };

    const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");
    const { module } = await runnerImport<{ result: { greeting: string; sum: number } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "hello",
              entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
              // This test asserts on configurer side effects observed during a
              // build; opt out of the cache so the build always runs.
              cache: false,
              rolldown: (defaults) => ({
                ...defaults,
                plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), observerPlugin],
              }),
            },
          ],
        }),
      ],
    });

    expect(module.result.greeting).toBe("hello from precooked");
    expect(seen).toContain("index.mjs");
  });

  test("handle-level rolldown configurer applies before per-bundle configurer", async () => {
    const order: string[] = [];

    const handle = definePrecookedBundles(
      [
        {
          name: "hello",
          entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
          cache: false,
          rolldown: (defaults) => {
            order.push("per-bundle");
            return defaults;
          },
        },
      ],
      {
        rolldown: (defaults) => {
          order.push("handle");
          return defaults;
        },
      }
    );

    const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: handle })],
    });

    expect(order).toEqual(["handle", "per-bundle"]);
  });
});
