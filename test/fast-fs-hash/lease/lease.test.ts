/**
 * Process-global tryLease gate.
 *
 * The contract: exactly one caller wins per interval, the claim lands before the
 * work runs (so concurrent callers can't both win), a failed run releases its
 * claim, and the table stays bounded no matter how many distinct keys arrive.
 *
 * One file on purpose: keys are unique per test rather than cleared between them, and the
 * destructive size-bound tests run last. Those must fill the table past its cap to prove the
 * bound, which evicts every live claim in the process — hence the `forks` pool for this project,
 * so the collateral stops at this file's own process (see vitest.config.ts).
 */

import { Worker } from "node:worker_threads";

import { clearLeases, releaseLease, tryLease, withLease } from "fast-fs-hash";
// Not a public export — see its @internal note.
import { leaseCount } from "fast-fs-hash/lease";
import { describe, expect, it } from "vite-plus/test";

let n = 0;
const uniq = (): string => `test-key-${process.pid}-${Date.now()}-${++n}`;

describe("tryLease", () => {
  it("grants the first claim and refuses the rest within the interval", () => {
    const k = uniq();
    expect(tryLease(k, 60_000)).toBe(true);
    expect(tryLease(k, 60_000)).toBe(false);
    expect(tryLease(k, 60_000)).toBe(false);
  });

  it("grants again once the interval has elapsed", async () => {
    const k = uniq();
    expect(tryLease(k, 15)).toBe(true);
    expect(tryLease(k, 15)).toBe(false);
    await new Promise((r) => setTimeout(r, 35));
    expect(tryLease(k, 15)).toBe(true);
  });

  it("keeps distinct keys independent", () => {
    const a = uniq();
    const b = uniq();
    expect(tryLease(a, 60_000)).toBe(true);
    expect(tryLease(b, 60_000)).toBe(true);
    expect(tryLease(a, 60_000)).toBe(false);
  });

  it("releases a claim so the next caller retries immediately", () => {
    const k = uniq();
    expect(tryLease(k, 60_000)).toBe(true);
    expect(tryLease(k, 60_000)).toBe(false);
    releaseLease(k);
    expect(tryLease(k, 60_000)).toBe(true);
  });

  it("records nothing for a non-positive or NaN interval", () => {
    // Asserted per key rather than via `leaseCount()`: the registry is shared
    // across vitest's threads pool, so a sibling test file moves a global count
    // between two reads. "Nothing recorded" means a real claim still wins.
    for (const ttl of [0, -5, Number.NaN]) {
      const k = uniq();
      expect(tryLease(k, ttl)).toBe(true);
      expect(tryLease(k, 60_000)).toBe(true);
    }
  });

  it("does not overflow on an absurd interval", () => {
    const k = uniq();
    expect(tryLease(k, Number.MAX_VALUE)).toBe(true);
    expect(tryLease(k, Number.MAX_VALUE)).toBe(false); // true would mean the ns math wrapped
  });

  it("rejects a non-string key", () => {
    expect(() => tryLease(123 as unknown as string, 1000)).toThrow();
  });
});

