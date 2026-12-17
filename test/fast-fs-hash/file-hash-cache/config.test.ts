/**
 * Tests: FileHashCache configuration as callers see it: what each setter stores, what `configure()` applies, and
 * when `needsOpen` turns true.
 */

import { statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { digestBuffer, FileHashCache } from "fast-fs-hash";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { setupCacheTestDir } from "./_fixture-utils";

const { FIXTURE_DIR, cachePath: cp, fixtureFile: fx } = setupCacheTestDir("fhc-config");

beforeAll(() => {
  writeFileSync(fx("a.txt"), "a\n");
  writeFileSync(fx("b.txt"), "bb\n");
});

/** A cache written once, so `needsOpen` starts false. */
async function writtenCache(fingerprint: Uint8Array | null = null): Promise<FileHashCache> {
  const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR, fingerprint });
  using s = await cache.open();
  expect(await s.write()).toBe(true);
  expect(cache.needsOpen).toBe(false);
  return cache;
}

describe("needsOpen", () => {
  it("is true before the first open, and false once a write recorded the configuration", async () => {
    const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    expect(cache.needsOpen).toBe(true);
    using s = await cache.open();
    expect(await s.write()).toBe(true);
    expect(cache.needsOpen).toBe(false);
  });

  it("turns true when the fingerprint differs in any one byte, and stays false for the same bytes", async () => {
    const base = Uint8Array.from({ length: 16 }, (_, i) => i * 3 + 1); // distinct bytes: each compares with its own
    const results: boolean[] = [];
    for (let i = 0; i < 16; ++i) {
      const cache = await writtenCache(base);
      cache.fingerprint = Uint8Array.from(base);
      const same = cache.needsOpen;
      const changed = Uint8Array.from(base);
      changed[i] = 200;
      cache.fingerprint = changed;
      results.push(same, cache.needsOpen);
    }
    expect(results).toEqual(Array.from({ length: 16 }, () => [false, true]).flat());
  });

  it("turns true when a fingerprint is set or cleared", async () => {
    const set = await writtenCache(null);
    set.fingerprint = new Uint8Array(16).fill(1);
    const cleared = await writtenCache(new Uint8Array(16).fill(1));
    cleared.fingerprint = null;
    expect([set.needsOpen, cleared.needsOpen]).toEqual([true, true]);
  });

  it("turns true on a version change, and stays false when set to the version it has", async () => {
    const same = await writtenCache();
    same.version = 0;
    const changed = await writtenCache();
    changed.version = 1;
    expect([same.needsOpen, changed.needsOpen]).toEqual([false, true]);
  });
});

describe("setters and getters", () => {
  it("stores the version as an unsigned 32-bit integer", () => {
    const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    const seen: number[] = [];
    for (const v of [7, -1, 2 ** 32 + 3, 2 ** 31]) {
      cache.version = v;
      seen.push(cache.version);
    }
    expect(seen).toEqual([7, 4294967295, 3, 2147483648]);
  });

  it("reports the root, fingerprint, lock timeout and touchOnUse it was given", () => {
    const fingerprint = new Uint8Array(16).fill(9);
    const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    cache.fingerprint = fingerprint;
    cache.lockTimeoutMs = 250;
    cache.touchOnUse = true;
    expect({
      rootPath: cache.rootPath,
      fingerprint: cache.fingerprint,
      lockTimeoutMs: cache.lockTimeoutMs,
      touchOnUse: cache.touchOnUse,
    }).toEqual({ rootPath: FIXTURE_DIR + path.sep, fingerprint, lockTimeoutMs: 250, touchOnUse: true });
  });

  it("a fingerprint array changed after it was given changes nothing", async () => {
    const given = new Uint8Array(16).fill(1);
    const cache = await writtenCache(given);
    const later = new Uint8Array(16).fill(4);
    cache.fingerprint = later;
    given.fill(2);
    later.fill(3);
    expect([cache.fingerprint, cache.needsOpen]).toEqual([new Uint8Array(16).fill(4), true]);
  });

  it("the fingerprint read back is a copy: changing it changes nothing", async () => {
    const cache = await writtenCache(new Uint8Array(16).fill(1));
    const read = cache.fingerprint;
    read?.fill(7);
    const unchanged = cache.fingerprint;
    if (read) {
      cache.fingerprint = read; // now a real change: the file holds the old bytes
    }
    expect([unchanged, cache.needsOpen]).toEqual([new Uint8Array(16).fill(1), true]);
  });

  it("configure() applies each option given and keeps the others", () => {
    const fingerprint = new Uint8Array(16).fill(3);
    const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR, version: 4 });
    cache.configure({ fingerprint, lockTimeoutMs: 90, touchOnUse: true });
    const first = {
      version: cache.version,
      fingerprint: cache.fingerprint,
      lockTimeoutMs: cache.lockTimeoutMs,
      touchOnUse: cache.touchOnUse,
    };
    cache.configure({ version: 5 });
    const second = {
      version: cache.version,
      fingerprint: cache.fingerprint,
      lockTimeoutMs: cache.lockTimeoutMs,
      touchOnUse: cache.touchOnUse,
    };
    expect([first, second]).toEqual([
      { version: 4, fingerprint, lockTimeoutMs: 90, touchOnUse: true },
      { version: 5, fingerprint, lockTimeoutMs: 90, touchOnUse: true },
    ]);
  });

  it("configure({ rootPath: true, files }) roots the cache at the files' common folder", () => {
    const cache = new FileHashCache({ cachePath: cp(), rootPath: path.dirname(FIXTURE_DIR) });
    cache.configure({ rootPath: true, files: [fx("a.txt"), fx("b.txt")] });
    expect({ rootPath: cache.rootPath, files: cache.files }).toEqual({
      rootPath: FIXTURE_DIR + path.sep,
      files: [fx("a.txt"), fx("b.txt")],
    });
  });

  it("setting files without a root throws, and setting them to null returns the cache to reusing the disk's list", () => {
    const rootless = new FileHashCache({ cachePath: cp() });
    expect(() => {
      rootless.files = [fx("a.txt")];
    }).toThrow(/rootPath must be set/);
    const cache = new FileHashCache({
      cachePath: cp(),
      files: [fx("a.txt"), path.join(path.dirname(FIXTURE_DIR), "outside.txt")],
      rootPath: FIXTURE_DIR,
    });
    const before = { files: cache.files, fileCount: cache.fileCount, outside: cache.filesOutsideRoot.length };
    cache.files = null;
    expect([
      before,
      { files: cache.files, fileCount: cache.fileCount, outside: cache.filesOutsideRoot.length },
    ]).toEqual([
      { files: [fx("a.txt")], fileCount: 1, outside: 1 },
      { files: null, fileCount: 0, outside: 0 },
    ]);
  });

  it("the files getter answers the list set last, also after reading it once", () => {
    const cache = new FileHashCache({ cachePath: cp(), files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    const first = cache.files;
    cache.files = [fx("b.txt")];
    const second = cache.files;
    cache.files = [fx("a.txt"), fx("b.txt")];
    expect([first, second, cache.files, cache.files]).toEqual([
      [fx("a.txt")],
      [fx("b.txt")],
      [fx("a.txt"), fx("b.txt")],
      [fx("a.txt"), fx("b.txt")],
    ]);
  });
});

