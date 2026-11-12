import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-subpaths-prune-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makePkg(): { entry: string; pkgJsonPath: string } {
  const pkgRoot = path.join(dir, "pkg");
  mkdirSync(pkgRoot, { recursive: true });
  const pkgJsonPath = path.join(pkgRoot, "package.json");
  writeFileSync(
    pkgJsonPath,
    JSON.stringify({
      name: "@precooked-fixtures/prune-pkg",
      type: "module",
      exports: {
        ".": "./index.mjs",
        "./keep": "./keep.mjs",
        "./drop": "./drop.mjs",
      },
    }),
  );
  writeFileSync(path.join(pkgRoot, "index.mjs"), "export const root = true;\n");
  writeFileSync(path.join(pkgRoot, "keep.mjs"), "export const keep = true;\n");
  writeFileSync(path.join(pkgRoot, "drop.mjs"), "export const drop = true;\n");
  return { entry: path.join(pkgRoot, "index.mjs"), pkgJsonPath };
}

describe("vite-plugin-precooked: subpaths map pruning after rebuild", () => {
  test("removed exports subpaths stop resolving after invalidate + rebuild", async () => {
    const { entry, pkgJsonPath } = makePkg();

    // `prebuild: true` matches the original eager-warmup semantics this
    // test was written for. The default is lazy; resolveId would still
    // trigger the build on first call, but the test reads the post-build
    // state through resolveId hits anyway, so prebuild keeps the original
    // shape and avoids interleaving build vs lookup awaits.
    await using handle = definePrecookedBundles([
      {
        name: "prune",
        entries: { "@precooked-fixtures/prune-pkg": entry },
        subpaths: true,
        cache: false,
        watch: false,
        prebuild: true,
      },
    ]);

    const plugin = precooked({ handle });
    await plugin.configResolved?.();

    const beforeDrop = await plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/drop");
    const beforeKeep = await plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/keep");
    expect(beforeDrop).toMatch(/^virtual:precook:/);
    expect(beforeKeep).toMatch(/^virtual:precook:/);

    writeFileSync(
      pkgJsonPath,
      JSON.stringify({
        name: "@precooked-fixtures/prune-pkg",
        type: "module",
        exports: {
          ".": "./index.mjs",
          "./keep": "./keep.mjs",
        },
      }),
    );

    handle.invalidate("prune");
    await plugin.configResolved?.();

    const afterDrop = await plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/drop");
    const afterKeep = await plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/keep");
    expect(afterDrop).toBeNull();
    expect(afterKeep).toMatch(/^virtual:precook:/);
  });
});
