import { execFile } from "node:child_process";
import path from "node:path";

export const BENCH_ROOT = path.resolve(import.meta.dirname, "..");

const PROJECT_ROOT = path.resolve(BENCH_ROOT, "..");

/**
 * Spawns a full `vitest run` process with the given config file.
 * Resolves when the process exits with code 0, rejects otherwise.
 */
export function runVitest(configPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [path.join(PROJECT_ROOT, "node_modules", ".bin", "vitest"), "run", "--config", configPath],
      { cwd: PROJECT_ROOT, env: { ...process.env, NODE_ENV: "test" }, maxBuffer: 32 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(`vitest run failed (config: ${path.basename(configPath)}):\n${stderr || error.message}`));
        } else {
          resolve();
        }
      }
    );
    child.unref();
  });
}
