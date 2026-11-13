/**
 * Tests: a FileHashCache operation runs on the configuration it was called with. A setter used while an open,
 * resolve or write is in flight applies to the next operation; what the operation reports and records describes
 * what it did. A root change keeps every tracked file.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TEST_DIR = tmpRoot(import.meta.dirname, "fhc-in-flight");
const FIXTURE_DIR = path.join(TEST_DIR, "fixtures");
const CACHE_DIR = path.join(TEST_DIR, "cache");

let cacheCounter = 0;
function cp(): string {
  return path.join(CACHE_DIR, `c-${++cacheCounter}.cache`);
}

function fx(name: string): string {
  return path.join(FIXTURE_DIR, name);
}

beforeAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(path.join(FIXTURE_DIR, "sub", "sub"), { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(fx("a.txt"), "a\n");
  writeFileSync(fx("b.txt"), "bb\n");
  writeFileSync(fx("sub/a.txt"), "sub a, longer\n");
  writeFileSync(fx("sub/sub/a.txt"), "the deepest a, longest of all\n");
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("a setter used while an operation is in flight", () => {
  it("a version or fingerprint set during a write applies to the next open, not to what the write recorded", async () => {
    const results = [];
    for (const write of ["session", "overwrite"] as const) {
      for (const setter of ["version", "fingerprint"] as const) {
        const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR });
        let writing: Promise<boolean>;
        if (write === "session") {
          const s = await cache.open();
          writing = s.write();
        } else {
          writing = cache.overwrite();
        }
        if (setter === "version") {
          cache.version = 2;
        } else {
          cache.fingerprint = new Uint8Array(16).fill(1);
        }
        const written = await writing;
        const needsOpen = cache.needsOpen;
        using next = await cache.open();
        results.push({ write, setter, written, needsOpen, next: next.status });
      }
    }
    // A version mismatch reports staleVersion, a fingerprint mismatch stale (CacheStatus).
    const row = (write: string, setter: string, next: string) => ({
      write,
      setter,
      written: true,
      needsOpen: true,
      next,
    });
    expect(results).toEqual([
      row("session", "version", "staleVersion"),
      row("session", "fingerprint", "stale"),
      row("overwrite", "version", "staleVersion"),
      row("overwrite", "fingerprint", "stale"),
    ]);
  });

  it("resolve() hashes the files the session opened when the root changed after the open", async () => {
    const results = [];
    for (const when of ["before resolve", "during resolve"] as const) {
      const cache = new FileHashCache({ cachePath: cp(), files: [fx("sub/a.txt")], rootPath: FIXTURE_DIR });
      using s = await cache.open();
      let resolving = null;
      if (when === "during resolve") {
        resolving = s.resolve();
      }
      cache.rootPath = fx("sub");
      const entries = await (resolving ?? s.resolve());
      results.push({ when, entries: [...entries].map((e) => ({ path: e.path, size: e.size })) });
    }
    const entries = [{ path: fx("sub/a.txt"), size: "sub a, longer\n".length }];
    expect(results).toEqual([
      { when: "before resolve", entries },
      { when: "during resolve", entries },
    ]);
  });

  it("a lock-only or lockFailed session describes the files the cache had when it was asked for", async () => {
    const results = [];
    for (const kind of ["lock-only", "lockFailed"] as const) {
      const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR });
      const aborted = new AbortController();
      aborted.abort();
      using s = kind === "lock-only" ? await cache.lock() : await cache.open(aborted.signal);
      cache.files = [fx("a.txt"), fx("b.txt")];
      results.push({ kind, files: s.files, fileCount: s.fileCount });
    }
    expect(results).toEqual([
      { kind: "lock-only", files: [fx("a.txt")], fileCount: 1 },
      { kind: "lockFailed", files: [fx("a.txt")], fileCount: 1 },
    ]);
  });
});

describe("an open of a cache reusing the disk's list", () => {
  it("adopts the list though another setting changed while it ran", async () => {
    const cachePath = cp();
    {
      const seed = new FileHashCache({ cachePath, files: [fx("a.txt"), fx("b.txt")], rootPath: FIXTURE_DIR });
      using s = await seed.open();
      await s.write();
    }
    const reuse = new FileHashCache({ cachePath, rootPath: FIXTURE_DIR });
    const opening = reuse.open();
    reuse.lockTimeoutMs = 50;
    (await opening).close();
    expect([reuse.files, reuse.fileCount, reuse.lockTimeoutMs]).toEqual([[fx("a.txt"), fx("b.txt")], 2, 50]);
  });
});

describe("a root change keeps every tracked file", () => {
  it("in a cache whose list came from the disk", async () => {
    const cachePath = cp();
    {
      const seed = new FileHashCache({ cachePath, files: [fx("a.txt")], rootPath: FIXTURE_DIR });
      using s = await seed.open();
      await s.write();
    }
    const reuse = new FileHashCache({ cachePath, rootPath: FIXTURE_DIR });
    (await reuse.open()).close();
    const adopted = reuse.files;
    reuse.rootPath = TEST_DIR;
    using s = await reuse.open();
    expect([adopted, reuse.files, s.files]).toEqual([[fx("a.txt")], [fx("a.txt")], [fx("a.txt")]]);
  });

  it("through a cleared root, which is detected again from the tracked files", () => {
    const results = [];
    for (const cleared of [null, ""]) {
      const cache = new FileHashCache({ cachePath: cp(), files: [fx("sub/a.txt")], rootPath: FIXTURE_DIR });
      cache.rootPath = cleared;
      const detected = { rootPath: cache.rootPath, files: cache.files };
      cache.rootPath = FIXTURE_DIR;
      results.push([detected, cache.files]);
    }
    const row = [{ rootPath: fx("sub") + path.sep, files: [fx("sub/a.txt")] }, [fx("sub/a.txt")]];
    expect(results).toEqual([row, row]);
  });
});

describe("an open that could not lock changes nothing", () => {
  it("checkCacheFile() still answers from the last write", async () => {
    const cachePath = cp();
    const cache = new FileHashCache({ cachePath, files: [fx("a.txt")], rootPath: FIXTURE_DIR, lockTimeoutMs: 0 });
    {
      using s = await cache.open();
      await s.write();
    }
    const before = cache.checkCacheFile();
    const holder = new FileHashCache({ cachePath, files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    const held = await holder.lock();
    const failed = await cache.open();
    const status = failed.status;
    failed.close();
    held.close();
    expect([before, status, cache.checkCacheFile()]).toEqual([false, "lockFailed", false]);
  });
});
