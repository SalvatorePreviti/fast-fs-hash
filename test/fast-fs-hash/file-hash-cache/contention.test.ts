/**
 * Tests: two FileHashCache instances of one cache file in one process. A call waiting for the other's lock gives up
 * at its timeout or signal, goes on once the lock is released, and a finished call's signal never reaches the next.
 */

import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { FileHashCacheSession } from "fast-fs-hash";
import { FileHashCache } from "fast-fs-hash";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { setupCacheTestDir } from "./_fixture-utils";

const { TEST_DIR, FIXTURE_DIR, CACHE_DIR, cachePath: cp, fixtureFile: fx } = setupCacheTestDir("fhc-contention");
/** A symlink to CACHE_DIR: the same files under paths the in-process lock table keeps apart. */
const ALIAS_DIR = path.join(TEST_DIR, "cache-alias");

beforeAll(() => {
  writeFileSync(fx("a.txt"), "a\n");
  symlinkSync(CACHE_DIR, ALIAS_DIR);
});

function make(cachePath: string, lockTimeoutMs = -1): FileHashCache {
  return new FileHashCache({ cachePath, files: [fx("a.txt")], rootPath: FIXTURE_DIR, lockTimeoutMs });
}

type Waiting = "open" | "lock" | "overwrite" | "waitUnlocked";
const WAITING: readonly Waiting[] = ["open", "lock", "overwrite", "waitUnlocked"];

/** Run `call` on `cache`; `true` when it got the lock (or, for waitUnlocked, saw it free). */
async function got(call: Waiting, cache: FileHashCache, signal?: AbortSignal): Promise<boolean> {
  if (call === "overwrite") {
    return cache.overwrite({ signal });
  }
  if (call === "waitUnlocked") {
    return cache.waitUnlocked(cache.lockTimeoutMs, signal);
  }
  const s = call === "open" ? await cache.open(signal) : await cache.lock(signal);
  const ok = s.status !== "lockFailed";
  s.close();
  return ok;
}

/** A session holding the lock until `release()` (or, failing that, `safetyMs`); `held()` tells which came first. */
async function holdLock(cachePath: string, safetyMs = 400): Promise<{ release: () => void; held: () => boolean }> {
  const s: FileHashCacheSession = await make(cachePath).open();
  const timer = setTimeout(() => s.close(), safetyMs);
  return {
    release: () => {
      clearTimeout(timer);
      s.close();
    },
    held: () => !s.disposed,
  };
}

describe("waiting for another instance's lock", () => {
  // First in the file: no call has touched the lock table of this module instance yet.
  it("waitUnlocked() on a cache nothing has locked answers true", async () => {
    expect(await make(cp()).waitUnlocked()).toBe(true);
  });

  it("gives up at the lock timeout, before the holder lets go", async () => {
    const results: Record<string, boolean> = {};
    for (const call of WAITING) {
      for (const timeout of [0, 30]) {
        const path = cp();
        const holder = await holdLock(path);
        results[`${call} ${timeout}`] = await got(call, make(path, timeout));
        holder.release();
      }
    }
    expect(results).toEqual(
      Object.fromEntries(
        WAITING.flatMap((c) => [
          [`${c} 0`, false],
          [`${c} 30`, false],
        ]),
      ),
    );
  });

  it("goes on once the holder lets go within the timeout", async () => {
    const results: Record<string, boolean> = {};
    for (const call of WAITING) {
      for (const timeout of [-1, 2000]) {
        const path = cp();
        const holder = await holdLock(path);
        setTimeout(holder.release, 20);
        results[`${call} ${timeout}`] = await got(call, make(path, timeout));
      }
    }
    expect(results).toEqual(
      Object.fromEntries(
        WAITING.flatMap((c) => [
          [`${c} -1`, true],
          [`${c} 2000`, true],
        ]),
      ),
    );
  });

  it("waitUnlocked() that waited takes nothing: this cache and another lock the file afterwards", async () => {
    const path = cp();
    const holder = await holdLock(path);
    const waiter = make(path, 200);
    setTimeout(holder.release, 15);
    const free = await waiter.waitUnlocked();
    const other = await make(path, 200).open();
    const otherLocked = other.status !== "lockFailed";
    other.close();
    using mine = await waiter.open();
    expect([free, otherLocked, mine.status !== "lockFailed"]).toEqual([true, true, true]);
  });

  it("gives up when its signal aborts during the wait or before the call", async () => {
    const results: Record<string, boolean> = {};
    const arms = ["-1 during", "2000 during", "2000 before"];
    for (const call of WAITING) {
      for (const arm of arms) {
        const path = cp();
        const holder = await holdLock(path);
        const aborting = new AbortController();
        if (arm.endsWith("before")) {
          aborting.abort();
        } else {
          setTimeout(() => aborting.abort(), 15);
        }
        const ok = await got(call, make(path, Number.parseInt(arm, 10)), aborting.signal);
        results[`${call} ${arm}`] = ok || !holder.held(); // gave up while the lock was still held
        holder.release();
      }
    }
    expect(results).toEqual(Object.fromEntries(WAITING.flatMap((c) => arms.map((a) => [`${c} ${a}`, false]))));
  });

  it("a waiter the lock passes over keeps waiting for the next holder within its timeout", async () => {
    const path = cp();
    const first = await holdLock(path);
    const second = make(path).open();
    const third = make(path, 80).open();
    setTimeout(first.release, 15);
    const [won, lost] = [await second, await third];
    const statuses = [won.status === "lockFailed", lost.status];
    won.close();
    lost.close();
    expect(statuses).toEqual([false, "lockFailed"]);
  });

  it("a lock() that waited for the lock is still a lock-only session", async () => {
    const path = cp();
    const holder = await holdLock(path);
    setTimeout(holder.release, 15);
    using s = await make(path).lock();
    expect([s.lockOnly, s.status]).toEqual([true, "missing"]);
  });

  it("isLocked() is true while this instance or another holds the lock", async () => {
    const path = cp();
    const mine = make(path);
    const other = make(path);
    const seen = [mine.isLocked(), other.isLocked()];
    const s = await mine.open();
    seen.push(mine.isLocked(), other.isLocked());
    s.close();
    seen.push(mine.isLocked(), other.isLocked());
    expect(seen).toEqual([false, false, true, true, false, false]);
  });
});

