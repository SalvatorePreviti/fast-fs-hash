import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { ResolvedConfig } from "vite";

export const BENCH_ROOT = path.resolve(import.meta.dirname, "..");
export const CACHE_DIR = path.join(BENCH_ROOT, "node_modules", ".cache", "vite-fuse");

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

const WORKER_SCRIPT = path.join(import.meta.dirname, "worker-import.mjs");

export function cleanCache(): void {
  rmSync(CACHE_DIR, { recursive: true, force: true });
}

/**
 * Imports a module inside an isolated Worker thread.
 * Each worker has its own module cache, so this simulates the cold-start
 * cost that occurs in Vitest's fork/thread pool (each test file starts fresh).
 *
 * Errors inside the worker are captured and re-thrown in the parent thread.
 * This is important because `vitest bench` silently swallows errors thrown
 * inside bench functions — without this you just get NaN results with no
 * indication of what went wrong.
 */
export function importInWorker(filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER_SCRIPT, { workerData: filePath });
    let workerError: string | undefined;
    w.on("message", (msg) => {
      if (msg?.error) {
        workerError = msg.error;
      }
    });
    w.on("error", reject);
    w.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(workerError ?? `Worker exited with code ${code} for ${filePath}`));
      }
    });
  });
}

export function fakeResolved(root: string): ResolvedConfig {
  return {
    root,
    command: "build",
    mode: "development",
    build: { watch: null },
    resolve: { conditions: [], extensions: [".js", ".ts", ".json"], mainFields: ["module", "main"], alias: [] },
    define: {},
    json: { namedExports: true, stringify: false },
    logger: {
      info() {},
      warn() {},
      error() {},
      hasWarned: false,
      hasErrorLogged: () => false,
      warnOnce() {},
      clearScreen() {},
    },
  } as unknown as ResolvedConfig;
}
