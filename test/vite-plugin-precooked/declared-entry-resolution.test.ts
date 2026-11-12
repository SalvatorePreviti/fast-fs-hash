/**
 * A declared specifier must resolve to its declared entry from *inside* the bundle too, not just from
 * the consumer's graph. The fixture package's node `main` is a different build from the declared
 * entry, which is the shape that silently inlines two copies of one package into one artifact.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const dir = path.resolve(import.meta.dirname, "fixtures/dual-pkg");

function host(slot: string) {
  return definePrecookedBundles(
    [
      {
        name: "dual-host",
        entries: {
          "@precooked-fixtures/dual-pkg": path.join(dir, "esm.mjs"),
          "@precooked-fixtures/dual-consumer": path.join(dir, "consumer.mjs"),
        },
        watch: false,
      },
    ],
    { cacheDir: path.join(testCacheDir(), slot) },
  );
}

describe("vite-plugin-precooked: declared entry resolution", () => {
  test("a bare import of a declared specifier from inside the bundle lands on the declared entry", async () => {
    const file = await precookedNodeEntry(host("inside"), "@precooked-fixtures/dual-consumer");

    const ns = (await import(pathToFileURL(file).href)) as { consumedBuild?: string };
    expect(ns.consumedBuild).toBe("esm");
  });

  test("the declared entry and the internal import are the same module instance", async () => {
    const handle = host("shared");
    const pkg = await precookedNodeEntry(handle, "@precooked-fixtures/dual-pkg");
    const consumer = await precookedNodeEntry(handle, "@precooked-fixtures/dual-consumer");

    const direct = (await import(pathToFileURL(pkg).href)) as { build?: string };
    const viaConsumer = (await import(pathToFileURL(consumer).href)) as { consumedBuild?: string };
    // Two copies would show up as `esm` here and `cjs` there — same artifact, same module.
    expect(viaConsumer.consumedBuild).toBe(direct.build);
  });
});

describe("vite-plugin-precooked: wrapper entries", () => {
  test("an entry re-exporting the specifier it declares resolves outward, not to itself", async () => {
    // The only way to give a CJS-only package named ESM exports; pinning it would be a self-import.
    const handle = definePrecookedBundles(
      [
        {
          name: "wrapper-host",
          entries: { "dual-conditions": path.resolve(import.meta.dirname, "fixtures/cjs-graph/wrapper.mjs") },
          transitivePackages: "bundle",
          watch: false,
        },
      ],
      { cacheDir: path.join(testCacheDir(), "wrapper") },
    );
    const file = await precookedNodeEntry(handle, "dual-conditions");

    const ns = (await import(pathToFileURL(file).href)) as { half?: string };
    expect(ns.half).toBeDefined();
  });
});
