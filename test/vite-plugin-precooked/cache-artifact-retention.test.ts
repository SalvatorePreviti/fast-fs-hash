/**
 * On-disk artifact retention: the cache dir must not grow without bound as a
 * bundle is rebuilt under changing configurations. Each distinct configuration
 * gets its own fingerprint-suffixed `<name>.<fp>.{fsh,precook.mjs,precook.mjs.map}`
 * triple, and stale fingerprints are swept in the background after a rebuild.
 *
 * Observable behaviour only: how many artifacts survive in the directory, and
 * that they are evicted whole. The sweep is throttled process-globally (a burst
 * of rebuilds sweeps once), so `throttleClearAll()` stands in for waiting.
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { throttleClearAll } from "fast-fs-hash";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { afterEach, beforeEach, expect, test } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let dir: string;
let cacheDir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-retention-"));
  cacheDir = path.join(dir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  throttleClearAll();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  throttleClearAll();
});

/** Fingerprints present for `name`, derived from the artifact filenames. */
function fingerprintsOf(name: string): Set<string> {
  const out = new Set<string>();
  for (const f of readdirSync(cacheDir)) {
    const m = new RegExp(`^${name}\\.([0-9a-f]{10})\\.(?:fsh|precook\\.mjs(?:\\.map)?)$`).exec(f);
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
  // the throttle so the next build's sweep isn't skipped as part of this burst.
  await new Promise((r) => setTimeout(r, 50));
  throttleClearAll();
}

test("keeps a bounded number of fingerprints as configurations change", async () => {
  for (let i = 0; i < 16; ++i) {
    await buildVariant("x", i);
  }
  // 16 distinct configurations built, each sweeping (the throttle is cleared
  // between them), so the retention budget is what survives — not 16.
  expect(fingerprintsOf("x").size).toBe(8);
}, 60_000);

test("leaves the directory alone while it is under the retention budget", async () => {
  for (let i = 0; i < 3; ++i) {
    await buildVariant("small", i);
  }
  expect(fingerprintsOf("small").size).toBe(3);
}, 60_000);

test("evicts a fingerprint whole — no orphaned .map or .fsh left behind", async () => {
  for (let i = 0; i < 16; ++i) {
    await buildVariant("y", i);
  }
  const files = readdirSync(cacheDir).filter((f) => f.startsWith("y."));
  const byFp = new Map<string, string[]>();
  for (const f of files) {
    const m = /^y\.([0-9a-f]{10})\./.exec(f);
    if (m) {
      const fp = m[1] as string;
      byFp.set(fp, [...(byFp.get(fp) ?? []), f]);
    }
  }
  expect(byFp.size).toBeGreaterThan(0);
  // Every surviving fingerprint keeps its full triple; a partial group means the
  // sweep split an artifact from its sidecars.
  for (const [fp, group] of byFp) {
    expect(group.sort(), `fingerprint ${fp}`).toEqual([
      `y.${fp}.fsh`,
      `y.${fp}.precook.mjs`,
      `y.${fp}.precook.mjs.map`,
    ]);
  }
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
