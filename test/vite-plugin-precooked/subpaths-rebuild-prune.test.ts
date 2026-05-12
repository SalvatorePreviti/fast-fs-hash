import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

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
    })
  );
  writeFileSync(path.join(pkgRoot, "index.mjs"), "export const root = true;\n");
  writeFileSync(path.join(pkgRoot, "keep.mjs"), "export const keep = true;\n");
  writeFileSync(path.join(pkgRoot, "drop.mjs"), "export const drop = true;\n");
  return { entry: path.join(pkgRoot, "index.mjs"), pkgJsonPath };
}

describe("vite-plugin-precooked: subpaths map pruning after rebuild", () => {
  test("removed exports subpaths stop resolving after invalidate + rebuild", async () => {
    const { entry, pkgJsonPath } = makePkg();

    await using handle = definePrecookedBundles([
      {
        name: "prune",
        entries: { "@precooked-fixtures/prune-pkg": entry },
        subpaths: true,
        cache: false,
        watch: false,
      },
    ]);

    const plugin = precooked({ bundles: handle });
    await plugin.configResolved?.();

    const beforeDrop = plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/drop");
    const beforeKeep = plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/keep");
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
      })
    );

    handle.invalidate("prune");
    await plugin.configResolved?.();

    const afterDrop = plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/drop");
    const afterKeep = plugin.resolveId?.handler("@precooked-fixtures/prune-pkg/keep");
    expect(afterDrop).toBeNull();
    expect(afterKeep).toMatch(/^virtual:precook:/);
  });
});
