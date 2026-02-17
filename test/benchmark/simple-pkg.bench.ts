import path from "node:path";
import { beforeAll, bench, describe } from "vitest";
import { VitePreBundle } from "../../packages/vite-plugin-pre-bundle/src/index";
import { SIMPLE_PKG_DIR } from "../setup-fixtures";
import { BENCH_ROOT, CACHE_DIR, cleanCache, fakeResolved, importInWorker } from "./bench-helpers";

/**
 * Benchmark: small package (5 modules).
 *
 * For small packages, the plugin benefit is minimal — the per-worker import
 * cost barely differs between a 5-module source tree and a single bundle.
 * This benchmark exists primarily as a baseline and sanity check.
 */

const ENTRY = path.join(SIMPLE_PKG_DIR, "src", "index.js");
const BUNDLE = path.join(CACHE_DIR, "simple-pkg.mjs");

describe("Small package: isolated worker import (5 modules)", () => {
  // Build the bundle once before measuring import times
  beforeAll(async () => {
    cleanCache();
    const plugin = new VitePreBundle({
      packages: [{ name: "simple-pkg", entryPoint: ENTRY }],
    });
    plugin.logger.logLevel = "silent";
    plugin.applyResolvedConfig(fakeResolved(BENCH_ROOT));
    await plugin.resolveImport("simple-pkg");
  });

  bench(
    "pre-bundled (single file)",
    async () => {
      await importInWorker(BUNDLE);
    },
    { iterations: 5, warmupIterations: 1, time: 0 }
  );

  bench(
    "raw source (multi-file)",
    async () => {
      await importInWorker(ENTRY);
    },
    { iterations: 5, warmupIterations: 1, time: 0 }
  );
});