describe("an open() or lock() that could not lock", () => {
  it("leaves the cache's own live session open and writable, and is not the active session", async () => {
    const results: Record<string, unknown> = {};
    for (const call of ["open", "lock"] as const) {
      const cache = make(cp(), 30);
      const live = await cache.open();
      const failed = call === "open" ? await cache.open() : await cache.lock();
      results[call] = {
        failed: failed.status,
        liveDisposed: live.disposed,
        active: cache.activeSession === live,
        written: await live.write(),
        busy: cache.busy,
      };
      failed.close();
    }
    const row = { failed: "lockFailed", liveDisposed: false, active: true, written: true, busy: false };
    expect(results).toEqual({ open: row, lock: row });
  });

  it("holds nothing when the file's lock is held elsewhere: another open goes on once it is free", async () => {
    const results: Record<string, unknown> = {};
    for (const call of ["open", "lock"] as const) {
      const file = cp();
      const holder = await make(file.replace(CACHE_DIR, ALIAS_DIR)).lock(); // the OS lock, under another spelling
      const cache = make(file, 0);
      // Passes this process's lock table, fails in the OS lock.
      const failed = call === "open" ? await cache.open() : await cache.lock();
      const seen = { status: failed.status, busy: cache.busy, active: cache.activeSession };
      setTimeout(() => holder.close(), 20);
      const next = await make(file, 2000).open(); // failed is still unclosed
      results[call] = [seen, next.status === "lockFailed"];
      next.close();
      failed.close();
    }
    const row = [{ status: "lockFailed", busy: false, active: null }, false];
    expect(results).toEqual({ open: row, lock: row });
  });

  it("closing it while the cache's overwrite runs leaves that overwrite holding the lock", async () => {
    const files = Array.from({ length: 200 }, (_, i) => fx(`many-${i}.txt`));
    for (const f of files) {
      writeFileSync(f, f);
    }
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR, lockTimeoutMs: 0 });
    const writing = cache.overwrite();
    const failed = await cache.open(); // the overwrite holds the lock: fails at once
    failed.close();
    const busy = cache.busy;
    expect([failed.status, busy, await writing]).toEqual(["lockFailed", true, true]);
  });
});

describe("a cache path changed while a call waits for the lock", () => {
  it("leaves the new file unknown: the waiting open() or overwrite() went to the old one", async () => {
    const results: Record<string, unknown> = {};
    for (const call of ["open", "overwrite", "lock"] as const) {
      const old = cp();
      await make(old).overwrite(); // the old file is up to date: an open of it would record that
      const holder = await holdLock(old);
      const cache = make(old);
      const waiting =
        call === "open"
          ? cache.open().then((s) => s.close())
          : call === "lock"
            ? cache.lock().then((s) => s.write()) // writes the old file through the lock it holds
            : cache.overwrite();
      cache.cachePath = cp();
      holder.release();
      await waiting;
      results[call] = { needsOpen: cache.needsOpen, checkCacheFile: cache.checkCacheFile() };
    }
    const unknown = { needsOpen: true, checkCacheFile: true };
    expect(results).toEqual({ open: unknown, overwrite: unknown, lock: unknown });
  });
});

