import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runnerImport } from "vite";
import type { PrecookedBundleConfig } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/deep-pkg/index.mjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/deep-consumer.mjs");

describe("vite-plugin-precooked: deep imports into a precooked package's source", () => {
  // A path INTO the package (rather than through its name) cannot be recognised in `resolveId`:
  // the specifier alone says nothing about which package it lands in. Loading it as a second copy
  // silently breaks anything that patches or compares module state — the failure has no error.
  test("a path into the package resolves to the chunk's module, not a second copy", async () => {
    const { module } = await runnerImport<{ result: { sameInstance: boolean; id: string } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "deep",
              entries: { "@precooked-fixtures/deep-pkg": fixtureEntry },
              subpaths: true,
              cache: false,
              watch: false,
            },
          ],
        }),
      ],
    });

    expect(module.result).toEqual({ sameInstance: true, id: "deep" });
  });

  test.each([
    { name: "a link to the package", entry: "linked-pkg/index.mjs", deep: "./linked-pkg", preserveSymlinks: true },
    { name: "a link, links resolved", entry: "linked-pkg/index.mjs", deep: "./linked-pkg", preserveSymlinks: false },
    // The temp folder is itself reached through a link on macOS (/var -> /private/var).
    { name: "the temp folder's own link", entry: "real-pkg/index.mjs", deep: "./real-pkg", preserveSymlinks: true },
    {
      name: "a link, entry in a subfolder",
      entry: "linked-pkg/src/index.mjs",
      deep: "./linked-pkg",
      preserveSymlinks: true,
    },
    { name: "a link to the entry's folder", entry: "src-link/index.mjs", deep: "./real-pkg", preserveSymlinks: false },
  ])("a path into the package as declared is the chunk's module: $name", async (c) => {
    await inTempDir(async (dir) => {
      const real = path.join(dir, "real-pkg");
      writePackage(real, "@precooked-fixtures/linked-deep", "linked");
      mkdirSync(path.join(real, "src"));
      const thing = JSON.stringify(path.join(real, "internal", "thing.mjs")); // the same from a link and its target
      writeFileSync(path.join(real, "src", "index.mjs"), `export { marker } from ${thing};\n`);
      symlinkSync(real, path.join(dir, "linked-pkg"), "dir");
      symlinkSync(path.join(real, "src"), path.join(dir, "src-link"), "dir");
      const bundles = [bundle("linked", { "@precooked-fixtures/linked-deep": path.join(dir, c.entry) })];

      const result = await importDeep(
        dir,
        "@precooked-fixtures/linked-deep",
        `${c.deep}/internal/thing.mjs`,
        bundles,
        c.preserveSymlinks,
      );

      expect(result).toEqual({ sameInstance: true, id: "linked" });
    });
  });

  test("a path into a package is its chunk's module when another package's entry is a file link deeper in it", async () => {
    await inTempDir(async (tempDir) => {
      const dir = realpathSync(tempDir); // no link above the packages: one spelling reaches every path
      writePackage(path.join(dir, "a"), "@precooked-fixtures/a", "a");
      mkdirSync(path.join(dir, "a", "dist"));
      const thing = JSON.stringify(path.join(dir, "a", "internal", "thing.mjs")); // the same from the link and its target
      writeFileSync(path.join(dir, "a", "dist", "index.mjs"), `export { marker } from ${thing};\n`);
      rmSync(path.join(dir, "a", "index.mjs"));
      symlinkSync(path.join(dir, "a", "dist", "index.mjs"), path.join(dir, "a", "index.mjs"));
      writePackage(path.join(dir, "b"), "@precooked-fixtures/b", "b");
      const bundles = [
        bundle("a", { "@precooked-fixtures/a": path.join(dir, "a", "index.mjs") }),
        bundle("b", { "@precooked-fixtures/b": path.join(dir, "b", "index.mjs") }),
      ];

      const result = await importDeep(dir, "@precooked-fixtures/b", "./b/internal/thing.mjs", bundles, false);

      expect(result).toEqual({ sameInstance: true, id: "b" });
    });
  });

  test("a path into the package through a later entry's link is the chunk's module", async () => {
    await inTempDir(async (dir) => {
      writePackage(path.join(dir, "real-pkg"), "@precooked-fixtures/two-links", "two");
      writeFileSync(path.join(dir, "real-pkg", "sub.mjs"), "export const sub = 1;\n");
      symlinkSync(path.join(dir, "real-pkg"), path.join(dir, "link-a"), "dir");
      symlinkSync(path.join(dir, "real-pkg"), path.join(dir, "link-b"), "dir");
      const bundles = [
        bundle("two", {
          "@precooked-fixtures/two-links": path.join(dir, "link-a", "index.mjs"),
          "@precooked-fixtures/two-links/sub": path.join(dir, "link-b", "sub.mjs"),
        }),
      ];

      const result = await importDeep(
        dir,
        "@precooked-fixtures/two-links",
        "./link-b/internal/thing.mjs",
        bundles,
        true,
      );

      expect(result).toEqual({ sameInstance: true, id: "two" });
    });
  });

  test("a path into a package two bundles reach through two links is the first bundle's module", async () => {
    await inTempDir(async (dir) => {
      writePackage(path.join(dir, "real-pkg"), "@precooked-fixtures/shared", "shared");
      writeFileSync(path.join(dir, "real-pkg", "sub.mjs"), "export const sub = 1;\n");
      symlinkSync(path.join(dir, "real-pkg"), path.join(dir, "link-a"), "dir");
      symlinkSync(path.join(dir, "real-pkg"), path.join(dir, "link-b"), "dir");
      const bundles = [
        bundle("core", { "@precooked-fixtures/shared": path.join(dir, "link-a", "index.mjs") }),
        bundle("extra", { "@precooked-fixtures/shared/sub": path.join(dir, "link-b", "sub.mjs") }),
      ];

      const result = await importDeep(dir, "@precooked-fixtures/shared", "./link-b/internal/thing.mjs", bundles, true);

      expect(result).toEqual({ sameInstance: true, id: "shared" });
    });
  });

  test("a path through a link to the entry's folder alone is the chunk's module, links kept", async () => {
    await inTempDir(async (dir) => {
      const real = path.join(dir, "real-pkg");
      writePackage(real, "@precooked-fixtures/src-linked", "unused");
      mkdirSync(path.join(real, "src"));
      writeFileSync(path.join(real, "src", "index.mjs"), 'export { marker } from "./marker.mjs";\n');
      writeFileSync(path.join(real, "src", "marker.mjs"), 'export const marker = { id: "src" };\n');
      mkdirSync(path.join(dir, "p"));
      symlinkSync(path.join(real, "src"), path.join(dir, "p", "src"), "dir");
      const bundles = [bundle("src", { "@precooked-fixtures/src-linked": path.join(dir, "p", "src", "index.mjs") })];

      const result = await importDeep(dir, "@precooked-fixtures/src-linked", "./p/src/marker.mjs", bundles, true);

      expect(result).toEqual({ sameInstance: true, id: "src" });
    });
  });
});

