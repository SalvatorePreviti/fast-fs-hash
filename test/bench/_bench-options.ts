/**
 * Shared tinybench timing presets, tuned to keep run-to-run noise low without
 * making the suite slow. `IO_BENCH_OPTS` targets the ~ms-scale cache read/write
 * benches (few samples, long tail): more warmup + longer time drops the reported
 * rme from ~2.5% to ~1.6% at ~1.5s/bench. Cross-session drift (thermal, load) is
 * larger than this and no timing can remove it — compare only within one run.
 */

import type { BenchOptions } from "vitest";

/** `bench:ci` sets this: CI runs benches only to prove they execute — real
 *  timings are recorded separately by `update-benchmarks.js`. */
const CI_SPEED_RUN = process.env.FAST_FS_HASH_BENCH_SMOKE === "1";

/** CI override: a 20 ms timed run (no separate warmup budget) — long enough to
 *  exercise each bench, short enough to keep the suite fast. `throws` makes a
 *  failing bench a hard error so CI actually gates on it. */
const CI_SPEED_RUN_OPTS: BenchOptions = {
  warmupTime: 0,
  warmupIterations: 1,
  time: 15,
  iterations: 1,
  throws: true,
};

/**
 * Resolve options for a `bench()` call: the tuning you pass is used verbatim for
 * real local runs. Under `bench:ci` the CI override is merged on top — it wins
 * on the timing/throws fields while any other caller options (setup, …) survive.
 */
export function getBenchOptions(options?: BenchOptions): BenchOptions {
  return CI_SPEED_RUN ? { ...options, ...CI_SPEED_RUN_OPTS } : { ...options };
}

/** Tuned timing for the I/O-bound cache benches (FileHashCache open/write, files-equal). */
export const IO_BENCH_OPTS: BenchOptions = getBenchOptions({
  warmupTime: 300,
  warmupIterations: 3,
  time: 1200,
  throws: true,
});
