/**
 * Benchmark: date-fns imported by 20 isolated vitest workers.
 *
 * Compares two scenarios with `isolate: true` (each test file = isolated worker):
 *
 * 1. **Raw source (no plugin)** — every test file resolves and evaluates
 *    date-fns from `node_modules`. This is the per-worker cold-start cost
 *    that the precooked plugin should eliminate.
 *
 * 2. **Precooked plugin (cache disabled)** — the plugin bundles date-fns
 *    once in the parent vitest process and serves the result to every
 *    worker as a virtual module. Cache disabled so we measure the cold
 *    build path; subprocess warmup amortizes the parent build cost out
 *    of the timed runs.
 *
 * Each iteration spawns a fresh `vitest run` subprocess and measures
 * wall-clock. Run with: npm run bench
 */

import path from "node:path";
import type { BenchOptions } from "vitest";
import { bench, describe } from "vitest";
import { BENCH_ROOT, runVitest } from "./bench-helpers.ts";

const BENCH_OPTIONS: BenchOptions = {
  iterations: 3,
  warmupIterations: 1,
  time: 0,
  throws: true,
};

describe("vitest run — date-fns, 20 isolated workers", () => {
  bench(
    "raw source (no plugin)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.raw.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "precooked (cache off — cold build every run)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.precooked.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "precooked (cache on — warm cache every run)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.precooked-cached.config.ts"));
    },
    // Extra warmup so the on-disk cache is fully populated and the
    // FileHashCache's stat-only fast path is what gets timed — not a
    // one-time disk write or fresh build.
    { ...BENCH_OPTIONS, warmupIterations: 2 }
  );
});
