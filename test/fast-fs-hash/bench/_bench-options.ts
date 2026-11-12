/**
 * Shared tinybench run options for `bench.compare()`. `IO_BENCH_OPTS` (ms-scale cache benches, long tail) adds
 * warmup and time: rme ~2.5% → ~1.6% at ~1.5 s/bench. Cross-session drift (thermal, load) is larger: compare
 * only within one run.
 */

import type { BenchRunOptions } from "vite-plus/test";

/** `bench:ci` sets this: CI runs benches only to prove they execute — real
 *  timings are recorded separately by `update-benchmarks.js`. */
const CI_SPEED_RUN = process.env.FAST_FS_HASH_BENCH_SMOKE === "1";

/** The timing every group starts from (vitest 4's): tinybench 6's own defaults (1000 ms, 64
 *  iterations, 250 ms + 16 warmup) would at least double each untuned group's run time. */
const DEFAULT_RUN_OPTS: BenchRunOptions = {
  time: 500,
  iterations: 10,
  warmupTime: 100,
  warmupIterations: 5,
};

/** CI override: a short timed run — long enough to exercise each bench, short
 *  enough to keep the suite fast. `iterations: 1` is the sample floor: tinybench
 *  stops only once BOTH time and iterations are met, so without it the default
 *  (10) would force ≥10 samples and make slow benches run ~10× longer. `throws`
 *  makes a failing bench a hard error so CI actually gates on it. */
const CI_SPEED_RUN_OPTS: BenchRunOptions = {
  warmupTime: 0,
  warmupIterations: 1,
  time: 15,
  iterations: 1,
  throws: true,
};

/**
 * Resolve the run options of one `bench.compare()` group: the tuning you pass is used verbatim
 * for real local runs, over the defaults above. Under `bench:ci` the CI override is merged on top:
 * it wins on the timing/throws fields while any other caller options survive.
 */
export function getBenchOptions(options?: BenchRunOptions): BenchRunOptions {
  return CI_SPEED_RUN ? { ...DEFAULT_RUN_OPTS, ...options, ...CI_SPEED_RUN_OPTS } : { ...DEFAULT_RUN_OPTS, ...options };
}

/** Tuned timing for the I/O-bound cache benches (FileHashCache open/write, files-equal). */
export const IO_BENCH_OPTS: BenchRunOptions = getBenchOptions({
  warmupTime: 300,
  warmupIterations: 3,
  time: 1200,
  throws: true,
});
