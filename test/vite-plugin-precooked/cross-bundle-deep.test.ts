import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BuiltBundle } from "vite-plugin-precooked";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/cross-bundle-deep");
const libEntry = path.join(fixturesDir, "node_modules/deep-lib/index.mjs");
const appEntry = path.join(fixturesDir, "app/entry.mjs");
const midEntry = path.join(fixturesDir, "node_modules/mid-lib/index.mjs");

/** Present in an artifact only if that bundle inlined the module instead of importing it. */
const DEEP_SOURCE = "deep-lib-inlined-source";

const readCode = (built: BuiltBundle): string => readFileSync(built.file, "utf8");

/**
 * A bundle reaching INSIDE a package a sibling owns, by a subpath the package only exports as a `./*`
 * pattern — so nothing enumerates it and no `entries` key names it. Everything the declared-specifier
 * case guarantees has to hold here too: one instance, and no copy of the module in the dependent.
 */
describe("vite-plugin-precooked: deep imports of a sibling's package", () => {
  test("a subpath of a sibling's package is imported from its artifact, not inlined", async () => {
    await using handle = definePrecookedBundles([
      { name: "lib", entries: { "deep-lib": libEntry }, subpaths: true, cache: false, watch: false },
      { name: "app", entries: { app: appEntry }, cache: false, watch: false },
    ]);

    const app = await handle.resolve("app");
    expect(readCode(app)).not.toContain(DEEP_SOURCE);
    expect(readCode(app)).toMatch(/from"\.\.\/\.\.\/lib\/node\/entry\./);
  });

  test("both routes into the package reach one instance at runtime", async () => {
    await using handle = definePrecookedBundles([
      { name: "lib", entries: { "deep-lib": libEntry }, subpaths: true, cache: false, watch: false },
      { name: "app", entries: { app: appEntry }, cache: false, watch: false },
    ]);

    const [libFile, appFile] = await Promise.all([
      precookedNodeEntry(handle, "deep-lib"),
      precookedNodeEntry(handle, "app"),
    ]);
    const [fromLib, fromApp] = await Promise.all([
      import(pathToFileURL(libFile).href),
      import(pathToFileURL(appFile).href),
    ]);

    // The barrel re-exports the deep module, so one instance makes these the same object and two make
    // them equal-but-distinct — which is exactly the failure that reports itself nowhere else.
    expect(fromApp.state).toBe(fromLib.state);
    expect(fromApp.state.marker).toBe(DEEP_SOURCE);
  });

  test("an owner without `subpaths` cannot serve one, and says so instead of silently inlining", async () => {
    const warnings: string[] = [];
    await using handle = definePrecookedBundles(
      [
        // No `subpaths`: its build never walks past the declared entry, so the deep module has no name.
        { name: "lib", entries: { "deep-lib": libEntry }, cache: false, watch: false },
        { name: "app", entries: { app: appEntry }, cache: false, watch: false },
      ],
      { logger: { warn: (message: string) => warnings.push(message) } },
    );

    // Still builds — a warning, not an error: the graph works, it just holds two copies. The module
    // reaches the artifact on its own terms (externalized to its own file here, inlined under a
    // `bundle` policy); what makes it a second copy either way is that it is not the sibling's.
    expect(readCode(await handle.resolve("app"))).not.toMatch(/lib\/node\/entry\./);
    expect(warnings.join("\n")).toContain("deep-lib/state");
    expect(warnings.join("\n")).toContain("SECOND copy");
  });

  test("declaring the subpath yourself keeps a second copy on purpose, without a warning", async () => {
    const warnings: string[] = [];
    await using handle = definePrecookedBundles(
      [
        { name: "lib", entries: { "deep-lib": libEntry }, subpaths: true, cache: false, watch: false },
        {
          name: "app",
          // Naming any part of the package is the explicit decision the warning above exists to ask for.
          entries: { app: appEntry, "deep-lib/state": path.join(fixturesDir, "node_modules/deep-lib/src/state.mjs") },
          cache: false,
          watch: false,
        },
      ],
      { logger: { warn: (message: string) => warnings.push(message) } },
    );

    expect(readCode(await handle.resolve("app"))).toContain(DEEP_SOURCE);
    expect(warnings).toEqual([]);
  });

  /**
   * Two hops at the ARTIFACT level: `mid-lib` names a module inside `deep-lib`, never the package, and
   * the objects have to be identical once node has loaded both. The same chain through a real vitest
   * runner — where the registry, not the artifact, is what can split — is in `integration.test.ts`.
   */
  test("a subpath of B that imports a subpath of A is one instance", async () => {
    await using handle = definePrecookedBundles([
      { name: "lib", entries: { "deep-lib": libEntry }, subpaths: true, cache: false, watch: false },
      { name: "mid", entries: { "mid-lib": midEntry }, subpaths: true, cache: false, watch: false },
    ]);

    const [libFile, midFile] = await Promise.all([
      precookedNodeEntry(handle, "deep-lib"),
      precookedNodeEntry(handle, "mid-lib"),
    ]);
    const [fromLib, fromMid] = await Promise.all([
      import(pathToFileURL(libFile).href),
      import(pathToFileURL(midFile).href),
    ]);

    expect(fromMid.midState).toBe(fromLib.state);
  });

  test("B holds no copy of the module it reached inside A", async () => {
    await using handle = definePrecookedBundles([
      { name: "lib", entries: { "deep-lib": libEntry }, subpaths: true, cache: false, watch: false },
      { name: "mid", entries: { "mid-lib": midEntry }, subpaths: true, cache: false, watch: false },
    ]);

    const mid = readCode(await handle.resolve("mid"));
    expect(mid).not.toContain(DEEP_SOURCE);
    expect(mid).toMatch(/from"\.\.\/\.\.\/lib\/node\/entry\./);
  });
});
