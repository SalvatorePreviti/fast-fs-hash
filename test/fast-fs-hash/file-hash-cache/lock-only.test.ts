/**
 * Tests: cache.lock() — acquire the OS lock without reading or parsing the
 * cache file. The returned session has status "missing" on success (no data
 * read) or "lockFailed" on lock failure. Optionally, the caller can promote
 * the lock-only session to a full write via session.write().
 */

import { existsSync, statSync, writeFileSync } from "node:fs";

import { FileHashCache } from "fast-fs-hash";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { childAlive, cleanupChildren, killChild, lockInChild } from "./_child-lock-utils";
import { setupCacheTestDir } from "./_fixture-utils";

const { FIXTURE_DIR, cachePath, fixtureFile } = setupCacheTestDir("fhc-lock-only");

beforeAll(() => {
  writeFileSync(fixtureFile("a.txt"), "alpha\n");
  writeFileSync(fixtureFile("b.txt"), "beta\n");
  writeFileSync(fixtureFile("c.txt"), "gamma\n");
});

afterEach(cleanupChildren);

describe("cache.lock() basics", () => {
  it("acquires the lock and returns a session with status 'missing' (no data read)", async () => {
    const cp = cachePath("basic");
    const cache = new FileHashCache({ cachePath: cp, files: [fixtureFile("a.txt")], rootPath: FIXTURE_DIR });
    using session = await cache.lock();
    expect(session.status).toBe("missing");
    expect(session.lockOnly).toBe(true);
    expect(session.needsWrite).toBe(false);
  });

  it("creates the cache file (0 bytes) if it did not exist", async () => {
    const cp = cachePath("creates-file");
    expect(existsSync(cp)).toBe(false);
    const cache = new FileHashCache({ cachePath: cp, files: [fixtureFile("a.txt")], rootPath: FIXTURE_DIR });
    {
      using _session = await cache.lock();
    }
    expect(existsSync(cp)).toBe(true);
    expect(statSync(cp).size).toBe(0);
  });

  it("releases the lock when the session is disposed", async () => {
    const cp = cachePath("release");
    const cache = new FileHashCache({ cachePath: cp, files: [fixtureFile("a.txt")], rootPath: FIXTURE_DIR });
    {
      using s1 = await cache.lock();
      expect(s1.status).toBe("missing");
    }
    // Re-acquire after dispose should succeed immediately.
    {
      using s2 = await cache.lock();
      expect(s2.status).toBe("missing");
    }
  });

  it("does not require files to be configured", async () => {
    // Lock-only does not need a file list — locking is independent of cache data.
    const cp = cachePath("no-files");
    const cache = new FileHashCache({ cachePath: cp, rootPath: FIXTURE_DIR });
    using session = await cache.lock();
    expect(session.status).toBe("missing");
  });

  it("data accessors return empty defaults (don't throw)", async () => {
    const cp = cachePath("data-accessors");
    const files = [fixtureFile("a.txt"), fixtureFile("b.txt")];
    const cache = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURE_DIR });
    using session = await cache.lock();
    expect(session.compressedPayloads).toEqual([]);
    expect(session.uncompressedPayloads).toEqual([]);
    expect(session.payloadValue0).toBe(0);
    expect(session.payloadValue1).toBe(0);
    expect(session.payloadValue2).toBe(0);
    expect(session.payloadValue3).toBe(0);
  });

  it("resolve() throws on a lock-only session", async () => {
    const cp = cachePath("resolve-throws");
    const cache = new FileHashCache({ cachePath: cp, files: [fixtureFile("a.txt")], rootPath: FIXTURE_DIR });
    using session = await cache.lock();
    await expect(session.resolve()).rejects.toThrow(/lock-only/);
  });
});

