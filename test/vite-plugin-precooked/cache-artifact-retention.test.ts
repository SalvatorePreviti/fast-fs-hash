/**
 * The cache does not grow with use.
 *
 * A bundle owns one directory per target and rebuilds into it, so there is nothing to budget and
 * nothing to evict: the configuration that produced the files is recorded INSIDE `bundle.fsh`, and a
 * change to it opens as `stale` and overwrites in place rather than naming a second copy on disk.
 * That is what replaced the generation counting this file used to assert.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import { cacheFiles, generationDirs } from "./_cache-dir.ts";
import { definePrecookedBundles } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

/** This handle's own folder: `<cacheDir>/<id>/<profile>`, the profile defaulting to NODE_ENV. */
const appDir = (): string => path.join(cacheDir, "app", process.env.NODE_ENV ?? "default");

let dir: string;
let cacheDir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-retention-"));
  cacheDir = path.join(dir, "cache");
  mkdirSync(cacheDir, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Build `name` once under a configuration unique to `variant`. */
async function buildVariant(name: string, variant: number): Promise<string> {
  await using handle = definePrecookedBundles(
    [{ name, entries: { "@x/x": fixtureEntry }, extraFingerprint: `variant-${variant}` }],
    { id: "app", cacheDir },
  );
  return (await handle.resolve(name)).file;
}

test("16 configurations of one bundle leave one directory, not 16", async () => {
  const paths = new Set<string>();
  for (let i = 0; i < 16; ++i) {
    paths.add(await buildVariant("x", i));
  }
  // Every configuration built into the same file — the fingerprint lives inside it, not in its name.
  expect(paths.size).toBe(1);
  expect(generationDirs(appDir())).toEqual(["x"]);
}, 60_000);

test("a changed configuration is a rebuild, not a second copy", async () => {
  const first = await buildVariant("y", 0);
  const files = cacheFiles(path.join(appDir(), "y"));
  expect(await buildVariant("y", 1)).toBe(first);
  // Same set of files afterwards: artifact, sourcemap, input record, one proxy per exposed specifier.
  expect(cacheFiles(path.join(appDir(), "y")).sort()).toEqual(files.sort());
}, 60_000);

test("two bundles are two directories, and neither disturbs the other", async () => {
  const a = await buildVariant("keep-me", 0);
  for (let i = 0; i < 8; ++i) {
    await buildVariant("churn", i);
  }
  expect(await buildVariant("keep-me", 0)).toBe(a);
  expect(generationDirs(appDir()).sort()).toEqual(["churn", "keep-me"]);
}, 90_000);
