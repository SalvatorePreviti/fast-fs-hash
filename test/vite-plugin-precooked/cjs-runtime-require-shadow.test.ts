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

describe("vite-plugin-precooked: surgical require shadow for CJS source", () => {
  test("a CJS file using `require.resolve` still has its plain `require('./literal')` calls statically inlined", async () => {
    // Regression for the over-shadowing bug. An earlier intrinsics fix
    // shadowed `require` (via `var require = ...`) for any CJS file that
    // used `require.resolve` or `require.cache`. The shadow swallowed
    // plain `require("./sibling.cjs")` calls too, routing them through
    // Node's runtime CJS loader instead of letting rolldown inline them
    // as `require_X()` thunks. The fix: rewrite ONLY the runtime forms
    // via a distinct `__precook_require` local; bare `require(...)` is
    // left untouched.
    //
    // We assert end-to-end behavior rather than the bundle text shape
    // (which gets remapped by minify): the consumer should see the
    // sibling's value, with `require.resolve` returning a path anchored
    // at the original source file's directory.
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "shadow",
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
