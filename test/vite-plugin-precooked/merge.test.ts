import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const baseEntry = path.resolve(dir, "fixtures/lib-base/index.mjs");
const extendedEntry = path.resolve(dir, "fixtures/lib-extended/index.mjs");

describe("vite-plugin-precooked: multi-entry merge", () => {
  test("two specifiers bundle together; both consumers see consistent state", async () => {
    const consumerEntry = path.resolve(dir, "fixtures/merge-consumer.mjs");

    type Tier = { tier: string; features: string[] };
    const { module } = await runnerImport<{
      result: {
        fromBase: Tier;
        baseViaExtended: Tier;
        extended: Tier;
        sharedTier: boolean;
        extendedTier: string;
      };
    }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "lib",
              entries: {
                "@precooked-fixtures/lib-base": baseEntry,
                "@precooked-fixtures/lib-extended": extendedEntry,
              },
            },
          ],
        }),
      ],
    });

    const r = module.result;
    expect(r.fromBase.tier).toBe("base");
    expect(r.baseViaExtended.tier).toBe("base");
    expect(r.extended.tier).toBe("extended");
    expect(r.extended.features).toContain("gamma");
    expect(r.sharedTier).toBe(true);
    expect(r.extendedTier).toBe("extended");
  });

  test("ESM live bindings survive cross-chunk re-exports", async () => {
    // lib-extended re-exports `counter` from lib-base/mutable; the consumer
    // mutates via lib-base/mutable's `bump` and reads back via lib-extended.
    // If rolldown's cross-chunk references aren't real live bindings, the
    // observed value would stay stuck at the initial 0.
    const consumerEntry = path.resolve(dir, "fixtures/live-bindings-consumer.mjs");
    const { module } = await runnerImport<{ result: { before: number; after: number } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "lib",
              entries: {
                "@precooked-fixtures/lib-base": baseEntry,
                "@precooked-fixtures/lib-extended": extendedEntry,
              },
              // The consumer imports `@precooked-fixtures/lib-base/mutable`
              // (a subpath); opt in since the default is now off.
              subpaths: true,
            },
          ],
        }),
      ],
    });

    expect(module.result.before).toBe(0);
    expect(module.result.after).toBe(3);
  });
});