/** A `subpaths` bundle, uncached and unwatched. */
function bundle(name: string, entries: Record<string, string>): PrecookedBundleConfig {
  return { name, entries, subpaths: true, cache: false, watch: false };
}

/** A package `name` at `root`: its index re-exports `internal/thing.mjs`'s marker, `{ id }`. */
function writePackage(root: string, name: string, id: string): void {
  mkdirSync(path.join(root, "internal"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, type: "module" }));
  writeFileSync(path.join(root, "index.mjs"), 'export { marker } from "./internal/thing.mjs";\n');
  writeFileSync(path.join(root, "internal", "thing.mjs"), `export const marker = { id: ${JSON.stringify(id)} };\n`);
}

/** Through vite with `bundles` precooked: whether `specifier`'s marker and `deepFile`'s are one module. */
async function importDeep(
  dir: string,
  specifier: string,
  deepFile: string,
  bundles: PrecookedBundleConfig[],
  preserveSymlinks: boolean,
): Promise<{ sameInstance: boolean; id: string }> {
  const consumer = path.join(dir, "consumer.mjs");
  writeFileSync(
    consumer,
    `import { marker } from ${JSON.stringify(specifier)};\n` +
      `import { marker as deep } from ${JSON.stringify(deepFile)};\n` +
      "export const result = { sameInstance: marker === deep, id: deep.id };\n",
  );
  const imported = await runnerImport<{ result: { sameInstance: boolean; id: string } }>(consumer, {
    configFile: false,
    resolve: { preserveSymlinks },
    plugins: [precooked({ bundles })],
  });
  return imported.module.result;
}

async function inTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "precooked-linked-deep-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
