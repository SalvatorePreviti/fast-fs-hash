/**
 * A package whose graph is CJS reaches its deps with `require`, so those deps must resolve through the
 * `require` condition. Taking the `import` half of a dual package is not a cosmetic difference: its
 * default export is frequently the class itself, which is how a bundled `decimal.js` or `ws` turns
 * `new Decimal()` into "is not a constructor" — at runtime, far from the build that chose it.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const cjsEntry = path.resolve(import.meta.dirname, "fixtures/cjs-graph/entry.mjs");

/** `transitivePackages: "bundle"` because the option only picks the file for a bundled dep. */
function host(slot: string, cjsResolution: boolean) {
  return definePrecookedBundles(
    [
      {
        name: "cjs-host",
        entries: { "@precooked-fixtures/cjs-graph": cjsEntry },
        transitivePackages: "bundle",
        cjsResolution,
        watch: false,
      },
    ],
    { cacheDir: path.join(testCacheDir(), slot) }
  );
}

async function half(slot: string, cjsResolution: boolean): Promise<string | undefined> {
  const file = await precookedNodeEntry(host(slot, cjsResolution), "@precooked-fixtures/cjs-graph");
  return ((await import(pathToFileURL(file).href)) as { half?: string }).half;
}

describe("vite-plugin-precooked: cjsResolution", () => {
  test("a bundled dep of a CJS graph resolves through the require condition", async () => {
    expect(await half("on", true)).toBe("require");
  });

  // No negative test: rolldown's default picks the `require` half for this fixture too, so there is
  // nothing here to fail. The divergence is real but needs a graph this size to provoke — bundling
  // jsdom without the option yields `decimal.js/decimal.mjs` and 20 "is not a constructor" failures.
  // Asserting the default's current choice would pin rolldown's behaviour, not this option's.

  test("toggling it is a different cache entry", async () => {
    const on = await host("fp-on", true).resolve("cjs-host");
    const off = await host("fp-off", false).resolve("cjs-host");
    expect(path.basename(on.file)).not.toBe(path.basename(off.file));
  });
});
