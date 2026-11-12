import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const entry = path.resolve(dir, "fixtures/star-exports-pkg/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/star-exports-consumer.mjs");

describe("vite-plugin-precooked: `./*` pattern exports", () => {
  test("allow-list resolves a named `./*` subpath that is NOT statically reachable", async () => {
    const { module } = await runnerImport<{ result: { root: string; alpha: string } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "star",
              entries: { "@precooked-fixtures/star-exports-pkg": entry },
              // The `./*` file `features/alpha` isn't imported anywhere, so the
              // graph walk can't reach it; naming it in the allow-list resolves
              // it through the package's `./*` export pattern.
              subpaths: ["features/alpha"],
              cache: false,
            },
          ],
        }),
      ],
    });
    expect(module.result.root).toBe("star-root");
    expect(module.result.alpha).toBe("alpha-value");
  });
});
