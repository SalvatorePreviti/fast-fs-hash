import path from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

describe("vite-plugin-precooked: resolve concurrency", () => {
  test("two concurrent resolve() calls for the same name share one build", async () => {
    let buildCount = 0;
    await using handle = definePrecookedBundles([
      {
        name: "shared",
        entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        cache: false,
        rolldown: (defaults) => ({
          ...defaults,
          plugins: [
            ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
            {
              name: "counter",
              buildStart() {
                buildCount += 1;
              },
            },
          ],
        }),
      },
    ]);

    const [a, b] = await Promise.all([handle.resolve("shared"), handle.resolve("shared")]);

    expect(buildCount).toBe(1);
    expect(a).toBe(b); // same BuiltBundle instance — same underlying Promise
  });
});
