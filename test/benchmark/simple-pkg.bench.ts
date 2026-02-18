import { existsSync } from "node:fs";
import path from "node:path";
import { ViteFuse } from "vite-plugin-fuse";
import { bench, describe } from "vitest";
import { SIMPLE_PKG_DIR } from "../setup-fixtures";
import { BENCH_ROOT, CACHE_DIR, cleanCache, fakeResolved, importInWorker } from "./bench-helpers";

/**
 * Benchmark: small package (5 modules).
 *
 * For small packages, the plugin benefit is minimal — the per-worker import
 * cost barely differs between a 5-module source tree and a single bundle.
 * This benchmark exists primarily as a baseline and sanity check.
 *
 * NOTE: `vitest bench` does not support lifecycle hooks (`beforeAll`, etc.)
 * and silently swallows all errors and console output from bench functions.
 * Setup is performed at module level so that failures are immediately visible.
 */

const ENTRY = path.join(SIMPLE_PKG_DIR, "src", "index.js");
const BUNDLE = path.join(CACHE_DIR, "simple-pkg.mjs");

// ── Setup (module-level — vitest bench does not run beforeAll hooks) ─────────

cleanCache();
const plugin = new ViteFuse({
  packages: [{ name: "simple-pkg", subpaths: false, entryPoint: ENTRY }],
  writeOutFiles: true,
});
plugin.logger.logLevel = "silent";
plugin.init(fakeResolved(BENCH_ROOT));
await plugin.resolveImport("simple-pkg");

if (!existsSync(BUNDLE)) {
  throw new Error(`Benchmark setup failed: bundle not found at ${BUNDLE}`);
}

// ── Benchmarks ───────────────────────────────────────────────────────────────

describe("Small package: isolated worker import (5 modules)", () => {
  bench(
    "fused (single file)",
    async () => {
      await importInWorker(BUNDLE);
    },
    { iterations: 5, warmupIterations: 1, time: 0, throws: true }
  );

  bench(
    "raw source (multi-file)",
    async () => {
      await importInWorker(ENTRY);
    },
    { iterations: 5, warmupIterations: 1, time: 0, throws: true }
  );
});
