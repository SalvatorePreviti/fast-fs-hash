import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const pkgRoot = path.resolve(dir, "fixtures/intrinsics-pkg");
const indexEntry = path.join(pkgRoot, "index.mjs");
const innerFile = path.join(pkgRoot, "inner/deep.mjs");
const consumerEntry = path.resolve(dir, "fixtures/intrinsics-consumer.mjs");

interface Paths {
  url: string;
  filename: string;
  dirname: string;
  cjsDirname: string;
  cjsFilename: string;
}

interface ResultModule {
  result: {
    topPaths: Paths;
    innerPaths: Paths;
  };
}

describe("vite-plugin-precooked: per-file __dirname / __filename / import.meta.* identity", () => {
  test("each source file sees its own original on-disk path after bundling", async () => {
    const { module } = await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "intrinsics",
              entries: { "@precooked-fixtures/intrinsics-pkg": indexEntry },
              // Disable cache so configurer-side asserts run on every test
              // invocation; otherwise a previous run's cache could mask a
              // regression in the rewriter.
              cache: false,
            },
          ],
        }),
      ],
    });

    // Top-level entry resolves to its own real on-disk file.
    expect(module.result.topPaths.filename).toBe(indexEntry);
    expect(module.result.topPaths.dirname).toBe(pkgRoot);
    expect(module.result.topPaths.url).toBe(pathToFileURL(indexEntry).href);
    // CJS-style intrinsics route through the same per-file meta object.
    expect(module.result.topPaths.cjsFilename).toBe(indexEntry);
    expect(module.result.topPaths.cjsDirname).toBe(pkgRoot);

    // Nested file pulled in via relative import resolves to ITS own path,
    // not the bundle's nor the entry's. This is the per-file identity that
    // distinguishes a real rewriter from a stub that just hands every file
    // the same chunk-level value.
    expect(module.result.innerPaths.filename).toBe(innerFile);
    expect(module.result.innerPaths.dirname).toBe(path.dirname(innerFile));
    expect(module.result.innerPaths.url).toBe(pathToFileURL(innerFile).href);
    expect(module.result.innerPaths.cjsFilename).toBe(innerFile);
    expect(module.result.innerPaths.cjsDirname).toBe(path.dirname(innerFile));
  });

  test("preservePaths: false skips the rewriter — import.meta.url leaks to the merged bundle's location", async () => {
    // Use a fixture that touches only ESM-compatible intrinsics, since the
    // rewriter is what gives us `__dirname`/`__filename` in ESM. With
    // preservePaths off, those would simply be ReferenceErrors at runtime
    // — that's a real consequence and the reason the rewriter exists.
    const esmEntry = path.resolve(dir, "fixtures/intrinsics-esm-only/index.mjs");
    const esmConsumer = path.resolve(dir, "fixtures/intrinsics-esm-only-consumer.mjs");

    const { module } = await runnerImport<{ result: { url: string } }>(esmConsumer, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "intrinsics-off",
              entries: { "@precooked-fixtures/intrinsics-esm-only": esmEntry },
              preservePaths: false,
              cache: false,
            },
          ],
        }),
      ],
    });

    // Without the rewriter, `import.meta.url` is NOT pinned to the
    // original on-disk file. It reflects whatever vite/rolldown resolves
    // it against (the merged virtual module).
    expect(module.result.url).not.toBe(pathToFileURL(esmEntry).href);
  });

  test("only source files get a path banner, never a module rolldown generates", async () => {
    // A CJS entry makes rolldown add its own runtime module, whose id starts with `\0`.
    const entry = path.resolve(dir, "fixtures/cjs-computed-require/index.cjs");
    await using handle = definePrecookedBundles([
      {
        name: "cjscomp",
        entries: {
          "@precooked-fixtures/cjs-computed-require": entry,
        },
        cache: false,
        watch: false,
      },
    ]);
    const artifact = readFileSync((await handle.resolve("cjscomp")).file, "utf8");
    // The banner passes each module's id as a string literal: the source file's is there, rolldown's runtime's is not.
    expect(artifact).toContain(JSON.stringify(entry).slice(1, -1));
    expect(artifact).not.toMatch(/(?:\\0|\0)rolldown\/runtime/);
  });
});
