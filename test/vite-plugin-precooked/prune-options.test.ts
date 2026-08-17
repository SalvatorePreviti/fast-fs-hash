/**
 * The handle-level `prune` option: retention is tunable, and `false` turns it off
 * entirely. Defaults are asserted here rather than in prose because they encode a
 * judgement about a developer machine (see PrecookedPruneOptions) that should not
 * drift silently.
 */

import { expect, it } from "vitest";
import { resolvePrune } from "../../packages/vite-plugin-precooked/src/cache.ts";

const DAY = 24 * 60 * 60_000;

it("defaults are the developer-machine policy", () => {
  expect(resolvePrune(undefined)).toEqual({
    keepPerBundle: 8,
    maxAgeMs: 14 * DAY,
    orphanMaxAgeMs: 3 * DAY,
    minAgeMs: DAY,
    maxTotalBytes: 1024 * 1024 * 1024,
    maxEntries: 200,
    intervalMs: 20 * 60_000,
  });
});

it("`false` disables pruning", () => {
  expect(resolvePrune(false)).toBeNull();
});

it("an empty object is the defaults", () => {
  expect(resolvePrune({})).toEqual(resolvePrune(undefined));
});

it("overrides only the fields given", () => {
  const r = resolvePrune({ keepPerBundle: 2, maxAgeMs: 60_000 });
  expect(r).toMatchObject({ keepPerBundle: 2, maxAgeMs: 60_000 });
  // Untouched fields keep their defaults.
  expect(r?.minAgeMs).toBe(DAY);
  expect(r?.maxEntries).toBe(200);
});

it("treats an explicit undefined as 'not set' rather than clobbering the default", () => {
  // `{ keepPerBundle: cfg.keep }` with an absent cfg.keep is the common shape.
  expect(resolvePrune({ keepPerBundle: undefined, maxAgeMs: undefined })).toEqual(resolvePrune(undefined));
});

it("accepts 0 as a real value, not a missing one", () => {
  // 0 is meaningful to pruneFiles ("no limit"), so `??` must not swallow it.
  expect(resolvePrune({ maxTotalBytes: 0, maxEntries: 0 })).toMatchObject({ maxTotalBytes: 0, maxEntries: 0 });
});

it("returns a fresh object each time, so a caller cannot mutate the defaults", () => {
  const a = resolvePrune(undefined);
  expect(a).not.toBeNull();
  (a as { keepPerBundle: number }).keepPerBundle = 999;
  expect(resolvePrune(undefined)?.keepPerBundle).toBe(8);
});
