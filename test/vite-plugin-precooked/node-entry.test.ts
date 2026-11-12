/**
 * `precookedNodeEntry` exists for loaders that resolve outside vite's graph — a vitest environment, a
 * worker bootstrap, a `node --import` hook. In-graph the plugin serves a proxy as a virtual module,
 * which node cannot load; importing the artifact directly is not a substitute, because a merged
 * bundle exposes its entries under internal slot names. These tests import with real `node`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

function host(slot: string) {
  return definePrecookedBundles(
    [{ name: "node-entry-host", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry }, watch: false }],
    {
      cacheDir: path.join(testCacheDir(), slot),
    },
  );
}

describe("vite-plugin-precooked: precookedNodeEntry", () => {
  test("returns a file node imports under the declared names", async () => {
    const file = await precookedNodeEntry(host("names"), "@precooked-fixtures/hello-pkg");

    const ns = (await import(pathToFileURL(file).href)) as {
      greeting?: string;
      add?: (a: number, b: number) => number;
    };
    expect(ns.greeting).toBe("hello from precooked");
    expect(ns.add?.(2, 3)).toBe(5);
  });

  test("the same specifier yields the same file, so callers can cache the path", async () => {
    const handle = host("stable");
    expect(await precookedNodeEntry(handle, "@precooked-fixtures/hello-pkg")).toBe(
      await precookedNodeEntry(handle, "@precooked-fixtures/hello-pkg"),
    );
  });

  test("an undeclared specifier is an error, not a file that fails later at import", async () => {
    await expect(precookedNodeEntry(host("undeclared"), "@precooked-fixtures/nope")).rejects.toThrow(
      /no bundle declares/,
    );
  });
});

describe("vite-plugin-precooked: node entry retention", () => {
  test("a proxy lives in its bundle's generation, so it cannot outlive the artifact it re-exports", async () => {
    const handle = host("generation");
    const file = await precookedNodeEntry(handle, "@precooked-fixtures/hello-pkg");
    const artifact = (await handle.resolve("node-entry-host")).file;

    expect(path.dirname(file)).toBe(path.dirname(artifact));
    // Relative to that shared directory, which is what keeps the cache relocatable.
    expect(readFileSync(file, "utf8")).toContain(`"./${path.basename(artifact)}"`);
  });
});
