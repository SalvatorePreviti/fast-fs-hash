/**
 * A dev server outlives an `npm install`. oxc caches package.json reads inside the resolver factory,
 * where clearing our own memo cannot reach — so a manifest rewritten on disk goes on resolving to
 * its old target for that factory's whole life. Verified directly against oxc: same factory, edited
 * manifest, stale path; new factory, correct path.
 *
 * The handle answers by throwing the factories away, not by `clearCache()` — oxc documents that as
 * unsafe while any resolution is in flight, and bundles here build concurrently.
 *
 * The dependency below is resolved by OUR resolver, not rolldown's: `firstPartyOnly: false` lets the
 * `source` condition apply inside `node_modules`, so the extra conditions change the answer and the
 * plugin's own `resolveId` override is what picks the file. Resolution rolldown does for itself gets
 * a fresh resolver per build and was never at risk.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const SPEC = "@precooked-fixtures/staleness";
let projectDir: string;
let entry: string;

/** The dependency's manifest, with its `source` condition pointing at `sourceTarget`. */
function writeDep(sourceTarget: string): void {
  const dir = path.join(projectDir, "node_modules", "dep");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "src-a.mjs"), 'export const origin = "PRECOOKED_ORIGIN_A";\n');
  writeFileSync(path.join(dir, "src-b.mjs"), 'export const origin = "PRECOOKED_ORIGIN_B";\n');
  writeFileSync(path.join(dir, "dist.mjs"), 'export const origin = "PRECOOKED_ORIGIN_DIST";\n');
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "dep",
      version: "1.0.0",
      type: "module",
      exports: { ".": { source: sourceTarget, default: "./dist.mjs" } },
    }),
  );
}

beforeEach(() => {
  projectDir = mkdtempSync(path.join(tmpdir(), "precooked-staleness-"));
  mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
  const pkgDir = path.join(projectDir, "host");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: SPEC, version: "1.0.0", type: "module", exports: { ".": "./index.mjs" } }),
  );
  entry = path.join(pkgDir, "index.mjs");
  writeFileSync(entry, 'export { origin } from "dep";\n');
  writeDep("./src-a.mjs");
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

test("a dependency's rewritten package.json is honoured by the next build, not answered from a stale resolver", async () => {
  await using handle = definePrecookedBundles(
    [
      {
        name: "stale",
        entries: { [SPEC]: entry },
        transitivePackages: "bundle",
        conditions: { names: ["source"], firstPartyOnly: false },
        // `cache: false` so the rebuild is a real one — this is about resolution, not the disk cache.
        cache: false,
        watch: false,
      },
    ],
    { projectRoot: projectDir, cacheDir: path.join(projectDir, ".cache") },
  );

  // Asserted on the artifact rather than by importing it: the fingerprint is stable across these
  // rebuilds, so both builds write the same path and node's ESM cache would replay the first one.
  const artifact = async (): Promise<string> => readFileSync((await handle.resolve("stale")).file, "utf8");

  const first = await artifact();
  expect(first).toContain("PRECOOKED_ORIGIN_A");
  expect(first).not.toContain("PRECOOKED_ORIGIN_DIST");

  // What an install does: the manifest now points somewhere else.
  writeDep("./src-b.mjs");
  handle.invalidate();

  const rebuilt = await artifact();
  expect(rebuilt).toContain("PRECOOKED_ORIGIN_B");
  expect(rebuilt).not.toContain("PRECOOKED_ORIGIN_A");
});
