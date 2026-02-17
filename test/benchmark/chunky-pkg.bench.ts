import path from "node:path";
import { bench, describe } from "vitest";
import { BENCH_BUNDLE_DIR, BENCH_RAW_DIR, CHUNKY_MODULE_COUNT } from "../setup-fixtures";
import { importInWorker } from "./bench-helpers";

/**
 * Benchmark: isolated test files each importing a large package (2000 modules).
 *
 * Each test file runs in its own Worker thread with a fresh module cache,
 * simulating Vitest's `--pool forks/threads` isolation. This shows the real
 * per-file cold-start cost and is the most realistic benchmark of the plugin's
 * value — each worker must independently resolve the full module graph.
 *
 * Run with: npm run bench
 */

const ISOLATED_FILE_COUNT = 20;

describe(`${ISOLATED_FILE_COUNT} isolated test files × ${CHUNKY_MODULE_COUNT} modules (worker per file)`, () => {
  bench(
    "pre-bundled (isolated workers)",
    async () => {
      for (let i = 0, len = ISOLATED_FILE_COUNT; i < len; ++i) {
        await importInWorker(path.join(BENCH_BUNDLE_DIR, `test_${i}.mjs`));
      }
    },
    { iterations: 3, warmupIterations: 0, time: 0 }
  );

  bench(
    "raw source (isolated workers)",
    async () => {
      for (let i = 0, len = ISOLATED_FILE_COUNT; i < len; ++i) {
        await importInWorker(path.join(BENCH_RAW_DIR, `test_${i}.mjs`));
      }
    },
    { iterations: 3, warmupIterations: 0, time: 0 }
  );
});
