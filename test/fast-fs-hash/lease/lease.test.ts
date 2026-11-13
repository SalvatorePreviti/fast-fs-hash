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

/** Claims `key` for a minute as soon as its current lease expires; the claim's token. */
async function claimOnceFree(key: string): Promise<number> {
  for (;;) {
    const token = tryLease(key, 60_000);
    if (token) {
      return token;
    }
    await new Promise(setImmediate);
  }
}

describe("tryLease", () => {
  it("grants the first claim and refuses the rest within the interval", () => {
    const k = uniq();
    expect(tryLease(k, 60_000)).toBeGreaterThan(0);
    expect(tryLease(k, 60_000)).toBe(0);
    expect(tryLease(k, 60_000)).toBe(0);
  });

  it("grants again once the interval has elapsed", async () => {
    const k = uniq();
    expect(tryLease(k, 15)).toBeGreaterThan(0);
    expect(tryLease(k, 15)).toBe(0);
    await new Promise((r) => setTimeout(r, 35));
    expect(tryLease(k, 15)).toBeGreaterThan(0);
  });

  it("holds a claim of Infinity, or of any value past the clock's range", () => {
    const held: Record<string, number[]> = {};
    for (const ttl of [Number.POSITIVE_INFINITY, 1e300, 2e13]) {
      const k = uniq();
      held[String(ttl)] = [Math.sign(tryLease(k, ttl)), tryLease(k, ttl)];
    }
    expect(held).toEqual({ Infinity: [1, 0], "1e+300": [1, 0], "20000000000000": [1, 0] });
  });

  it("keeps distinct keys independent", () => {
    const a = uniq();
    const b = uniq();
    expect(tryLease(a, 60_000)).toBeGreaterThan(0);
    expect(tryLease(b, 60_000)).toBeGreaterThan(0);
    expect(tryLease(a, 60_000)).toBe(0);
  });

  it("releases a claim so the next caller retries immediately", () => {
    const k = uniq();
    const token = tryLease(k, 60_000);
    expect([token > 0, tryLease(k, 60_000)]).toEqual([true, 0]);
    releaseLease(k, token);
    expect(tryLease(k, 60_000)).toBeGreaterThan(0);
  });

  it("leaves the next holder's lease when a holder whose lease expired releases it", async () => {
    const k = uniq();
    const first = tryLease(k, 1);
    const second = await claimOnceFree(k);
    releaseLease(k, first);
    expect([Boolean(first), tryLease(k, 60_000)]).toEqual([true, 0]);
    releaseLease(k, second);
    expect(tryLease(k, 60_000)).toBeGreaterThan(0);
  });

  it("records nothing for a non-positive or NaN interval", () => {
    // Asserted per key rather than via `leaseCount()`: the registry is shared
    // across vitest's threads pool, so a sibling test file moves a global count
    // between two reads. "Nothing recorded" means a real claim still wins.
    for (const ttl of [0, -5, Number.NaN]) {
      const k = uniq();
      expect(tryLease(k, ttl)).toBeGreaterThan(0);
      expect(tryLease(k, 60_000)).toBeGreaterThan(0);
    }
  });

  it("grants a non-positive interval while the key is held, leaving the holder's lease", () => {
    const k = uniq();
    const holder = tryLease(k, 60_000);
    const zero = tryLease(k, 0);
    releaseLease(k, zero);
    expect([holder > 0, zero > 0, tryLease(k, 60_000)]).toEqual([true, true, 0]);
  });

  it("does not overflow on an absurd interval", () => {
    const k = uniq();
    expect(tryLease(k, Number.MAX_VALUE)).toBeGreaterThan(0);
    expect(tryLease(k, Number.MAX_VALUE)).toBe(0); // a token would mean the ns math wrapped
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
    expect(tryLease(k, 60_000)).toBeGreaterThan(0); // key was freed
  });

  it("leaves the next holder's lease when work that outlived its interval rejects", async () => {
    const k = uniq();
    let fail!: () => void;
    const failed = new Promise<void>((r) => {
      fail = r;
    });
    const run = withLease(k, 1, async () => {
      await failed;
      throw new Error("late failure");
    });
    await claimOnceFree(k);
    fail();
    await expect(run).rejects.toThrow("late failure");
    expect(tryLease(k, 60_000)).toBe(0);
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
  function claimInWorkers(key: string, count: number): Promise<number[]> {
    const src = `
      import { parentPort, workerData } from "node:worker_threads";
      const { tryLease } = await import(${JSON.stringify(PKG)});
      parentPort.postMessage(tryLease(workerData.key, 60000));
    `;
    return Promise.all(
      Array.from(
        { length: count },
        () =>
          new Promise<number>((resolve, reject) => {
            const w = new Worker(src, { eval: true, workerData: { key } });
            let got: number | undefined;
            w.on("message", (m: number) => {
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
    expect(tryLease(key, 60_000)).toBeGreaterThan(0);
    expect(await claimInWorkers(key, 2)).toEqual([0, 0]);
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
    expect(tryLease(live, 60_000)).toBe(0); // survived the sweep
  });
});
