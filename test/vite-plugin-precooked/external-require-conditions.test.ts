/**
 * An externalized dep must be resolved with the condition of the call site that reaches it, not with
 * the artifact's own format. The artifact is ESM, so resolving a `require()` inside it as if it were
 * an `import` hands back a dual package's ESM half — which the bundle then `require`s. That only runs
 * at all because Node 22 permits `require()` of an ES module, and it is a hard failure under any
 * loader that does not (vitest's `vmThreads` reports `SyntaxError: Unexpected token 'export'`).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const cjsEntry = path.resolve(import.meta.dirname, "fixtures/cjs-graph/entry.mjs");

/** `transitivePackages` left at its default, so `dual-conditions` is externalized rather than bundled. */
function host(slot: string) {
  return definePrecookedBundles([{ name: "ext-host", entries: { "@precooked-fixtures/cjs-graph": cjsEntry } }], {
    cacheDir: path.join(testCacheDir(), slot),
  });
}

describe("vite-plugin-precooked: externals honour the call site's condition", () => {
  test("a dep required by a CJS graph externalizes to its require half", async () => {
    const file = await precookedNodeEntry(host("ext-req"), "@precooked-fixtures/cjs-graph");
    const { half } = (await import(pathToFileURL(file).href)) as { half?: string };
    expect(half).toBe("require");
  });
});
