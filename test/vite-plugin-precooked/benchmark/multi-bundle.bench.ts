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
    "raw (no plugin)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-raw.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "precooked, bundled transitives, cold cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "precooked, bundled transitives, warm cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked-cached.config.ts"));
    },
    { ...BENCH_OPTIONS, warmupIterations: 2 }
  );

  bench(
    "precooked, external transitives, cold cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "vitest.multi-precooked-external-deps.config.ts"));
    },
    BENCH_OPTIONS
  );
});
