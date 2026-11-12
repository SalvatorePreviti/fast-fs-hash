import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const dateFnsEntry = path.resolve(import.meta.dirname, "../../node_modules/date-fns/index.js");

/**
 * Build a fake "vendor" package living inside a `node_modules` subtree
 * that we can freely mutate without corrupting the real one. Returns
 * the entry path (which realpaths into a `node_modules/...` directory,
 * exercising the auto-detect heuristic).
 */
function makeFakeVendorEntry() {
  const root = mkdtempSync(path.join(tmpdir(), "precooked-vendor-"));
  const pkgDir = path.join(root, "node_modules", "@x", "fake-vendor");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@x/fake-vendor", type: "module", main: "./index.mjs" }),
  );
  const entry = path.join(pkgDir, "index.mjs");
  writeFileSync(entry, `export const value = 1;\n`);
  return { root, entry };
}

let cleanupRoots: string[] = [];
beforeEach(() => {
  cleanupRoots = [];
});
afterEach(() => {
  for (const r of cleanupRoots) {
    rmSync(r, { recursive: true, force: true });
  }
});

describe("vite-plugin-precooked: watch auto-default for vendor packages", () => {
  test("a bundle whose entries all realpath inside node_modules defaults to watch=off", async () => {
    // date-fns is a real installed vendor package; its entry realpaths
    // into the project's `node_modules/`. Default `watch` (omitted) →
    // auto-detect → `false`. No watcher subscription is ever attached.
    await using handle = definePrecookedBundles([
      {
        name: "vendor",
        entries: { "date-fns": dateFnsEntry },
        cache: false,
      },
    ]);

    await handle.resolve("vendor");

    let fired = 0;
    const unsub = handle._subscribe("vendor", () => {
      fired += 1;
    });
    await new Promise((r) => setTimeout(r, 150));
    unsub();
    expect(fired).toBe(0);
  });

  test("`vendor: true` defaults watch off even when the entry is a local file", async () => {
    // The heuristic can only read paths, and a one-line wrapper that re-exports a dependency is a
    // local file — the shape every "bundle this package as one artifact" entry takes. `vendor` says
    // outright what the path cannot.
    const root = mkdtempSync(path.join(tmpdir(), "precooked-local-"));
    cleanupRoots.push(root);
    const entry = path.join(root, "wrapper.mjs");
    writeFileSync(entry, `export const value = 1;\n`);

    await using handle = definePrecookedBundles([
      { name: "wrapped", entries: { "@x/wrapped": entry }, cache: false, vendor: true },
    ]);
    await handle.resolve("wrapped");

    let fired = 0;
    const unsub = handle._subscribe("wrapped", () => {
      fired += 1;
    });
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const value = 2;\n`);
    await new Promise((r) => setTimeout(r, 250));
    unsub();
    expect(fired).toBe(0);
  });

  test("explicit `watch: true` overrides `vendor`", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "precooked-local-"));
    cleanupRoots.push(root);
    const entry = path.join(root, "wrapper.mjs");
    writeFileSync(entry, `export const value = 1;\n`);

    await using handle = definePrecookedBundles([
      { name: "wrapped-forced", entries: { "@x/wrapped": entry }, cache: false, vendor: true, watch: true },
    ]);
    await handle.resolve("wrapped-forced");

    const fired = new Promise<void>((resolve) => {
      const unsubscribe = handle._subscribe("wrapped-forced", () => {
        unsubscribe();
        resolve();
      });
    });
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const value = 2;\n`);

    await Promise.race([
      fired,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("watcher did not fire — explicit `watch: true` was ignored")), 4000),
      ),
    ]);
  });

  test("explicit `watch: true` overrides the auto-default for entries inside node_modules", async () => {
    const { root, entry } = makeFakeVendorEntry();
    cleanupRoots.push(root);

    await using handle = definePrecookedBundles([
      {
        name: "vendor-forced",
        entries: { "@x/fake-vendor": entry },
        cache: false,
        watch: true,
      },
    ]);

    await handle.resolve("vendor-forced");

    // With watch:true honored despite the node_modules location, the
    // watcher should fire when we mutate the entry file.
    const fired = new Promise<void>((resolve) => {
      const unsubscribe = handle._subscribe("vendor-forced", () => {
        unsubscribe();
        resolve();
      });
    });

    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const value = 2;\n`);

    await Promise.race([
      fired,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("watcher did not fire — explicit `watch: true` was ignored")), 4000),
      ),
    ]);
  });
});