describe("one cache holds one lock at a time", () => {
  it("an open waiting for the old file goes after the cache's own session on the new one", async () => {
    const a = cp();
    const b = cp();
    const holder = await holdLock(a);
    const cache = make(a);
    const first = cache.open(); // waits for the holder of a
    cache.cachePath = b;
    const onB = await cache.open(); // b is free
    holder.release();
    await new Promise((r) => setImmediate(r)); // the first open may wake now: it must wait for onB
    onB.close();
    const onA = await first;
    const other = await make(b, 0).open(); // b's lock went with onB
    const statuses = [onA.status === "lockFailed", other.status];
    other.close();
    onA.close();
    expect(statuses).toEqual([false, "missing"]);
  });

  it("a call waiting for the cache's own session on the old file is not held up by the next holder of that file", async () => {
    const a = cp();
    const b = cp();
    const cache = make(a, 2000);
    const mine = await cache.open();
    const otherOnA = make(a).open(); // waits for mine
    cache.cachePath = b;
    const next = cache.open(); // waits for mine, then takes b
    mine.close();
    const [o, n] = [await otherOnA, await next];
    const statuses = [o.status === "lockFailed", n.status];
    n.close();
    o.close();
    expect(statuses).toEqual([false, "missing"]);
  });
});

describe("a cache reusing the disk's list whose root or path changed while its open ran or waited", () => {
  it("adopts no list: the disk's names belong to the old root or file", async () => {
    const results: Record<string, unknown> = {};
    for (const change of ["root", "path"] as const) {
      const file = cp();
      await make(file).overwrite(); // the disk's list: a.txt under FIXTURE_DIR
      const holder = await holdLock(file);
      const reuse = new FileHashCache({ cachePath: file, rootPath: FIXTURE_DIR });
      const opening = reuse.open();
      if (change === "path") {
        reuse.cachePath = cp(); // while the open waits for the lock
      }
      holder.release();
      if (change === "root") {
        await Promise.resolve();
        reuse.rootPath = TEST_DIR; // while the open runs
      }
      (await opening).close();
      results[change] = reuse.files;
    }
    expect(results).toEqual({ root: null, path: null });
  });
});

describe("a write closed while it runs", () => {
  it("aborting its signal afterwards does not cancel the cache's next open", async () => {
    const cache = make(cp(), 5000);
    const s = await cache.open();
    const old = new AbortController();
    const writing = s.write({ signal: old.signal });
    s.close();
    const next = cache.open(); // waits in the OS lock while the closed write lets go of it
    old.abort(); // before the closed write settled: its listener is still attached
    await writing;
    using reopened = await next;
    expect(reopened.status).not.toBe("lockFailed");
  });
});

describe("a call's signal after the call ended", () => {
  it("aborting it does not cancel the next call of the same cache, even one waiting for the file's lock", async () => {
    const statuses: Record<string, string> = {};
    const steps = ["open", "lock", "overwrite", "waitUnlocked", "resolve", "write"] as const;
    for (const step of steps) {
      const file = cp();
      const cache = make(file, 5000);
      const old = new AbortController();
      const signal = old.signal;
      if (step === "open" || step === "lock") {
        (step === "open" ? await cache.open(signal) : await cache.lock(signal)).close();
      } else if (step === "overwrite") {
        await cache.overwrite({ signal });
      } else if (step === "waitUnlocked") {
        await cache.waitUnlocked(-1, signal);
      } else {
        const s = await cache.open();
        if (step === "resolve") {
          await s.resolve(signal);
          s.close();
        } else {
          await s.write({ signal });
        }
      }
      // The same file under another spelling: another lock-table entry, the same OS lock. The next open passes
      // this process's lock table and waits in the OS lock, where a cancel would end it.
      const holder = await make(file.replace(CACHE_DIR, ALIAS_DIR)).lock();
      const next = cache.open();
      old.abort();
      setTimeout(() => holder.close(), 30);
      const s = await next;
      statuses[step] = s.status;
      s.close();
    }
    for (const step of steps) {
      expect([step, statuses[step]]).not.toEqual([step, "lockFailed"]);
    }
  });
});
