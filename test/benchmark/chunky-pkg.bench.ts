import path from "node:path";
import { bench, describe } from "vitest";
import { CHUNKY_MODULE_COUNT } from "../setup-fixtures";
import { BENCH_ROOT, runVitest } from "./bench-helpers";

/**
 * Benchmark: large package (2 000 modules) — real vitest runs.
 *
 * Compares three scenarios with `isolate: true` (each test file = isolated worker):
 *
 * 1. **No plugin (raw source)** — every test file imports the full 2 000-module
 *    source tree.  Each isolated worker pays the cold-start cost of resolving
 *    and evaluating all 2 000 modules.
 *
 * 2. **Plugin, no cache** — the fuse plugin bundles chunky-pkg at startup
 *    (in-memory, no disk cache).  Workers import the single fused bundle.
 *
 * 3. **Plugin, hot cache** — the plugin serves chunky-pkg from a warm binary
 *    `.fuse` cache.  Workers import the cached bundle.
 *
 * Each scenario spawns a full `vitest run` process with its own config.
 * The bench function measures wall-clock time of the entire vitest run.
 *
 * Run with: npm run bench
 */

const BENCH_OPTIONS = { iterations: 3, warmupIterations: 0, time: 0, throws: true } as const;

describe(`vitest run — ${CHUNKY_MODULE_COUNT} modules, isolated workers`, () => {
  bench(
    "no plugin (raw source)",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.raw.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "plugin, no cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.no-cache.config.ts"));
    },
    BENCH_OPTIONS
  );

  bench(
    "plugin, hot cache",
    async () => {
      await runVitest(path.join(BENCH_ROOT, "benchmark", "vitest.hot-cache.config.ts"));
    },
    BENCH_OPTIONS
  );
});
