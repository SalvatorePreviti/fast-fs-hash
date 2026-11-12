import { execFile } from "node:child_process";
import path from "node:path";

import type { BenchFnOptions } from "vite-plus/test";

export const BENCH_ROOT = path.resolve(import.meta.dirname);
const REPO_ROOT = path.resolve(BENCH_ROOT, "..", "..", "..");

/**
 * Spawn a full `vitest run` subprocess against the given config. Resolves on
 * exit code 0, rejects otherwise. Each call is one cold-start of the vitest
 * process — that's the cost we want to measure (per-worker import + parse +
 * evaluate of the package under test).
 */
export function runVitest(configPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--config", configPath],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, NODE_ENV: "test" },
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(`vitest run failed (${path.basename(configPath)}):\n${stderr || error.message}`));
        } else {
          resolve();
        }
      },
    );
    child.unref();
  });
}

/**
 * A warm-cache bench's options: one more untimed run of `configPath` before its warmup, so the on-disk cache is fully
 * populated and the FileHashCache's stat-only fast path is what gets timed, not a one-time disk write or fresh build.
 */
export function warmedBy(configPath: string): BenchFnOptions {
  return {
    async beforeAll(mode) {
      if (mode === "warmup") {
        await runVitest(configPath);
      }
    },
  };
}
