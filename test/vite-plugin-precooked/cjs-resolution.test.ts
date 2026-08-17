/**
 * A package whose graph is CJS reaches its deps with `require`, so those deps must resolve through the
 * `require` condition. Taking the `import` half of a dual package is not a cosmetic difference: its
 * default export is frequently the class itself, which is how a bundled `decimal.js` or `ws` turns
 * `new Decimal()` into "is not a constructor" — at runtime, far from the build that chose it.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CjsResolutionOption } from "vite-plugin-precooked";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const cjsEntry = path.resolve(import.meta.dirname, "fixtures/cjs-graph/entry.mjs");

/** `transitivePackages: "bundle"` because the option only picks the file for a bundled dep. */
function host(slot: string, cjsResolution: CjsResolutionOption) {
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

interface Halves {
  half?: string;
  untouched?: string;
  untouchedSub?: string;
}

async function halves(slot: string, cjsResolution: CjsResolutionOption): Promise<Halves> {
  const file = await precookedNodeEntry(host(slot, cjsResolution), "@precooked-fixtures/cjs-graph");
  return (await import(pathToFileURL(file).href)) as Halves;
}

async function half(slot: string, cjsResolution: CjsResolutionOption): Promise<string | undefined> {
  return (await halves(slot, cjsResolution)).half;
}

describe("vite-plugin-precooked: cjsResolution", () => {
  test("a bundled dep of a CJS graph resolves through the require condition", async () => {
    expect(await half("on", true)).toBe("require");
  });

  // No negative test: rolldown's default picks the `require` half for this fixture too, so there is
  // nothing here to fail. The divergence is real but needs a graph this size to provoke — bundling
  // jsdom without the option yields `decimal.js/decimal.mjs` and 20 "is not a constructor" failures.
  // Asserting the default's current choice would pin rolldown's behaviour, not this option's.

  test("`true` reaches every dual dep, including the ones that wanted their ESM half", async () => {
    const all = await halves("all", true);
    expect(all.untouched).toBe("require");
  });

  test("a name list reaches that package and its subpaths, and nothing else", async () => {
    const listed = await halves("listed", ["dual-conditions"]);
    expect(listed.half).toBe("require");
    expect(listed.untouched).toBe("import");

    const both = await halves("listed-both", ["dual-conditions", "dual-untouched"]);
    // The subpath too: a package name is one install, and leaving `pkg/sub` on the other half is the
    // same split-package bug the option exists to avoid.
    expect(both.untouched).toBe("require");
    expect(both.untouchedSub).toBe("require");
  });

  test("a callback decides per id, and `undefined` leaves the default", async () => {
    const picked = await halves("cb", (id) => (id === "dual-conditions" ? true : undefined));
    expect(picked.half).toBe("require");
    expect(picked.untouched).toBe("import");
  });

  test("each form is its own cache entry", async () => {
    const names = await Promise.all(
      [true, false, ["dual-conditions"], ["dual-untouched"]].map(async (opt, i) =>
        path.basename((await host(`fp-${i}`, opt as CjsResolutionOption).resolve("cjs-host")).file)
      )
    );
    expect(new Set(names).size).toBe(names.length);
  });
});