describe("rootPath", () => {
  it("setting the root it has changes nothing: needsOpen stays false", async () => {
    const cache = await writtenCache();
    cache.rootPath = FIXTURE_DIR;
    expect(cache.needsOpen).toBe(false);
  });

  it("a new root keeps each tracked file, and the next open re-checks every entry", async () => {
    const cache = await writtenCache();
    cache.rootPath = path.dirname(FIXTURE_DIR);
    expect({ files: cache.files, needsOpen: cache.needsOpen }).toEqual({ files: [fx("a.txt")], needsOpen: true });
  });

  it("a reuse-mode cache with nothing adopted keeps no list to carry over", () => {
    const reuse = new FileHashCache({ cachePath: cp(), rootPath: FIXTURE_DIR });
    reuse.rootPath = path.dirname(FIXTURE_DIR);
    expect([reuse.files, reuse.rootPath]).toEqual([null, path.dirname(FIXTURE_DIR) + path.sep]);
  });
});

describe("cachePath", () => {
  it("setting the path it has keeps what the cache knows", async () => {
    const cache = await writtenCache();
    const current = cache.cachePath;
    cache.cachePath = current;
    expect([cache.needsOpen, cache.checkCacheFile()]).toEqual([false, false]);
  });

  it("a relative path resolves against the root, and a new path starts unknown", async () => {
    const cache = await writtenCache();
    cache.cachePath = "moved.cache";
    expect([cache.cachePath, cache.needsOpen, cache.checkCacheFile()]).toEqual([
      path.join(FIXTURE_DIR, "moved.cache"),
      true,
      true,
    ]);
  });

  it("without a root, the root is empty and a relative path resolves against the working directory", () => {
    const cache = new FileHashCache({ cachePath: "relative.cache" });
    expect([cache.rootPath, cache.cachePath, cache.files]).toEqual(["", path.resolve("relative.cache"), null]);
  });
});

/** Whether the hash of the file's stat fields, its halves taken as doubles, holds a NaN. */
function statHashIsNaN(file: string): boolean {
  const { ino, ctimeNs, mtimeNs, size } = statSync(file, { bigint: true });
  const digest = digestBuffer(new Uint8Array(BigUint64Array.of(ino, ctimeNs, mtimeNs, size).buffer));
  return Number.isNaN(digest.readDoubleBE(0)) || Number.isNaN(digest.readDoubleBE(8));
}

describe("checkCacheFile", () => {
  it("is false for a file left as it was opened, whatever bits its stat hashes to", async () => {
    const cachePath = (await writtenCache()).cachePath;
    // One stat in about a thousand: each turn gives the file another ctime.
    let found = false;
    for (let i = 0; i < 30_000 && !found; ++i) {
      utimesSync(cachePath, 1, i);
      found = statHashIsNaN(cachePath);
    }
    const cache = new FileHashCache({ cachePath, files: [fx("a.txt")], rootPath: FIXTURE_DIR });
    (await cache.open()).close();

    expect([found, cache.checkCacheFile()]).toEqual([true, false]);
  });
});

describe("invalidate", () => {
  it("leaves a clean cache clean when it names no tracked file", async () => {
    const results: boolean[] = [];
    for (const paths of [[], [path.join(path.dirname(FIXTURE_DIR), "outside.txt")]]) {
      const cache = await writtenCache();
      cache.invalidate(paths);
      results.push(cache.needsOpen);
    }
    const named = await writtenCache();
    named.invalidate([fx("a.txt")]);
    expect([...results, named.needsOpen]).toEqual([false, false, true]);
  });

  it("an explicit empty list set on a cache reusing the disk's list is a list of its own, writable", async () => {
    const cache = new FileHashCache({ cachePath: cp(), rootPath: FIXTURE_DIR });
    cache.files = [];
    expect([cache.files, await cache.overwrite()]).toEqual([[], true]);
  });
});
