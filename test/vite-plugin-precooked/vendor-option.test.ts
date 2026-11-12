/**
 * `vendor: true` says "installed code I will never step into", and lowers the two defaults that only
 * pay off when someone reads a frame from inside the bundle: the source map, and the function/class
 * names a normal build keeps through minification.
 *
 * Both are defaults. An explicit `sourceMaps` still wins, because the judgement of which dependency
 * is worth debugging belongs to the caller.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { cacheFiles } from "./_cache-dir.ts";
import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/consumer.mjs");

interface BuildOptions {
  vendor?: boolean;
  sourceMaps?: unknown;
}

async function build(slot: string, options: BuildOptions): Promise<{ code: string; files: string[] }> {
  // A cache dir per case: these assert on directory contents.
  const cacheDir = path.join(testCacheDir(), `vendor-${slot}`);
  await using handle = definePrecookedBundles(
    [
      {
        name: "v",
        entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        watch: false,
        ...(options.vendor === undefined ? {} : { vendor: options.vendor }),
        ...(options.sourceMaps === undefined ? {} : { sourceMaps: options.sourceMaps as never }),
      },
    ],
    { cacheDir },
  );
  const built = await handle.resolve("v");
  return { code: readFileSync(built.file, "utf8"), files: cacheFiles(cacheDir) };
}

describe("vite-plugin-precooked: vendor option", () => {
  test("vendor still keeps function and class names", async () => {
    // Deliberate, and the one thing `vendor` does NOT trade away. Mangling them saved ~0.4ms per
    // worker and rewrote every `Function.prototype.name` in the artifact: a precooked jsdom then
    // reports `el.constructor.name === "d"`, and anything branching on a DOM constructor's name
    // breaks — silently, because `instanceof` and `Symbol.toStringTag` both still work.
    const { code } = await build("keepnames", { vendor: true });
    expect(code).toContain("function add(");
  });

  test("vendor still produces a working artifact", async () => {
    const { module } = await runnerImport<{ result: { greeting: string; sum: number } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            { name: "v", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry }, cache: false, vendor: true },
          ],
        }),
      ],
    });
    expect(module.result).toEqual({ greeting: "hello from precooked", sum: 7 });
  });

  test("vendor writes no .map and installs no remap", async () => {
    const { code, files } = await build("nomap", { vendor: true });
    expect(files.some((f) => f.endsWith(".map"))).toBe(false);
    expect(code).not.toContain("installPrecookedSourceMaps");
  });

  test("a normal bundle does write a .map", async () => {
    const { files } = await build("withmap", {});
    expect(files.some((f) => f.endsWith(".map"))).toBe(true);
  });

  test("an explicit sourceMaps beats vendor's default", async () => {
    const { code, files } = await build("explicit", { vendor: true, sourceMaps: "all-external" });
    expect(files.some((f) => f.endsWith(".map"))).toBe(true);
    expect(code).toContain("installPrecookedSourceMaps");
  });

  test("vendor and non-vendor never share a cache entry", async () => {
    // Same cacheDir AND the same path on purpose: the fingerprint recorded inside `bundle.fsh`, not
    // the file name, is what has to keep them apart — so a swap shows up as a rebuild.
    const cacheDir = path.join(testCacheDir(), "vendor-fingerprint");
    const resolve = async (vendor: boolean): Promise<boolean> => {
      await using handle = definePrecookedBundles(
        [
          {
            name: "v",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            watch: false,
            vendor,
            // Pinned so the only difference between the two builds is `vendor` itself.
            sourceMaps: "none",
          },
        ],
        { cacheDir },
      );
      return (await handle.resolve("v")).fromCache;
    };
    expect(await resolve(false)).toBe(false);
    expect(await resolve(true)).toBe(false); // different fingerprint ⇒ rebuilt, not reused
    expect(await resolve(true)).toBe(true); // ...and now its own entry is warm
  });
});
