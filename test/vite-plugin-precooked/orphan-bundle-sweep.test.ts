import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { PrecookedBundlesHandle } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { cacheDirFor } from "./_cache-dir.ts";
import { definePrecookedBundles } from "./_precooked.ts";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/cross-bundle");
const vendorEntry = path.join(fixturesDir, "node_modules/vendor-lib/index.mjs");
const pkgBEntry = path.join(fixturesDir, "pkg-b/entry.mjs");

/** A bundle directory as a previous run left it: one target dir holding the artifact and its manifest. */
function fakeBundleDir(handle: PrecookedBundlesHandle, name: string): string {
  const dir = path.join(handle.cacheDir, name, "node");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "bundle.precook.mjs"), "export const stale = 1;\n");
  writeFileSync(path.join(dir, "bundle.fsh"), "");
  return path.join(handle.cacheDir, name);
}

/**
 * A bundle renamed or removed from the config leaves a directory nothing will ever rewrite — the one
 * thing in the cache that accumulates, since every live bundle rebuilds into its own place.
 *
 * `asyncDispose` rather than `dispose` throughout: the sweep is background housekeeping, and waiting
 * for it is exactly what the async form is for.
 */
describe("vite-plugin-precooked: orphaned bundle directories", () => {
  test("a directory no live handle declares is collected", async () => {
    const handle = definePrecookedBundles(
      [{ name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false }],
      { cacheDir: cacheDirFor("orphan-sweep-collect") },
    );
    const stale = fakeBundleDir(handle, "renamed-away");
    expect(existsSync(stale)).toBe(true);

    await handle.resolve("vendor");
    await handle[Symbol.asyncDispose]();

    expect(existsSync(stale)).toBe(false);
  });

  test("a declared bundle survives even when nothing has built it", async () => {
    const handle = definePrecookedBundles(
      [
        { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
        { name: "b", entries: { "pkg-b": pkgBEntry }, cache: false, watch: false },
      ],
      { cacheDir: cacheDirFor("orphan-sweep-unbuilt") },
    );
    // Left by an earlier run of the SAME config: still declared, so still live, however old it looks.
    const unbuilt = fakeBundleDir(handle, "b");

    // Only `vendor` is resolved, so `b` is declared and unbuilt — the case a liveness check reading the
    // manifest alone would get wrong, since an unbuilt bundle has published no entry to be found under.
    await handle.resolve("vendor");
    await handle[Symbol.asyncDispose]();

    expect(existsSync(unbuilt)).toBe(true);
  });

  test("a directory that is not one of ours is left alone", async () => {
    const handle = definePrecookedBundles(
      [{ name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false }],
      { cacheDir: cacheDirFor("orphan-sweep-foreign") },
    );
    const foreign = path.join(handle.cacheDir, "someone-elses-cache");
    mkdirSync(path.join(foreign, "data"), { recursive: true });
    writeFileSync(path.join(foreign, "data", "notes.txt"), "not a bundle\n");

    await handle.resolve("vendor");
    await handle[Symbol.asyncDispose]();

    expect(existsSync(path.join(foreign, "data", "notes.txt"))).toBe(true);
  });
});
