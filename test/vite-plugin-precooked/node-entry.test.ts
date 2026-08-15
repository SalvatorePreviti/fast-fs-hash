/**
 * `precookedNodeEntry` exists for loaders that resolve outside vite's graph — a vitest environment, a
 * worker bootstrap, a `node --import` hook. In-graph the plugin serves a proxy as a virtual module,
 * which node cannot load; importing the artifact directly is not a substitute, because a merged
 * bundle exposes its entries under internal slot names. These tests import with real `node`.
 */
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

function host(slot: string) {
  return definePrecookedBundles(
    [{ name: "node-entry-host", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry }, watch: false }],
    {
      cacheDir: path.join(testCacheDir(), slot),
    }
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
      await precookedNodeEntry(handle, "@precooked-fixtures/hello-pkg")
    );
  });

  test("an undeclared specifier is an error, not a file that fails later at import", async () => {
    await expect(precookedNodeEntry(host("undeclared"), "@precooked-fixtures/nope")).rejects.toThrow(
      /no bundle declares/
    );
  });
});

describe("vite-plugin-precooked: node entry retention", () => {
  test("entries from old builds age out; the live one stays", async () => {
    const handle = host("sweep");
    const dir = handle.cacheDir;
    mkdirSync(dir, { recursive: true });

    // A leftover from a build a fortnight ago — content-addressed, so a rebuild never overwrites it.
    const stale = path.join(dir, "node-entry.@precooked-fixtures_hello-pkg.deadbeef.mjs");
    writeFileSync(stale, "export const x = 1;\n");
    const old = Date.now() - 14 * 24 * 60 * 60 * 1000;
    utimesSync(stale, old / 1000, old / 1000);

    // The artifact sweep stamps this same directory during the build below; the entry
    // sweep must still run, which is what its own gate id buys.
    const live = await precookedNodeEntry(handle, "@precooked-fixtures/hello-pkg");
    await new Promise((r) => setTimeout(r, 200));

    expect(existsSync(live)).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });
});
