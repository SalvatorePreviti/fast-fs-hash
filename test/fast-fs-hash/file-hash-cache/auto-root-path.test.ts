/**
 * Tests: FileHashCache auto root path.
 *
 * Covers rootPath: true in write options, auto-computation of common root
 * from absolute file paths, files spanning multiple directories, and fallback
 * to system root.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { FileHashCacheSession } from "fast-fs-hash";
import { FileHashCache } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

//  - Fixture setup

const TEST_DIR = tmpRoot(import.meta.dirname, "fhc-auto-root");
const FIX_A = path.join(TEST_DIR, "project-a");
const FIX_B = path.join(TEST_DIR, "project-b");
const CACHE_DIR = path.join(TEST_DIR, "cache");

let cacheCounter = 0;
function cachePath(label = "test"): string {
  return path.join(CACHE_DIR, `${label}-${++cacheCounter}.cache`);
}

async function withCache<T>(
  cp: string,
  files: string[],
  opts: { rootPath?: string; version?: number; fingerprint?: Uint8Array | null; lockTimeoutMs?: number },
  run: (session: FileHashCacheSession, cache: FileHashCache) => Promise<T> | T,
): Promise<T> {
  const cache = new FileHashCache({ cachePath: cp, files, ...opts });
  using session = await cache.open();
  return await run(session, cache);
}

//  - Tests

beforeAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(FIX_A, { recursive: true });
  mkdirSync(FIX_B, { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });

  writeFileSync(path.join(FIX_A, "a.txt"), "aaa\n");
  writeFileSync(path.join(FIX_A, "b.txt"), "bbb\n");
  writeFileSync(path.join(FIX_B, "c.txt"), "ccc\n");
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("FileHashCache auto root path [native]", () => {
  it("rootPath: true in write auto-computes root from files in same dir", async () => {
    const cp = cachePath("auto-same");
    const fileA = path.join(FIX_A, "a.txt");
    const fileB = path.join(FIX_A, "b.txt");
    const files = [fileA, fileB];

    await withCache(cp, [], { rootPath: TEST_DIR, version: 1 }, async (ctx1, cache1) => {
      cache1.configure({ files, rootPath: true });
      await ctx1.write();
    });

    // Verify: re-open with the same files (root auto-detected as FIX_A)
    const status = await withCache(cp, files, { rootPath: FIX_A, version: 1 }, (ctx2) => ctx2.status);
    expect(status).toBe("upToDate");
  });

  it("rootPath: true with files spanning two directories uses common parent", async () => {
    const cp = cachePath("auto-span");
    const fileA = path.join(FIX_A, "a.txt");
    const fileC = path.join(FIX_B, "c.txt");
    const files = [fileA, fileC];

    await withCache(cp, [], { rootPath: TEST_DIR, version: 1 }, async (ctx1, cache1) => {
      cache1.configure({ files, rootPath: true });
      await ctx1.write();
    });

    // Root should be TEST_DIR (common parent of project-a and project-b)
    const status = await withCache(cp, files, { rootPath: TEST_DIR, version: 1 }, (ctx2) => ctx2.status);
    expect(status).toBe("upToDate");
  });

  it("full cycle: open + write then validate", async () => {
    const cp = cachePath("auto-cycle");
    const fileA = path.join(FIX_A, "a.txt");
    const fileB = path.join(FIX_A, "b.txt");
    const files = [fileA, fileB];

    await withCache(cp, files, { rootPath: FIX_A, version: 1 }, async (ctx1) => {
      await ctx1.write();
    });

    const status = await withCache(cp, files, { rootPath: FIX_A, version: 1 }, (ctx2) => ctx2.status);
    expect(status).toBe("upToDate");
  });

  it("rootPath: true in write overrides auto-detected root from open", async () => {
    const cp = cachePath("auto-override");
    const fileA = path.join(FIX_A, "a.txt");
    const fileB = path.join(FIX_A, "b.txt");
    const files = [fileA, fileB];

    await withCache(cp, [], { rootPath: TEST_DIR, version: 1 }, async (ctx1, cache1) => {
      cache1.configure({ files, rootPath: true });
      await ctx1.write();
    });

    // Should have used auto-computed root (FIX_A)
    const status = await withCache(cp, files, { rootPath: FIX_A, version: 1 }, (ctx2) => ctx2.status);
    expect(status).toBe("upToDate");
  });

  it("rootPath: explicit string in write sets root", async () => {
    const cp = cachePath("auto-explicit");
    const files = [path.join(FIX_A, "a.txt")];

    await withCache(cp, [], { rootPath: TEST_DIR, version: 1 }, async (ctx1, cache1) => {
      cache1.configure({ files, rootPath: FIX_A });
      await ctx1.write();
    });

    const status = await withCache(cp, files, { rootPath: FIX_A, version: 1 }, (ctx2) => ctx2.status);
    expect(status).toBe("upToDate");
  });

  it("reports files dropped for resolving outside rootPath", async () => {
    // The drop is what makes a cache silently stale: an untracked file can change
    // forever without open() ever leaving 'upToDate'. Callers must be able to see it.
    const inside = path.join(FIX_A, "a.txt");
    const outside = path.join(FIX_B, "a.txt");

    const cache = new FileHashCache({ cachePath: cachePath("outside"), rootPath: FIX_A, files: [inside, outside] });
    expect(cache.fileCount).toBe(1);
    expect(cache.filesOutsideRoot).toEqual([outside]);

    // Reassignment re-evaluates rather than accumulating.
    cache.files = [inside];
    expect(cache.filesOutsideRoot).toEqual([]);

    // Reuse mode tracks whatever the file holds, so nothing is dropped here.
    cache.files = null;
    expect(cache.filesOutsideRoot).toEqual([]);
  });

  it("proves an out-of-root file is untracked: editing it never invalidates", async () => {
    const cp = cachePath("outside-stale");
    const inside = path.join(FIX_A, "a.txt");
    const outside = path.join(FIX_B, "stale-probe.txt");
    writeFileSync(outside, "v1");

    await withCache(cp, [inside, outside], { rootPath: FIX_A, version: 1 }, async (s) => {
      await s.write();
    });

    writeFileSync(outside, "v2-completely-different");
    const status = await withCache(cp, [inside, outside], { rootPath: FIX_A, version: 1 }, (s) => s.status);
    expect(status).toBe("upToDate");
  });

  it("keeps tracked files pointing at the same paths when rootPath changes", async () => {
    // Paths are STORED relative to the root, so reinterpreting them under a new
    // one would silently retarget every entry to a different file.
    const fileA = path.join(FIX_A, "a.txt");
    const cache = new FileHashCache({ cachePath: cachePath("reroot"), rootPath: FIX_A, files: [fileA] });
    expect(cache.files).toEqual([fileA]);

    cache.rootPath = TEST_DIR; // widen
    expect(cache.files).toEqual([fileA]);
    expect(cache.filesOutsideRoot).toEqual([]);

    cache.rootPath = FIX_A; // narrow back
    expect(cache.files).toEqual([fileA]);

    // Narrowing past a file drops it, and says so.
    cache.rootPath = FIX_B;
    expect(cache.files).toEqual([]);
    expect(cache.filesOutsideRoot).toEqual([fileA]);
  });
});
