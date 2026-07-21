/**
 * Shared tinybench timing presets, tuned to keep run-to-run noise low without
 * making the suite slow. `IO_BENCH_OPTS` targets the ~ms-scale cache read/write
 * benches (few samples, long tail): more warmup + longer time drops the reported
 * rme from ~2.5% to ~1.6% at ~1.5s/bench. Cross-session drift (thermal, load) is
 * larger than this and no timing can remove it — compare only within one run.
 */

/** I/O-bound cache benches (FileHashCache open/write, files-equal). */
export const IO_BENCH_OPTS = { warmupTime: 300, warmupIterations: 3, time: 1200, throws: true } as const;
