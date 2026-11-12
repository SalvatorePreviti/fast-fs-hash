/**
 * The bundle fingerprint mixes in rolldown's version. We read it from rolldown's
 * `package.json` rather than importing the module, because that import (~20 ms) is
 * the only thing a fully-cached run would otherwise need rolldown for. Two
 * assumptions are worth pinning: the cheap read agrees with the module's `VERSION`,
 * and rolldown still exports `./package.json` at all.
 */

import { createRequire } from "node:module";

import { expect, it } from "vite-plus/test";

import { loadRolldownVersion } from "../../packages/vite-plugin-precooked/src/lazy-loaders.ts";

it("reads a version that matches the module's VERSION", async () => {
  const fromPackageJson = await loadRolldownVersion();
  const { VERSION } = await import("rolldown");

  expect(fromPackageJson).toMatch(/^\d+\.\d+\.\d+/);
  expect(fromPackageJson).toBe(VERSION);
});

it("still resolves rolldown/package.json — the fallback exists but should not be in use", () => {
  // If this ever throws ERR_PACKAGE_PATH_NOT_EXPORTED, `loadRolldownVersion` keeps
  // working via the module import; the cached-run saving is what quietly goes away.
  expect(() => createRequire(import.meta.url).resolve("rolldown/package.json")).not.toThrow();
});
