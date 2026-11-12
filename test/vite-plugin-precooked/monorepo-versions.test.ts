import { readFileSync } from "node:fs";
import path from "node:path";

import { runnerImport } from "vite";
import type { BuiltBundle } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/monorepo-versions");
const appAEntry = path.join(fixturesDir, "app-a/entry.mjs");
const appBEntry = path.join(fixturesDir, "app-b/entry.mjs");
// A path SUFFIX, not an absolute path: an external under the project root is emitted relative to the
// artifact, so only the tail is stable. Which copy was chosen is the whole assertion either way.
const appADualTarget = "app-a/node_modules/dual-target";
const appBDualTarget = "app-b/node_modules/dual-target";
const consumerA = path.join(fixturesDir, "consumer-a.mjs");
const consumerB = path.join(fixturesDir, "consumer-b.mjs");

const readCode = (built: BuiltBundle): string => readFileSync(built.file, "utf8");

describe("vite-plugin-precooked: monorepo with two versions of the same dep", () => {
  test("each bundle externalizes `dual-target` against its OWN sub-package's node_modules, not the cache dir's", async () => {
    // Same bare specifier `dual-target` in both sub-packages, but each
    // sub-package's `node_modules/dual-target` ships a different version.
    // The externalizer must resolve against the importer (entry.mjs)
    // location, not the `.precook.mjs` artifact's location.
    await using handle = definePrecookedBundles([
      { name: "app-a", entries: { "monorepo-app-a": appAEntry }, cache: false, watch: false },
      { name: "app-b", entries: { "monorepo-app-b": appBEntry }, cache: false, watch: false },
    ]);

    const [builtA, builtB] = await Promise.all([handle.resolve("app-a"), handle.resolve("app-b")]);

    // Distinct fingerprints → distinct artifacts coexist on disk.
    expect(builtA.file).not.toBe(builtB.file);

    const codeA = readCode(builtA);
    const codeB = readCode(builtB);

    // Each bundle's emitted code references its OWN sub-package's
    // `node_modules/dual-target` path, never the other's.
    expect(codeA).toContain(appADualTarget);
    expect(codeA).not.toContain(appBDualTarget);
    expect(codeB).toContain(appBDualTarget);
    expect(codeB).not.toContain(appADualTarget);
  });

  test("runtime: each bundle resolves and loads its OWN version of `dual-target`", async () => {
    // Build a single handle that owns both bundles, then run each
    // consumer through vite's runnerImport — the plugin pipeline
    // wires consumer's bare import to the per-specifier proxy, which
    // re-exports the slot names back to user-facing names.
    const { module: modA } = await runnerImport<{ result: { VERSION: string; PAYLOAD: string } }>(consumerA, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [{ name: "app-a", entries: { "monorepo-app-a": appAEntry }, cache: false, watch: false }],
        }),
      ],
    });

    const { module: modB } = await runnerImport<{ result: { VERSION: string; PAYLOAD: string } }>(consumerB, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [{ name: "app-b", entries: { "monorepo-app-b": appBEntry }, cache: false, watch: false }],
        }),
      ],
    });

    expect(modA.result).toEqual({ VERSION: "1.0.0", PAYLOAD: "marker-from-v1" });
    expect(modB.result).toEqual({ VERSION: "2.0.0", PAYLOAD: "marker-from-v2" });
  });

  test("a single shared handle builds two distinct artifacts for two distinct entry paths", async () => {
    // The fingerprint includes entry paths, so even when one handle
    // declares two bundles that import the same bare specifier
    // `dual-target` from different sub-packages, they hash differently
    // → land at distinct cache filenames → don't stomp each other.
    await using handle = definePrecookedBundles([
      { name: "dual-a", entries: { "monorepo-app-a-2": appAEntry }, cache: false, watch: false },
      { name: "dual-b", entries: { "monorepo-app-b-2": appBEntry }, cache: false, watch: false },
    ]);

    const [builtA, builtB] = await Promise.all([handle.resolve("dual-a"), handle.resolve("dual-b")]);

    expect(builtA.file).not.toBe(builtB.file);
    expect(readCode(builtA)).toContain(appADualTarget);
    expect(readCode(builtB)).toContain(appBDualTarget);
  });
});
