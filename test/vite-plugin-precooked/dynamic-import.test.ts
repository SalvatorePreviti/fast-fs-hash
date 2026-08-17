import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runnerImport } from "vite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const rootEntry = path.resolve(dir, "fixtures/dyn-pkg/index.mjs");
const subEntry = path.resolve(dir, "fixtures/dyn-pkg/sub.mjs");

/** Chunk artifacts (`.mjs`/`.js`, excluding source maps) in the cache dir. */
/**
 * What rolldown emitted, which is what a split chunk would show up in. Not filtered to `.precook.mjs`
 * — a split chunk gets a name of rolldown's choosing, and hiding it is the whole point of the count.
 * The node-entry proxies are ours, one per exposed specifier, and are not chunks.
 */
const chunkFiles = (cacheDir: string): string[] =>
  readdirSync(cacheDir).filter(
    (f) => (f.endsWith(".mjs") || f.endsWith(".js")) && !f.endsWith(".map") && !f.startsWith("node-entry.")
  );

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "precooked-dyn-"));
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: dynamic imports collapse into the one merged chunk", () => {
  test("internal import() is inlined; external import() stays external — subpaths off", async () => {
    const { module } = await runnerImport<{ result: { root: string; internal: string; external: string } }>(
      path.resolve(dir, "fixtures/dyn-consumer.mjs"),
      {
        configFile: false,
        plugins: [precooked({ bundles: [{ name: "dyn", entries: { "@precooked-fixtures/dyn-pkg": rootEntry } }] })],
      }
    );
    expect(module.result.root).toBe("dyn-root");
    // Internal lazy module resolved through the single bundled chunk.
    expect(module.result.internal).toBe("lazy-value");
    // date-fns was NOT bundled — the runtime import() loaded the external package.
    expect(module.result.external).toBe("function");
  });

  test("subpath import + its own internal import() both resolve — subpaths on", async () => {
    const { module } = await runnerImport<{ result: { root: string; sub: string; subLazy: string } }>(
      path.resolve(dir, "fixtures/dyn-sub-consumer.mjs"),
      {
        configFile: false,
        plugins: [
          precooked({
            bundles: [{ name: "dyn", entries: { "@precooked-fixtures/dyn-pkg": rootEntry }, subpaths: true }],
          }),
        ],
      }
    );
    expect(module.result.root).toBe("dyn-root");
    expect(module.result.sub).toBe("dyn-sub");
    expect(module.result.subLazy).toBe("lazy-value-from-sub");
  });

  test("aliasing the same root package dedupes to one shared chunk", async () => {
    const { module } = await runnerImport<{ result: { sameRoot: boolean; internalA: string; internalB: string } }>(
      path.resolve(dir, "fixtures/dyn-alias-consumer.mjs"),
      {
        configFile: false,
        plugins: [
          precooked({
            bundles: [
              {
                name: "dyn",
                // Two specifiers → the same entry file: one bundle, one chunk.
                entries: { "@precooked-fixtures/dyn-pkg": rootEntry, "@precooked-fixtures/dyn-alias": rootEntry },
              },
            ],
          }),
        ],
      }
    );
    expect(module.result.sameRoot).toBe(true);
    expect(module.result.internalA).toBe("lazy-value");
    expect(module.result.internalB).toBe("lazy-value");
  });

  test("no sibling chunk is emitted for the internal dynamic import (subpaths off and on)", async () => {
    for (const subpaths of [false, true] as const) {
      // A directory per run, and `prune: false`: counting the chunks means nothing else may write
      // here, and a background sweep started by the previous run outlives the handle that started
      // it — it would still be unlinking inside a directory this loop was about to delete.
      const runDir = path.join(cacheDir, subpaths ? "subpaths-on" : "subpaths-off");
      await using handle = definePrecookedBundles(
        [
          {
            name: "dyn",
            entries: { "@precooked-fixtures/dyn-pkg": rootEntry, "@precooked-fixtures/dyn-pkg/sub": subEntry },
            subpaths,
            watch: false,
          },
        ],
        { cacheDir: runDir, prune: false }
      );
      await handle.resolve("dyn");
      // Exactly one chunk on disk: the merged artifact. A split `./lazy.mjs`
      // would show up as a second chunk file here.
      expect(chunkFiles(runDir)).toHaveLength(1);
    }
  });
});
