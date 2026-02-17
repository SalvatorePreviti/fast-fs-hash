import { rmSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { ResolvedConfig } from "vite";

export const BENCH_ROOT = path.resolve(import.meta.dirname, "..");
export const CACHE_DIR = path.join(BENCH_ROOT, "node_modules", ".cache", "vite-pre-bundle");

const WORKER_SCRIPT = path.join(import.meta.dirname, "worker-import.mjs");

export function cleanCache(): void {
  rmSync(CACHE_DIR, { recursive: true, force: true });
}

/**
 * Imports a module inside an isolated Worker thread.
 * Each worker has its own module cache, so this simulates the cold-start
 * cost that occurs in Vitest's fork/thread pool (each test file starts fresh).
 */
export function importInWorker(filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER_SCRIPT, { workerData: filePath });
    w.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Worker exited with code ${code}`))));
    w.on("error", reject);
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
