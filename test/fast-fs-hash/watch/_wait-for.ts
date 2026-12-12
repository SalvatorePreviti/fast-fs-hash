import { setTimeout as sleep } from "node:timers/promises";

/** Resolves once `predicate` holds, checked every 10 ms; rejects past `timeoutMs`. */
export async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timeout waiting for condition");
    }
    await sleep(10);
  }
}
