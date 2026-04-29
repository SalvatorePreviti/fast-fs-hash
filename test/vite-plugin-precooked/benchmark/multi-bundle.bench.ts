/**
 * Benchmark: date-fns + jsdom precooked into two separate bundles, run
 * across 20 isolated vitest workers. Mirrors the real-world workload of
 * a vitest project that imports both date utilities and a DOM emulator.
 *
 * Compares raw vs precooked. Cache off — measures the cold-build path.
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

describe("vitest run — date-fns + jsdom, 20 isolated workers", () => {
  bench(
    "raw source (no plugin)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-raw.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "precooked, transitives bundled (opt-in 'auto') (cache off — cold build every run)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "precooked, transitives bundled (opt-in 'auto') (cache on — warm cache every run)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked-cached.config.ts"));
    },
    { ...BENCH_OPTIONS, warmupIterations: 2 }
  );

  bench(
    "precooked, transitives external (DEFAULT) (cache off — jsdom's npm deps stay external)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked-external-deps.config.ts"));
    },
    BENCH_OPTIONS
  );
});
