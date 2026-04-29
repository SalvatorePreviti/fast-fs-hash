import { execFile } from "node:child_process";
import path from "node:path";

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
      [path.join(REPO_ROOT, "node_modules", ".bin", "vitest"), "run", "--config", configPath],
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
      }
    );
    child.unref();
  });
}
