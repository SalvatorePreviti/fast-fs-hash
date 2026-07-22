import path from "node:path";
import { runnerImport } from "vite";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const dir = import.meta.dirname;
const indexEntry = path.resolve(dir, "fixtures/lib-internal/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/lib-internal-consumer.mjs");

describe("vite-plugin-precooked: cherry-pick (Reading B)", () => {
  test("subpaths: true exposes reachable internal modules (not just declared exports)", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "libint",
        entries: { "@precooked-fixtures/lib-internal": indexEntry },
        subpaths: true,
        cache: false,
      },
    ]);

    const built = await handle.resolve("libint");
    // `./internal/deep.mjs` is NOT a declared `exports` subpath — it's only
    // reachable because index.mjs re-exports it. The two-pass build must still
    // expose it as addressable from the shared chunk.
    const keys = [...built.moduleSubpaths.keys()];
    expect(keys.some((k) => k.endsWith(`${path.sep}internal${path.sep}deep.mjs`))).toBe(true);
  });

  test("a deep import of a reachable internal file resolves through the shared bundle", async () => {
    const { module } = await runnerImport<{ result: { MAIN: string; DEEP: string; stamped: string } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "libint",
              entries: { "@precooked-fixtures/lib-internal": indexEntry },
              subpaths: true,
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.MAIN).toBe("main-value");
    expect(module.result.DEEP).toBe("deep-value");
    expect(module.result.stamped).toBe("stamped");
  });
});
