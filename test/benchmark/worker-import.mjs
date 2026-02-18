import { parentPort, workerData } from "node:worker_threads";

try {
  await import(workerData);
} catch (error) {
  // Send the error message back so the parent can report it.
  parentPort?.postMessage({ error: String(error?.stack ?? error) });
  process.exitCode = 1;
}
