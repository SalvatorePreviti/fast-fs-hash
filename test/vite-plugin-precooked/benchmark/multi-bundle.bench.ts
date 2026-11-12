/**
 * Benchmark: date-fns + jsdom precooked into two separate bundles, run
 * across 20 isolated vitest workers. Mirrors the real-world workload of
 * a vitest project that imports both date utilities and a DOM emulator.
 *
 * Two axes:
 * - **transitivePackages**: `"bundle"` (jsdom's npm deps inlined into the
 *   precooked chunk) vs `"external"` (default; jsdom's deps stay as
 *   external imports, smaller chunk, more module loads).
 * - **cache**: off (rolldown rebuilds every run) vs on (FileHashCache
 *   hit, no rolldown work).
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

test("vitest run — date-fns + jsdom, 20 isolated workers", async ({ bench }) => {
  const cachedConfig = path.join(BENCH_ROOT, "vitest.multi-precooked-cached.config.ts");
  await bench.compare(
    bench("raw (no plugin)", async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-raw.config.ts"));
    }),
    bench("precooked, bundled transitives, cold cache", async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked.config.ts"));
    }),
    bench("precooked, bundled transitives, warm cache", warmedBy(cachedConfig), async () => {
      await runVitest(cachedConfig);
    }),
    bench("precooked, external transitives, cold cache", async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked-external-deps.config.ts"));
    }),
    BENCH_OPTIONS,
  );
});
