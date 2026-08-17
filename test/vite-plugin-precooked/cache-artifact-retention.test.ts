/**
 * On-disk artifact retention: the cache dir must not grow without bound as a
 * bundle is rebuilt under changing configurations. Each distinct configuration
 * gets its own `<name>.<fp>/` generation directory, and stale generations are
 * swept in the background after a rebuild.
 *
 * Observable behaviour only: how many generations survive in the directory, and
 * that they are evicted whole. The sweep is leased process-globally (a burst
 * of rebuilds sweeps once), so `clearLeases()` stands in for waiting.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearLeases } from "fast-fs-hash";
import { afterEach, beforeEach, expect, test } from "vitest";
import { cacheFiles, generationDirs } from "./_cache-dir.ts";
import { definePrecookedBundles } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let dir: string;
let cacheDir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-retention-"));
  cacheDir = path.join(dir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  clearLeases();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  clearLeases();
});

/** Fingerprints present for `name`, derived from the generation directory names. */
function fingerprintsOf(name: string): Set<string> {
  const out = new Set<string>();
  for (const d of generationDirs(cacheDir)) {
    const m = new RegExp(`^${name}\\.([0-9a-f]{10})$`).exec(d);
    if (m) {
      out.add(m[1] as string);
    }
  }
  return out;
}

/** Build `name` once with a configuration unique to `variant`. */
async function buildVariant(name: string, variant: number): Promise<void> {
  await using handle = definePrecookedBundles(
    [{ name, entries: { "@x/x": fixtureEntry }, extraFingerprint: `variant-${variant}` }],
    { cacheDir }
  );
  await handle.resolve(name);
  // The sweep runs in the background after the write; let it settle, and clear
  // the lease so the next build's sweep isn't skipped as part of this burst.
  await new Promise((r) => setTimeout(r, 50));
  clearLeases();
}

test("keeps a bounded number of fingerprints as configurations change", async () => {
  for (let i = 0; i < 16; ++i) {
    await buildVariant("x", i);
  }
  // 16 distinct configurations built, each sweeping (the lease is cleared
  // between them), so the retention budget is what survives — not 16.
  expect(fingerprintsOf("x").size).toBe(8);
}, 60_000);

test("leaves the directory alone while it is under the retention budget", async () => {
  for (let i = 0; i < 3; ++i) {
    await buildVariant("small", i);
  }
  expect(fingerprintsOf("small").size).toBe(3);
}, 60_000);

test("evicts a generation whole — no orphaned .map or .fsh left behind", async () => {
  for (let i = 0; i < 16; ++i) {
    await buildVariant("y", i);
  }
  const byFp = new Map<string, string[]>();
  for (const f of cacheFiles(cacheDir)) {
    const m = /^y\.([0-9a-f]{10})\/(.+)$/.exec(f);
    if (m) {
      const fp = m[1] as string;
      byFp.set(fp, [...(byFp.get(fp) ?? []), m[2] as string]);
    }
  }
  expect(byFp.size).toBeGreaterThan(0);
  // Every surviving generation keeps its full set — sidecars and the node-entry proxy that
  // re-exports the artifact. A partial one means the sweep tore a generation apart.
  for (const [fp, group] of byFp) {
    expect(group.filter((f) => !f.startsWith("entry.")).sort(), `fingerprint ${fp}`).toEqual([
      "bundle.fsh",
      "bundle.precook.mjs",
      "bundle.precook.mjs.map",
    ]);
    expect(
      group.filter((f) => f.startsWith("entry.")),
      `fingerprint ${fp}`
    ).toHaveLength(1);
  }
}, 60_000);

test("applies the budget on a cache hit, not only after a rebuild", async () => {
  // Four configurations, all inside the default budget, so nothing is swept yet.
  for (let i = 0; i < 4; ++i) {
    await buildVariant("hit", i);
  }
  expect(fingerprintsOf("hit").size).toBe(4);

  // The same configuration again: served from disk without rebuilding. A run that only
  // reads still has to apply the budget, or a project that stops editing its sources keeps
  // every generation it ever built.
  await using handle = definePrecookedBundles(
    [{ name: "hit", entries: { "@x/x": fixtureEntry }, extraFingerprint: "variant-3" }],
    { cacheDir, prune: { keepPerBundle: 1 } }
  );
  const built = await handle.resolve("hit");
  await new Promise((r) => setTimeout(r, 50));

  const survivor = /^hit\.([0-9a-f]{10})$/.exec(path.basename(path.dirname(built.file)))?.[1];
  expect(fingerprintsOf("hit")).toEqual(new Set([survivor]));
}, 60_000);

test("reclaims the artifacts of bundle names the handle no longer declares", async () => {
  await buildVariant("still-here", 0);
  await buildVariant("renamed-away", 0);
  expect(fingerprintsOf("renamed-away").size).toBe(1);

  // A handle that declares only one of the two. The other's artifacts are dead weight:
  // nothing in this configuration will ever ask for them again.
  await using handle = definePrecookedBundles(
    // Same configuration as the build above, so this run is a pure cache hit and still sweeps.
    [{ name: "still-here", entries: { "@x/x": fixtureEntry }, extraFingerprint: "variant-0" }],
    {
      cacheDir,
      // `intervalMs: 0` because the builds above already swept: the sweep remembers on disk
      // that it ran, and would otherwise skip this one as part of the same 20-minute window.
      prune: { orphanMaxAgeMs: 1, minAgeMs: 0, intervalMs: 0 },
    }
  );
  await handle.resolve("still-here");
  await new Promise((r) => setTimeout(r, 50));

  expect(fingerprintsOf("renamed-away").size).toBe(0);
  expect(fingerprintsOf("still-here").size).toBe(1);
}, 60_000);

test("a bundle's sweep never touches another bundle's artifacts", async () => {
  await buildVariant("keep-me", 0);
  const before = fingerprintsOf("keep-me");
  expect(before.size).toBe(1);
  for (let i = 0; i < 16; ++i) {
    await buildVariant("churn", i);
  }
  expect(fingerprintsOf("keep-me")).toEqual(before);
}, 90_000);
