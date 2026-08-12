import path from "node:path";
import { runnerImport } from "vite";
import { precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/sideeffect-pkg/index.mjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/sideeffect-consumer.mjs");

describe("vite-plugin-precooked: side-effect-only entries", () => {
  test("an entry with no exports still runs its side effects via `import 'specifier'`", async () => {
    delete (globalThis as Record<string, unknown>).__precookedSideEffectFlag__;

    const { module } = await runnerImport<{ result: { flag: string | undefined } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "se",
              entries: { "@precooked-fixtures/sideeffect-pkg": fixtureEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.flag).toBe("fired");
  });
});