describe("cache.lock() cross-process mutual exclusion", () => {
  it("returns lockFailed when another process holds the lock (lockTimeoutMs=0)", async () => {
    const cp = cachePath("xprocess-nonblk");
    const files = [fixtureFile("a.txt")];
    const { child, acquired } = await lockInChild(cp, files, FIXTURE_DIR);
    try {
      expect(acquired).toBe(true);
      // Guard: a timeout=0 lock() must fail only while the holder is alive. If the
      // child exited, its lock was released by the OS — environmental, not a bug.
      expect(childAlive(child)).toBe(true);
      using session = await new FileHashCache({
        cachePath: cp,
        rootPath: FIXTURE_DIR,
        lockTimeoutMs: 0,
      }).lock();
      expect(session.status).toBe("lockFailed");
    } finally {
      await killChild(child);
    }
  }, 30_000);

  it("blocks a concurrent regular open() until released", async () => {
    const cp = cachePath("xprocess-block");
    const files = [fixtureFile("a.txt")];
    const lockHolder = new FileHashCache({ cachePath: cp, rootPath: FIXTURE_DIR });
    using lockSession = await lockHolder.lock();
    expect(lockSession.status).toBe("missing");

    // Concurrent open() in same isolate (different cache instance) blocks on
    // the JS path mutex AND the OS lock. Since both are held, expect lockFailed
    // with a 0 timeout.
    using openSession = await new FileHashCache({
      cachePath: cp,
      files,
      rootPath: FIXTURE_DIR,
      lockTimeoutMs: 0,
    }).open();
    expect(openSession.status).toBe("lockFailed");
  });
});

describe("cache.lock() promote-to-write", () => {
  it("session.write() on a lock-only session writes a fresh cache", async () => {
    const cp = cachePath("promote-write");
    const files = [fixtureFile("a.txt"), fixtureFile("b.txt")];
    const cache = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURE_DIR });

    {
      using session = await cache.lock();
      expect(session.status).toBe("missing");
      const ok = await session.write({ payloadValue0: 1.5, payloadValue1: 2.5 });
      expect(ok).toBe(true);
    }

    // File on disk is now a valid cache.
    expect(statSync(cp).size).toBeGreaterThan(0);

    // A subsequent regular open() sees a fully-formed cache.
    {
      const verifyCache = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURE_DIR });
      using s = await verifyCache.open();
      expect(s.status).toBe("upToDate");
      expect(s.payloadValue0).toBe(1.5);
      expect(s.payloadValue1).toBe(2.5);
    }
  });

  it("session.write() on a lock-only session preserves the lock through the write (no re-acquire)", async () => {
    const cp = cachePath("promote-no-race");
    const files = [fixtureFile("a.txt")];
    const cache = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURE_DIR });

    using session = await cache.lock();
    expect(session.status).toBe("missing");

    // While we hold the lock, a concurrent attempt with timeout=0 should fail.
    const contender = await new FileHashCache({
      cachePath: cp,
      files,
      rootPath: FIXTURE_DIR,
      lockTimeoutMs: 0,
    }).open();
    expect(contender.status).toBe("lockFailed");
    contender.close();

    const ok = await session.write({ payloadValue0: 42 });
    expect(ok).toBe(true);
  });

  it("session.write() on a lock-only session without files throws AND releases the lock", async () => {
    const cp = cachePath("promote-no-files");
    const cache = new FileHashCache({ cachePath: cp, rootPath: FIXTURE_DIR });
    {
      using session = await cache.lock();
      // write() throws before the C++ write consumes the held fd; the finally
      // must still close it, otherwise the OS lock leaks (regression guard).
      await expect(session.write()).rejects.toThrow(/files must be set/);
    }
    // Lock must be free now — a non-blocking re-acquire succeeds, not lockFailed.
    using again = await new FileHashCache({ cachePath: cp, rootPath: FIXTURE_DIR, lockTimeoutMs: 0 }).lock();
    expect(again.status).toBe("missing");
  });

  it("close() on a lock-only session releases without writing", async () => {
    const cp = cachePath("close-no-write");
    const cache = new FileHashCache({ cachePath: cp, files: [fixtureFile("a.txt")], rootPath: FIXTURE_DIR });
    {
      using _session = await cache.lock();
    }
    // File exists but is empty (0 bytes — never written).
    expect(existsSync(cp)).toBe(true);
    expect(statSync(cp).size).toBe(0);
  });

  it("session.write() can be called only once", async () => {
    const cp = cachePath("write-once");
    const files = [fixtureFile("a.txt")];
    const cache = new FileHashCache({ cachePath: cp, files, rootPath: FIXTURE_DIR });
    using session = await cache.lock();
    const ok = await session.write();
    expect(ok).toBe(true);
    await expect(session.write()).rejects.toThrow();
  });
});
