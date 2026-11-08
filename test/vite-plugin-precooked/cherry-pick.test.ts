import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runnerImport } from "vite";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

const LINKED = "@precooked-fixtures/linked-lib";
const dir = import.meta.dirname;
const indexEntry = path.resolve(dir, "fixtures/lib-internal/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/lib-internal-consumer.mjs");

describe("vite-plugin-precooked: cherry-pick (Reading B)", () => {
  test("subpaths: true exposes reachable internal modules (not just declared exports)", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "libint",
        entries: { "@precooked-fixtures/lib-internal": indexEntry },
        subpaths: true,
        cache: false,
      },
    ]);

    const built = await handle.resolve("libint");
    // `./internal/deep.mjs` is NOT a declared `exports` subpath — it's only
    // reachable because index.mjs re-exports it. The two-pass build must still
    // expose it as addressable from the shared chunk.
    const keys = [...built.moduleSubpaths.keys()];
    expect(keys.some((k) => k.endsWith(`${path.sep}internal${path.sep}deep.mjs`))).toBe(true);
  });

  test("a deep import of a reachable internal file resolves through the shared bundle", async () => {
    const { module } = await runnerImport<{ result: { MAIN: string; DEEP: string; stamped: string } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "libint",
              entries: { "@precooked-fixtures/lib-internal": indexEntry },
              subpaths: true,
              cache: false,
            },
          ],
        }),
      ],
    });

    expect(module.result.MAIN).toBe("main-value");
    expect(module.result.DEEP).toBe("deep-value");
    expect(module.result.stamped).toBe("stamped");
  });

  test("a deep import of a linked package that cannot see itself resolves from where the importer sees it", async () => {
    const root = mkdtempSync(path.join(realpathSync(tmpdir()), "precooked-linked-"));
    try {
      // No `exports` and no `node_modules` above it: only the importer's link reaches the package.
      const lib = path.join(root, "lib");
      mkdirSync(lib);
      writeFileSync(path.join(lib, "internal.mjs"), "export const state = {};\n");
      writeFileSync(path.join(lib, "index.mjs"), "export { state } from './internal.mjs';\n");
      writeFileSync(
        path.join(lib, "package.json"),
        JSON.stringify({ name: LINKED, type: "module", main: "index.mjs" })
      );
      const scope = path.join(root, "app", "node_modules", path.dirname(LINKED));
      mkdirSync(scope, { recursive: true });
      symlinkSync(lib, path.join(scope, path.basename(LINKED)), "junction");
      await using handle = definePrecookedBundles(
        [
          {
            name: "linked",
            entries: { [LINKED]: path.join(lib, "index.mjs") },
            subpaths: true,
            cache: false,
            watch: false,
          },
        ],
        { cacheDir: path.join(root, "cache") }
      );

      const plugin = precooked({ handle });
      // Importers that cannot see the bundled copy ask first: one sees none, one its own copy. Neither
      // miss may hide the package from the importer that does.
      const copy = path.join(root, "other", "node_modules", LINKED);
      mkdirSync(copy, { recursive: true });
      writeFileSync(path.join(copy, "internal.mjs"), "export const state = {};\n");
      writeFileSync(path.join(copy, "package.json"), JSON.stringify({ name: LINKED, type: "module" }));
      for (const other of [path.join(root, "none.mjs"), path.join(root, "other", "consumer.mjs")]) {
        expect(await plugin.resolveId?.handler(`${LINKED}/internal.mjs`, other), other).toBeNull();
      }
      const importer = path.join(root, "app", "consumer.mjs");
      expect(await plugin.resolveId?.handler(`${LINKED}/internal.mjs`, importer)).toMatch(/^virtual:precook:linked:/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a package importing an external JSON module with an import attribute builds and loads", async () => {
    const root = mkdtempSync(path.join(realpathSync(tmpdir()), "precooked-attr-"));
    try {
      const lib = path.join(root, "node_modules", "attr-lib");
      const ext = path.join(lib, "node_modules", "attr-ext");
      mkdirSync(ext, { recursive: true });
      writeFileSync(path.join(ext, "package.json"), JSON.stringify({ name: "attr-ext", version: "1.0.0" }));
      writeFileSync(path.join(ext, "data.json"), '{"v":1}');
      writeFileSync(path.join(lib, "package.json"), JSON.stringify({ name: "attr-lib", type: "module" }));
      writeFileSync(
        path.join(lib, "index.mjs"),
        'import data from "attr-ext/data.json" with { type: "json" };\nexport const v = data.v;\n'
      );
      await using handle = definePrecookedBundles(
        [
          {
            name: "attr",
            entries: { "attr-lib": path.join(lib, "index.mjs") },
            subpaths: true,
            transitivePackages: "external",
            cache: false,
            watch: false,
          },
        ],
        // The cache inside the project, as by default: the artifact then names the external relatively.
        { projectRoot: root, cacheDir: path.join(root, "node_modules", ".precooked") }
      );

      const built = await handle.resolve("attr");
      // The artifact's exports are slots, not the package's names: its one value is `v`.
      expect(Object.values(await import(pathToFileURL(built.file).href))).toEqual([1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
