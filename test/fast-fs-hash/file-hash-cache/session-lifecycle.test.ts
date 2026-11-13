/**
 * Tests: a FileHashCacheSession's life as its caller sees it: busy while it works, the calls it refuses, what closing
 * it does to the cache, and what its writes store.
 */

import { execFileSync, spawn } from "node:child_process";
import { rmSync, utimesSync, writeFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { FileHashCache } from "fast-fs-hash";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { cleanupChildren, lockInChild, releaseChild } from "./_child-lock-utils";
import { setupCacheTestDir } from "./_fixture-utils";

const { FIXTURE_DIR, cachePath: cp, fixtureFile: fx } = setupCacheTestDir("fhc-session-lifecycle");

setFlagsFromString("--expose-gc"); // a test worker cannot take it as an execArgv
const collect = runInNewContext("gc") as (options: { type: "major"; execution: "async" }) => Promise<void>;

let epoch = 1_700_000_000;
function touch(file: string): void {
  const t = new Date(++epoch * 1000);
  utimesSync(file, t, t);
}

beforeAll(() => {
  writeFileSync(fx("a.txt"), "a\n");
  writeFileSync(fx("b.txt"), "bb\n");
});

afterEach(() => {
  cleanupChildren();
});

function make(cachePath: string, extra?: { fingerprint?: Uint8Array | null; version?: number }): FileHashCache {
  return new FileHashCache({ cachePath, files: [fx("a.txt"), fx("b.txt")], rootPath: FIXTURE_DIR, ...extra });
}

async function written(cachePath: string, extra?: { fingerprint?: Uint8Array | null }): Promise<FileHashCache> {
  const cache = make(cachePath, extra);
  using s = await cache.open();
  expect(await s.write()).toBe(true);
  return cache;
}

async function statusOf(cache: FileHashCache): Promise<string> {
  using s = await cache.open();
  return s.status;
}

describe("a session's state", () => {
  it("is busy while resolve() or write() runs, and belongs to the cache that opened it", async () => {
    const cache = make(cp());
    const s = await cache.open();
    const seen = [s.busy, s.cache === cache, cache.activeSession === s];
    const resolving = s.resolve();
    seen.push(s.busy);
    await resolving;
    seen.push(s.busy);
    const writing = s.write();
    seen.push(s.busy);
    await writing;
    seen.push(s.busy, s.disposed, cache.activeSession === null);
    expect(seen).toEqual([false, true, true, true, false, true, false, true, true]);
  });

  it("refuses resolve() and write() while busy or once closed", async () => {
    const cache = make(cp());
    const s = await cache.open();
    const resolving = s.resolve();
    const busy = await Promise.allSettled([s.resolve(), s.write()]);
    await resolving;
    s.close();
    const closed = make(cp());
    const c = await closed.open();
    c.close();
    const after = await Promise.allSettled([c.resolve(), c.write()]);
    expect([...busy, ...after].map((r) => (r.status === "rejected" ? String(r.reason) : "fulfilled"))).toEqual([
      "Error: FileHashCacheSession: operation in progress",
      "Error: FileHashCacheSession: write already in progress",
      "Error: FileHashCacheSession: already closed",
      "Error: FileHashCacheSession: already closed",
    ]);
  });

  it("close() during resolve() makes resolve reject; a second close() changes nothing", async () => {
    const cache = make(cp());
    const s = await cache.open();
    const resolving = s.resolve();
    s.close();
    await expect(resolving).rejects.toThrow(/closed during resolve/);
    s.close();
    expect(s.disposed).toBe(true);
  });

  it("closing a session twice leaves a newer session of the same cache holding its lock", async () => {
    const path = cp();
    const cache = make(path);
    const first = await cache.open();
    first.close();
    const second = await cache.open();
    first.close();
    const locked = FileHashCache.isLocked(path);
    expect([locked, await second.write()]).toEqual([true, true]);
  });

  // A FIFO's open blocks until a writer opens it: the write is still hashing when close() runs, however fast it is.
  it.skipIf(process.platform === "win32")(
    "close() during write() cancels it: the write reports false and the file keeps what it had",
    async () => {
      const path = cp();
      const fifo = fx("close-during-write.fifo");
      rmSync(fifo, { force: true });
      execFileSync("mkfifo", [fifo]);
      const files = [fx("a.txt"), fifo];
      const cache = new FileHashCache({ cachePath: path, files, rootPath: FIXTURE_DIR });
      const s = await cache.open();
      const writing = s.write();
      s.close();
      const writer = spawn("sh", ["-c", ': > "$0"', fifo]); // blocks until the hash opens the FIFO, if it ever does
      const result = await writing;
      writer.kill();
      rmSync(fifo);
      const reader = make(path);
      expect([result, cache.needsOpen, await statusOf(reader)]).toEqual([false, true, "missing"]);
    },
  );

  it("a lock-only session is closed once its write ends", async () => {
    const cache = make(cp(), { version: 3 });
    const s = await cache.lock();
    const before = { diskVersion: s.diskVersion, disposed: s.disposed };
    expect([before, await s.write(), s.disposed, cache.busy]).toEqual([
      { diskVersion: 3, disposed: false },
      true,
      true,
      false,
    ]);
  });
});

describe("closing a session without writing", () => {
  it("marks every file for the next open when the session found changes", async () => {
    const cache = await written(cp());
    touch(fx("a.txt"));
    const s = await cache.open();
    const status = s.status;
    s.close();
    expect([status, cache.needsOpen]).toEqual(["statsDirty", true]);
  });

  it("leaves the cache clean when the session was upToDate or could not lock", async () => {
    const cache = await written(cp());
    const upToDate = await cache.open();
    const status = upToDate.status;
    upToDate.close();
    const clean = cache.needsOpen;
    const aborted = new AbortController();
    aborted.abort();
    const failed = await cache.open(aborted.signal);
    const failedStatus = failed.status;
    failed.close();
    expect([status, clean, failedStatus, cache.needsOpen]).toEqual(["upToDate", false, "lockFailed", false]);
  });
});

describe("a cache and its session both dropped without close()", () => {
  it.each(["open", "lock"] as const)("free the file's lock once they are collected (%s())", async (how) => {
    const file = cp(`dropped-${how}.fsh`);
    await openAndDrop(file, how);
    expect(FileHashCache.isLocked(file)).toBe(true);
    for (let i = 0; i < 20 && FileHashCache.isLocked(file); ++i) {
      await collect({ type: "major", execution: "async" });
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(FileHashCache.isLocked(file)).toBe(false);
    const next = new FileHashCache({ cachePath: file, files: [fx("a.txt")], rootPath: FIXTURE_DIR, lockTimeoutMs: 0 });
    using session = await next.open();
    expect(session.status).not.toBe("lockFailed");
  });
});

/** Opens a session of a cache nothing keeps. */
async function openAndDrop(file: string, how: "open" | "lock"): Promise<void> {
  await new FileHashCache({ cachePath: file, files: [fx("a.txt")], rootPath: FIXTURE_DIR })[how]();
}

describe("a lock-only session", () => {
  it("holds the file's lock, and closing it leaves a clean cache clean", async () => {
    const path = cp();
    const cache = await written(path);
    const s = await cache.lock();
    const locked = FileHashCache.isLocked(path);
    s.close();
    expect([locked, cache.needsOpen]).toEqual([true, false]);
  });

  it("writes the cache's configuration as it is at the write", async () => {
    const path = cp();
    const cache = make(path, { version: 1 });
    const s = await cache.lock();
    cache.version = 2;
    cache.fingerprint = new Uint8Array(16).fill(8);
    cache.files = [fx("a.txt")];
    expect(await s.write()).toBe(true);
    const reader = new FileHashCache({
      cachePath: path,
      files: [fx("a.txt")],
      rootPath: FIXTURE_DIR,
      version: 2,
      fingerprint: new Uint8Array(16).fill(8),
    });
    using r = await reader.open();
    expect([r.status, r.fileCount, cache.needsOpen]).toEqual(["upToDate", 1, false]);
  });

  it("is refused by an aborted signal, and works after an open an aborted signal refused", async () => {
    const cache = make(cp());
    const aborted = new AbortController();
    aborted.abort();
    const statuses: string[] = [];
    for (const call of [() => cache.lock(aborted.signal), () => cache.open(aborted.signal), () => cache.lock()]) {
      const s = await call();
      statuses.push(s.status);
      s.close();
    }
    expect(statuses).toEqual(["lockFailed", "lockFailed", "missing"]);
  });
});

describe("a cache with no root", () => {
  it("still locks its file while a session is open", async () => {
    const path = cp();
    const cache = new FileHashCache({ cachePath: path });
    const s = await cache.open();
    const locked = FileHashCache.isLocked(path);
    s.close();
    expect([locked, FileHashCache.isLocked(path)]).toEqual([true, false]);
  });
});

describe("configChanged", () => {
  it("turns true once the cache's version changes after the open", async () => {
    const cache = await written(cp());
    using s = await cache.open();
    const before = s.configChanged;
    cache.version = 9;
    expect([before, s.configChanged]).toEqual([false, true]);
  });
});

describe("what a write stores", () => {
  it("rejects a payload value that is not a finite number, leaving the session writable", async () => {
    const cache = make(cp());
    const s = await cache.open();
    const rejected: string[] = [];
    for (const slot of [0, 1, 2, 3] as const) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
        try {
          await s.write({ [`payloadValue${slot}`]: value });
        } catch (e) {
          rejected.push(`${slot} ${String(e)}`);
        }
      }
    }
    expect(rejected).toEqual(
      [0, 1, 2, 3].flatMap((slot) =>
        Array(2).fill(`${slot} TypeError: FileHashCacheSession.write: payloadValue${slot} must be a finite number`),
      ),
    );
    expect(await s.write()).toBe(true);
  });

  it("overwrite() stores the payload values given and zeros the ones it leaves out", async () => {
    const path = cp();
    const cache = make(path);
    const read = async () => {
      using s = await make(path).open();
      return [s.payloadValue0, s.payloadValue1, s.payloadValue2, s.payloadValue3];
    };
    await cache.overwrite({ payloadValue0: 1, payloadValue1: 2, payloadValue2: 3, payloadValue3: 4 });
    const all = await read();
    await cache.overwrite();
    const none = await read();
    await cache.overwrite({ payloadValue1: 5 });
    const second = await read();
    await cache.overwrite({ payloadValue0: 9 });
    expect([all, none, second, await read()]).toEqual([
      [1, 2, 3, 4],
      [0, 0, 0, 0],
      [0, 5, 0, 0],
      [9, 0, 0, 0],
    ]);
  });

  it("a session write or overwrite with no fingerprint clears the one on disk", async () => {
    const results: string[] = [];
    const fingerprint = new Uint8Array(16).fill(7);
    for (const how of ["session", "overwrite"] as const) {
      const path = cp();
      await written(path, { fingerprint });
      const cleared = make(path, { fingerprint });
      if (how === "session") {
        cleared.fingerprint = null;
        using s = await cleared.open();
        await s.write({ payloadValue0: 0.1 }); // stored beside the fingerprint: clearing one keeps the other
      } else {
        await cleared.overwrite();
        cleared.fingerprint = null;
        await cleared.overwrite({ payloadValue0: 0.1 });
      }
      using reread = await make(path).open();
      results.push(`${reread.status} ${reread.payloadValue0}`);
    }
    expect(results).toEqual(["upToDate 0.1", "upToDate 0.1"]);
  });

  it("an overwrite with a fingerprint leaves needsOpen false", async () => {
    const cache = make(cp(), { fingerprint: new Uint8Array(16).fill(2) });
    expect([await cache.overwrite(), cache.needsOpen]).toEqual([true, false]);
  });

  it("resolve() of a cache reusing the disk's list re-checks every file on it", async () => {
    const path = cp();
    writeFileSync(fx("grows.txt"), "g\n");
    const seed = new FileHashCache({ cachePath: path, files: [fx("a.txt"), fx("grows.txt")], rootPath: FIXTURE_DIR });
    {
      using s = await seed.open();
      await s.write();
    }
    writeFileSync(fx("grows.txt"), "grown longer\n");
    const reuse = new FileHashCache({ cachePath: path, rootPath: FIXTURE_DIR });
    using s = await reuse.open();
    const entries = await s.resolve();
    const fresh = new FileHashCache({ cachePath: cp(), files: [fx("a.txt"), fx("grows.txt")], rootPath: FIXTURE_DIR });
    using f = await fresh.open();
    const truth = await f.resolve();
    expect([s.status, [...entries].map((e) => [e.path, e.contentHashHex])]).toEqual([
      "changed",
      [...truth].map((e) => [e.path, e.contentHashHex]),
    ]);
  });

  it("an invalidateAll() during an overwrite that started with some files invalidated keeps every file for the next open", async () => {
    const cache = await written(cp());
    cache.invalidate([fx("a.txt")]);
    const overwriting = cache.overwrite();
    cache.invalidateAll();
    expect([await overwriting, cache.needsOpen]).toEqual([true, true]);
  });

  it("the next open tracks a list set between opens", async () => {
    const path = cp();
    const cache = new FileHashCache({ cachePath: path, files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    {
      using s = await cache.open();
      await s.write();
    }
    cache.files = [fx("a.txt"), fx("b.txt")];
    using s = await cache.open();
    const entries = await s.resolve();
    expect([s.fileCount, [...entries].map((e) => e.size)]).toEqual([2, [2, 3]]);
  });
});

describe("a lock timeout changed between calls", () => {
  it("applies to the next open(), lock() and overwrite()", async () => {
    const path = cp();
    const files = [fx("a.txt"), fx("b.txt")];
    const opener = make(path);
    const locker = make(path);
    for (const cache of [opener, locker]) {
      cache.lockTimeoutMs = 3000;
    }
    const first = await lockInChild(path, files, FIXTURE_DIR);
    setTimeout(() => void releaseChild(first.child), 30);
    const results: boolean[] = [];
    for (const cache of [opener, locker]) {
      const s = await cache.open(); // waits in the OS lock until the child lets go
      results.push(s.status === "lockFailed");
      s.close();
    }
    const second = await lockInChild(path, files, FIXTURE_DIR);
    // Let go soon: a call still using the old 3000 ms would get the lock then, instead of failing at once.
    const releasing = new Promise<void>((resolve) => {
      setTimeout(() => void releaseChild(second.child).then(resolve), 150);
    });
    opener.lockTimeoutMs = 0;
    locker.lockTimeoutMs = 0;
    for (const call of [() => opener.open(), () => locker.lock()]) {
      const s = await call();
      results.push(s.status === "lockFailed");
      s.close(); // a lockFailed session holds this process's lock-table entry until closed
    }
    results.push(await opener.overwrite());
    await releasing;
    expect(results).toEqual([false, false, true, true, false]);
  });
});
