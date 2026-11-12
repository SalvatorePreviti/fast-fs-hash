import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/barrel-pkg/index.js");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/barrel-consumer.mjs");

interface Result {
  alphaOne: string;
  alphaTwo: number;
  alphaCalled: string;
  betaConst: string;
  betaGreeting: string;
  gammaSum: number;
  gammaPi: number;
}

describe("vite-plugin-precooked: entries with `export *` re-exports (date-fns shape)", () => {
  test("named imports through a barrel resolve into the precooked bundle", async () => {
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "barrel",
              entries: {
                "@precooked-fixtures/barrel-pkg": fixtureEntry,
              },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result).toEqual({
      alphaOne: "alpha-one",
      alphaTwo: 42,
      alphaCalled: "alpha:x",
      betaConst: "beta",
      betaGreeting: "hello-from-beta",
      gammaSum: 5,
      gammaPi: 3.14,
    });
  });
});
