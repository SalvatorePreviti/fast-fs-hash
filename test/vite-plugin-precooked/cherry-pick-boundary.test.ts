/**
 * Where cherry-pick stops. A deep import can only be spelled two ways — `<declared key>/…`, or a
 * path into a declared entry's own package — so only a module under one of those package roots can
 * ever be served from the chunk. Modules of a *bundled dependency* are reachable neither way.
 *
 * That boundary is not just housekeeping: re-exporting a module from the merged surface pins every
 * one of its exports, so slotting a dependency's modules stops rolldown shaking the parts of it
 * nothing uses — inflating the artifact every worker has to parse.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { runnerImport } from "vite";
import { expect, test } from "vitest";
import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

const dir = import.meta.dirname;
const rootEntry = path.resolve(dir, "fixtures/dep-boundary/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/dep-boundary-consumer.mjs");
const bundle = {
  name: "dep-boundary",
  entries: { "@precooked-fixtures/dep-boundary": rootEntry },
  subpaths: true,
  transitivePackages: "bundle",
} as const;

test("a deep import into the declared package is still served from the chunk", async () => {
  const { module } = await runnerImport<{ result: { sameInstance: boolean; dep: string } }>(consumerEntry, {
    configFile: false,
    plugins: [precooked({ bundles: [bundle] })],
  });
  // One copy, not two: the barrel's `marker` and the deep import's are the same object.
  expect(module.result.sameInstance).toBe(true);
  expect(module.result.dep).toBe("dep");
});

test("a bundled dependency's modules get no slot, so its unused exports still shake out", async () => {
  await using handle = definePrecookedBundles([bundle], { cacheDir: testCacheDir(), prune: false });
  const built = await handle.resolve("dep-boundary");

  const served = [...built.moduleSubpaths.keys()];
  expect(served.some((p) => p.endsWith("/dep-boundary/internal/own.mjs"))).toBe(true);
  expect(served.filter((p) => p.includes("/node_modules/dep-lib/"))).toEqual([]);

  // The dependency is still IN the chunk — it is imported — but nothing pins the export nobody
  // asked for, so it is gone.
  const artifact = readFileSync(built.file, "utf8");
  expect(artifact).toContain("dep");
  expect(artifact).not.toContain("PRECOOKED_SHAKE_MARKER");
});