describe("withLease", () => {
  it("runs the work once and returns its value, then skips", async () => {
    const k = uniq();
    let runs = 0;
    const work = async (): Promise<string> => {
      runs++;
      return "done";
    };
    expect(await withLease(k, 60_000, work)).toBe("done");
    expect(await withLease(k, 60_000, work)).toBeUndefined();
    expect(runs).toBe(1);
  });

  it("does not start a second run for a concurrent caller", async () => {
    const k = uniq();
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const work = async (): Promise<number> => {
      runs++;
      await gate;
      return runs;
    };
    // Both start before either finishes — the claim must serialize them.
    const a = withLease(k, 60_000, work);
    const b = withLease(k, 60_000, work);
    release();
    expect(await a).toBe(1);
    expect(await b).toBeUndefined();
    expect(runs).toBe(1);
  });

  it("releases the claim when the work rejects, so it can be retried", async () => {
    const k = uniq();
    let runs = 0;
    const boom = async (): Promise<never> => {
      runs++;
      throw new Error("boom");
    };
    await expect(withLease(k, 60_000, boom)).rejects.toThrow("boom");
    // Not stuck behind the interval — the failed run freed the key.
    await expect(withLease(k, 60_000, boom)).rejects.toThrow("boom");
    expect(runs).toBe(2);
  });

  it("releases the claim when the work throws synchronously", async () => {
    const k = uniq();
    const boom = (): never => {
      throw new Error("sync boom");
    };
    await expect(withLease(k, 60_000, boom)).rejects.toThrow("sync boom");
    expect(tryLease(k, 60_000)).toBe(true); // key was freed
  });

  it("does not make a loser wait for the run, nor see its rejection", async () => {
    // Losing means "someone else owns this", not "the work is done". A loser in
    // another worker_thread could never be told either, so no loser is.
    const k = uniq();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let finished = false;
    const work = async (): Promise<never> => {
      await gate;
      finished = true;
      throw new Error("owner failure");
    };
    const a = withLease(k, 60_000, work);
    const b = withLease(k, 60_000, work);

    expect(await b).toBeUndefined(); // resolved before the owner even ran
    expect(finished).toBe(false);

    release();
    await expect(a).rejects.toThrow("owner failure");
  });
});

// The reason the registry lives in C++ rather than a JS Map. If it ever
// regresses to per-isolate state, both of these flip.
describe("sharing across worker_threads", () => {
  const PKG = new URL("../../../packages/fast-fs-hash/dist/index.mjs", import.meta.url).href;

  /** Claim `key` from `count` worker threads; resolve with each worker's verdict. */
  function claimInWorkers(key: string, count: number): Promise<boolean[]> {
    const src = `
      import { parentPort, workerData } from "node:worker_threads";
      const { tryLease } = await import(${JSON.stringify(PKG)});
      parentPort.postMessage(tryLease(workerData.key, 60000));
    `;
    return Promise.all(
      Array.from(
        { length: count },
        () =>
          new Promise<boolean>((resolve, reject) => {
            const w = new Worker(src, { eval: true, workerData: { key } });
            let got: boolean | undefined;
            w.on("message", (m: boolean) => {
              got = m;
            });
            w.on("error", reject);
            w.on("exit", () => (got === undefined ? reject(new Error("worker sent nothing")) : resolve(got)));
          }),
      ),
    );
  }

  it("grants the claim to exactly one worker", async () => {
    const verdicts = await claimInWorkers(uniq(), 4);
    expect(verdicts).toHaveLength(4);
    expect(verdicts.filter(Boolean)).toHaveLength(1);
  }, 30_000);

  it("refuses a worker for a key the main thread already claimed", async () => {
    const key = uniq();
    expect(tryLease(key, 60_000)).toBe(true);
    expect(await claimInWorkers(key, 2)).toEqual([false, false]);
  }, 30_000);
});

// Last: these clear and then fill the shared table, so they must not run
// before anything above that holds a claim.
describe("size bound", () => {
  it("stays bounded well past the hard limit with long-lived keys", () => {
    clearLeases();
    for (let i = 0; i < 20_000; i++) {
      tryLease(`bound-${process.pid}-${i}`, 60_000);
    }
    const size = leaseCount();
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(4096);
  });

  it("reclaims expired keys instead of evicting live ones", async () => {
    clearLeases();
    for (let i = 0; i < 2000; i++) {
      tryLease(`expiring-${process.pid}-${i}`, 1);
    }
    await new Promise((r) => setTimeout(r, 20));
    const live = uniq();
    tryLease(live, 60_000); // triggers a sweep; the expired 2000 should go
    expect(leaseCount()).toBeLessThan(2000);
    expect(tryLease(live, 60_000)).toBe(false); // survived the sweep
  });
});
