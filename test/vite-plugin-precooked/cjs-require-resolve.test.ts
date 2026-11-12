import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/cjs-require-resolve-pkg/index.cjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/cjs-require-resolve-consumer.mjs");

interface Result {
  siblingPath: string;
  siblingBaseName: string;
  siblingValue: string;
}

describe("vite-plugin-precooked: CJS `require.resolve` survives bundling", () => {
  test("require.resolve('./sibling.cjs') resolves against the original source file's directory", async () => {
    // Reproduces the jsdom failure mode: a CJS source file does
    //   const sw = require.resolve("./xhr-sync-worker.js");
    // and expects the path to be resolved against its own on-disk
    // directory (`node_modules/jsdom/lib/jsdom/living/xhr/`), not against
    // the merged virtual module's synthetic id. The intrinsics rewriter
    // routes `require`/`require.resolve` through a per-file
    // `createRequire(<original-url>)`, which Node's CJS resolver then
    // anchors at the original directory.
    //
    // After rolldown's CJS-to-ESM conversion replaces the source's
    // `require` token with `__require` (rolldown's runtime shim), our
    // rewriter must still ensure the call lands at the right URL.
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "cjs-rr",
              entries: { "@precooked-fixtures/cjs-require-resolve-pkg": fixtureEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.siblingBaseName).toBe("sibling.cjs");
    expect(module.result.siblingPath.endsWith(path.join("cjs-require-resolve-pkg", "sibling.cjs"))).toBe(true);
    expect(module.result.siblingValue).toBe("from-sibling");
  });
});
