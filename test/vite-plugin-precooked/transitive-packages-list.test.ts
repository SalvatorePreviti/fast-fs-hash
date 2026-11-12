/**
 * The list form of `transitivePackages` exists so that editing which packages get bundled invalidates
 * the cache. The equivalent callback cannot: it is fingerprinted by source text, and `(id) =>
 * set.has(id)` reads identically after `set` gains a member — so the stale artifact is served.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import type { BuiltBundle, TransitivePackagesOption } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const cjsEntry = path.resolve(import.meta.dirname, "fixtures/cjs-graph/entry.mjs");

function host(slot: string, transitivePackages: TransitivePackagesOption) {
  return definePrecookedBundles(
    [{ name: "list-host", entries: { "@precooked-fixtures/cjs-graph": cjsEntry }, transitivePackages }],
    { cacheDir: path.join(testCacheDir(), slot) },
  );
}

const build = async (slot: string, opt: TransitivePackagesOption): Promise<BuiltBundle> =>
  await host(slot, opt).resolve("list-host");

describe("vite-plugin-precooked: transitivePackages list form", () => {
  test("a listed package is bundled; an unlisted one stays external", async () => {
    const listed = await build("l-in", ["dual-conditions"]);
    const absent = await build("l-out", []);
    // `req.js`'s body is in the artifact only when bundled; the quote style is the minifier's.
    const marker = /half:\s*[`"']require[`"']/;
    expect(readFileSync(listed.file, "utf8")).toMatch(marker);
    expect(readFileSync(absent.file, "utf8")).not.toMatch(marker);
  });

  test("adding a name changes the fingerprint, so the artifact is rebuilt not reused", async () => {
    const before = await build("l-fp", []);
    const after = await build("l-fp", ["dual-conditions"]);
    // Same path, rebuilt: the fingerprint lives inside `bundle.fsh`, not in the name.
    expect(after.file).toBe(before.file);
    expect(after.fromCache).toBe(false);
  });

  test("a Set and an array of the same names agree, and iteration order does not matter", async () => {
    // Fingerprint equality is no longer visible in the path, so ask the cache instead: the same slot,
    // the same names in a different shape and order, must be a hit rather than a rebuild.
    expect((await build("l-eq", ["dual-conditions", "nothing-here"])).fromCache).toBe(false);
    expect((await build("l-eq", new Set(["nothing-here", "dual-conditions"]))).fromCache).toBe(true);
  });
});
