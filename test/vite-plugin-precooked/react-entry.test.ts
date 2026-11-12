import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const reactEntry = path.resolve(import.meta.dirname, "../../node_modules/react/index.js");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/react-consumer.mjs");

interface Result {
  hasCreateElement: boolean;
  hasUseState: boolean;
  hasUseEffect: boolean;
  hasFragment: boolean;
  elementType: string;
  versionShape: boolean;
}

describe("vite-plugin-precooked: react as a precooked bundle", () => {
  test("react bundles cleanly; namespace import exposes hooks, createElement, Fragment, version", async () => {
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "react",
              entries: { react: reactEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.hasCreateElement).toBe(true);
    expect(module.result.hasUseState).toBe(true);
    expect(module.result.hasUseEffect).toBe(true);
    expect(module.result.hasFragment).toBe(true);
    expect(module.result.elementType).toBe("h1");
    expect(module.result.versionShape).toBe(true);
  });
});
