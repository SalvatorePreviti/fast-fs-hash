import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/cjs-circular-extends-pkg/entry.cjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/cjs-circular-extends-consumer.mjs");

interface Result {
  attrTag: string;
  attrKind: string;
  attrIsAttr: boolean;
  attrIsNode: boolean;
  sameNodeImpl: boolean;
}

describe("vite-plugin-precooked: CJS circular `class extends` (jsdom Attr-impl ↔ Node-impl shape)", () => {
  test("a circular CJS pair where Attr-impl reads Node-impl.implementation at the top of its body bundles correctly", async () => {
    // jsdom does this in production: Attr-impl.js does
    //   const NodeImpl = require("./Node-impl").implementation;
    //   class AttrImpl extends NodeImpl { ... }
    // and Node-impl indirectly requires Attr-impl. Raw Node CJS handles
    // the cycle because module-body evaluation completes before the
    // top-level binding is read at instantiation time. Under rolldown's
    // CJS-to-ESM (__commonJSMin thunks), the evaluation order can read
    // NodeImpl while it's still undefined, producing
    //   "Class extends value undefined is not a constructor or null".
    //
    // This minimal fixture reproduces the same shape with no jsdom
    // dependency, so we can iterate on the fix.
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "circ",
              entries: { "@precooked-fixtures/cjs-circular-extends-pkg": fixtureEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.attrTag).toBe("attr");
    expect(module.result.attrKind).toBe("node");
    expect(module.result.attrIsAttr).toBe(true);
    expect(module.result.attrIsNode).toBe(true);
    expect(module.result.sameNodeImpl).toBe(true);
  });
});
