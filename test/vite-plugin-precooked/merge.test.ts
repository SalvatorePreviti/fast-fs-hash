import path from "node:path";
import { runnerImport } from "vite";
import { precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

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
});
