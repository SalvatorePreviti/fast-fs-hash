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
 * wall-clock. Run with: npm run bench:precooked
 */

import path from "node:path";

import type { BenchRunOptions } from "vite-plus/test";
import { test } from "vite-plus/test";

import { BENCH_ROOT, runVitest, warmedBy } from "./bench-helpers.ts";

const BENCH_OPTIONS: BenchRunOptions = {
  iterations: 3,
  warmupIterations: 1,
  time: 0,
  throws: true,
};

test("vitest run — date-fns, 20 isolated workers", async ({ bench }) => {
  const cachedConfig = path.join(BENCH_ROOT, "vitest.precooked-cached.config.ts");
  await bench.compare(
    bench("raw (no plugin)", async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.raw.config.ts"));
    }),
    bench("precooked, cold cache", async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.precooked.config.ts"));
    }),
    bench("precooked, warm cache", warmedBy(cachedConfig), async () => {
      await runVitest(cachedConfig);
    }),
    BENCH_OPTIONS,
  );
});
