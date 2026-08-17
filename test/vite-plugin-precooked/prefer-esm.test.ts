/**
 * `preferEsm` contributes `resolve.mainFields` to the consumer's vite config. What it is for is
 * instance identity: a CJS dependency reaches its own deps with `require`, and a `require` inside a
 * module vite externalised never enters vite's resolution — so it gets a private copy of whatever
 * this plugin precooked. Loading the ESM half instead keeps vite in charge.
 */
import path from "node:path";
import { expect, test } from "vitest";
import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

const ENTRY = path.resolve(import.meta.dirname, "fixtures/stack-graph/b.mjs");

function configOf(preferEsm: boolean | undefined): { resolve?: { mainFields?: string[] } } {
  const handle = definePrecookedBundles([{ name: "b", entries: { "#e": ENTRY }, watch: false }], {
    cacheDir: path.join(testCacheDir(), String(preferEsm)),
    preferEsm,
  });
  return precooked({ handle }).config?.({}, { command: "serve" }) ?? {};
}

test("on, it puts the ESM field ahead of main", () => {
  const fields = configOf(true).resolve?.mainFields;
  expect(fields?.indexOf("module")).toBeGreaterThanOrEqual(0);
  // `main` kept, and last: a package with no ESM build still has to resolve.
  expect(fields?.at(-1)).toBe("main");
});

test("off by default, because it reaches every dependency and not just precooked ones", () => {
  expect(configOf(undefined).resolve).toBeUndefined();
  expect(configOf(false).resolve).toBeUndefined();
});
