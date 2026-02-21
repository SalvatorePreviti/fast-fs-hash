import path from "node:path";
import type { BenchOptions } from "vitest";
import { bench, describe } from "vitest";
import { BENCH_ROOT, runVitest } from "./bench-helpers";

/**
 * Benchmark: large package (500 local modules + date-fns) — real vitest runs.
 *
 * Compares three scenarios with `isolate: true` (each test file = isolated worker):
 *
 * 1. **No plugin (raw source)** — every test file imports the full source
 *    tree (local modules + date-fns).  Each isolated worker pays the
 *    cold-start cost of resolving and evaluating all modules.
 *
 * 2. **Plugin, no cache** — the fuse plugin bundles chunky-pkg at startup
 *    (in-memory, no disk cache).  Workers import the single fused bundle.
 *
 * 3. **Plugin, warm cache** — the plugin serves chunky-pkg from a warm binary
 *    `.fuse` cache.  Workers import the cached bundle.
 *
 * Each scenario spawns a full `vitest run` process with its own config.
 * The bench function measures wall-clock time of the entire vitest run.
 *
 * Run with: npm run bench
 */

const BENCH_OPTIONS: BenchOptions = {
  iterations: 3,
  warmupIterations: 1,
  time: 0,
  throws: true,
};

// Pre-warm the .fuse cache so the "warm cache" bench measures hot reads only.
// await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.hot-cache.config.ts"));

describe(`vitest run — chunky module, isolated workers`, () => {
  bench(
    "raw source (no plugin)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.raw.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "rolldown, warm cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.hot-cache.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "rolldown, no cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.no-cache.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "rolldown, virtualize",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.virtualize.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "esbuild, no cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.esbuild.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "vite, no cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.vite.config.ts"));
    },
    BENCH_OPTIONS
  );
});
