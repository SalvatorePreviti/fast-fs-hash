/**
 * pruneNodeCompileCache — retention over a `NODE_COMPILE_CACHE` root, whose units are
 * one directory per node build.
 *
 * This file enables a real compile cache for its worker rather than faking one: the
 * directory in use is only reachable through `module.getCompileCacheDir()`, which cannot
 * be stubbed (a builtin's exports are non-configurable). Node accepts being enabled once
 * per process, and vitest gives each test file its own worker, so this stays local.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { constants, enableCompileCache, getCompileCacheDir } from "node:module";
import { basename, dirname, join } from "node:path";

import { pruneNodeCompileCache, pruneNodeCompileCacheSync } from "fast-fs-hash";
import { afterAll, afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "prune-compile-cache");

// Observed before this file enables anything — the only moment the "no cache configured"
// path exists in this process, since enabling is permanent.
const BEFORE_ENABLING = pruneNodeCompileCacheSync();

const CACHE_ROOT = join(ROOT, "cache-root");
const ENABLED = enableCompileCache(CACHE_ROOT);
/** The directory node itself compiles into — the one that must never be evicted. */
const LIVE = getCompileCacheDir() as string;

/** Never gate: several cases sweep the one real root, and the default is once a day. */
const UNGATED = { minIntervalMs: 0 } as const;

let seq = 0;
/** A build directory beside the live one, its tree stamped with an explicit mtime (a unit's age is its tree's). */
function sibling(root: string, name: string, mtimeSec: number): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "entry"), Buffer.alloc(10, 0x61));
  utimesSync(join(dir, "entry"), mtimeSec, mtimeSec);
  utimesSync(dir, mtimeSec, mtimeSec);
  return dir;
}

/** A root with no live directory in it, for the cases that need a clean slate. */
function foreignRoot(): string {
  const dir = join(ROOT, `foreign-${seq++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

// The live directory outlives every case — this worker is still compiling into it.
afterEach(() => {
  for (const name of readdirSync(CACHE_ROOT)) {
    if (join(CACHE_ROOT, name) !== LIVE) {
      rmSync(join(CACHE_ROOT, name), { recursive: true, force: true });
    }
  }
});

// Node may write the live directory back when the worker exits; that is one small
// directory under an ignored `tmp`, and there is no way to disable a cache once enabled.
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("pruneNodeCompileCache", () => {
  it("does nothing at all when the process has no compile cache and no dir is given", () => {
    expect(BEFORE_ENABLING).toEqual({
      scanned: 0,
      deleted: 0,
      deletedBytes: 0n,
      errors: 0,
      kept: 0,
      skipped: true,
    });
  });

  it("defaults to the root of the directory node is using", async () => {
    // The whole helper rests on this layout: <root>/<build id>/<entries>.
    expect(ENABLED.status).toBe(constants.compileCacheStatus.ENABLED);
    expect(dirname(LIVE)).toBe(CACHE_ROOT);

    sibling(CACHE_ROOT, "stale", nowSec() - 3600);
    sibling(CACHE_ROOT, "newest", nowSec());
    // No `dir`: finding these at all proves it resolved the root from the live directory.
    const r = await pruneNodeCompileCache({ ...UNGATED, maxAgeMs: 60_000, minAgeMs: 0 });
    expect(r.deleted).toBe(1);
    expect(existsSync(join(CACHE_ROOT, "stale"))).toBe(false);
  });

  it("never evicts the live directory, however old it looks", async () => {
    utimesSync(LIVE, 1_000_000, 1_000_000); // older than everything else in the root
    sibling(CACHE_ROOT, "a", nowSec() - 7200);
    sibling(CACHE_ROOT, "b", nowSec() - 3600);
    sibling(CACHE_ROOT, "c", nowSec());

    // dryRun so the mtime refresh below does not do the protecting instead of the pin.
    const r = await pruneNodeCompileCache({ ...UNGATED, maxAgeMs: 1, minAgeMs: 0, dryRun: true });
    expect(r.deleted).toBe(2); // a and b; c is newest, LIVE is pinned
    expect(readdirSync(CACHE_ROOT).sort()).toEqual([basename(LIVE), "a", "b", "c"].sort());
  });

  it("keeps the live directory past a maxCount that would evict it", async () => {
    utimesSync(LIVE, 1_000_000, 1_000_000);
    sibling(CACHE_ROOT, "a", nowSec() - 3600);
    sibling(CACHE_ROOT, "b", nowSec());

    const r = await pruneNodeCompileCache({ ...UNGATED, maxCount: 1, minAgeMs: 0, dryRun: true });
    expect(r.deleted).toBe(1); // only "a"
  });

  it("refreshes the live directory's mtime, so a warm cache does not age out", async () => {
    utimesSync(LIVE, 1_000_000, 1_000_000);
    await pruneNodeCompileCache(UNGATED);
    expect(statSync(LIVE).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
  });

  it("leaves the mtime alone for a dryRun", async () => {
    utimesSync(LIVE, 1_000_000, 1_000_000);
    await pruneNodeCompileCache({ ...UNGATED, dryRun: true });
    expect(statSync(LIVE).mtimeMs).toBe(1_000_000_000);
  });

  it("really removes a stale build directory and everything in it", async () => {
    const stale = sibling(CACHE_ROOT, "stale", nowSec() - 30 * 24 * 3600 - 3600);
    sibling(CACHE_ROOT, "recent", nowSec());

    const r = await pruneNodeCompileCache(UNGATED);
    expect(r.deleted).toBe(1);
    expect(r.deletedBytes).toBe(10n);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(LIVE)).toBe(true);
  });

  it("keeps a directory that is merely old rather than ancient", async () => {
    sibling(CACHE_ROOT, "a", nowSec() - 7 * 24 * 3600);
    sibling(CACHE_ROOT, "b", nowSec());
    expect((await pruneNodeCompileCache(UNGATED)).deleted).toBe(0);
  });

  it("sweeps a foreign root on request, pinning nothing in it", async () => {
    const root = foreignRoot();
    sibling(root, "a", 1_000_000);
    sibling(root, "b", 1_000_100);
    sibling(root, "c", 1_000_200);

    const r = await pruneNodeCompileCache({ dir: root, minAgeMs: 0, maxAgeMs: 1 });
    expect(r.deleted).toBe(2); // nothing pinned — only "never the newest" holds
    expect(readdirSync(root).filter((n) => !n.startsWith("."))).toEqual(["c"]);
  });

  it("sweeps at most once per interval, under a marker of its own", async () => {
    const root = foreignRoot();
    sibling(root, "a", 1_000_000);
    sibling(root, "b", 1_000_100);
    const opts = { dir: root, minAgeMs: 0, maxAgeMs: 1, minIntervalMs: 60_000 };

    expect((await pruneNodeCompileCache(opts)).deleted).toBe(1);
    expect(existsSync(join(root, ".fast-fs-hash-prune.node-compile-cache"))).toBe(true);

    sibling(root, "c", 1_000_200);
    expect((await pruneNodeCompileCache(opts)).skipped).toBe(true);
  });

  describe("maxLiveBytes", () => {
    /** Two stand-in entries in the live directory, older than anything node wrote there, and its other bytes. */
    const entries = (): { a: string; b: string; others: number; files: number } => {
      const a = join(LIVE, "fake-a");
      const b = join(LIVE, "fake-b");
      writeFileSync(a, Buffer.alloc(1000, 0x61));
      writeFileSync(b, Buffer.alloc(1000, 0x61));
      utimesSync(a, 1_000_000, 1_000_000);
      utimesSync(b, 1_000_100, 1_000_100);
      let others = 0;
      let files = 0;
      for (const name of readdirSync(LIVE)) {
        const st = statSync(join(LIVE, name));
        files += st.isFile() ? 1 : 0;
        others += name === "fake-a" || name === "fake-b" || !st.isFile() ? 0 : st.size;
      }
      return { a, b, others, files };
    };

    afterEach(() => {
      rmSync(join(LIVE, "fake-a"), { force: true });
      rmSync(join(LIVE, "fake-b"), { force: true });
    });

    it("caps the live directory's entries, oldest first, and leaves them alone without it", async () => {
      const { a, b, others, files } = entries();

      const unbounded = await pruneNodeCompileCache(UNGATED);
      const kept = [existsSync(a), existsSync(b)];
      const capped = await pruneNodeCompileCache({ ...UNGATED, maxLiveBytes: others + 1000 });

      // The root's one unit (the live directory, pinned) plus the live directory's files.
      expect([unbounded.deleted, kept, capped, existsSync(a), existsSync(b)]).toEqual([
        0,
        [true, true],
        { scanned: 1 + files, deleted: 1, deletedBytes: 1000n, errors: 0, kept: files },
        false,
        true,
      ]);
    });

    // chmod blocks no unlink for root (the CI containers) nor on Windows.
    const POSIX_USER = process.platform !== "win32" && process.getuid?.() !== 0;

    it.skipIf(!POSIX_USER)("counts a live entry it cannot delete in errors", async () => {
      const { a, b } = entries();
      chmodSync(LIVE, 0o555);
      let capped;
      try {
        capped = await pruneNodeCompileCache({ ...UNGATED, maxLiveBytes: 1 });
      } finally {
        chmodSync(LIVE, 0o755);
      }

      expect([capped.errors > 0, capped.deleted, existsSync(a), existsSync(b)]).toEqual([true, 0, true, true]);
    });

    it("caps nothing in a root given by dir, where no directory is live", async () => {
      const root = foreignRoot();
      sibling(root, "a", nowSec());

      const r = await pruneNodeCompileCache({ dir: root, minIntervalMs: 0, maxLiveBytes: 1 });

      expect(r).toEqual({ scanned: 1, deleted: 0, deletedBytes: 0n, errors: 0, kept: 1 });
    });

    it("caps nothing when the interval skipped the sweep, nor under dryRun (sync variant)", () => {
      const { a, b, others } = entries();
      const gated = { minIntervalMs: 60_000, maxLiveBytes: others + 1000 };

      const dry = pruneNodeCompileCacheSync({ ...gated, dryRun: true });
      const first = pruneNodeCompileCacheSync(gated);
      writeFileSync(a, Buffer.alloc(1000, 0x61));
      utimesSync(a, 1_000_000, 1_000_000);
      const second = pruneNodeCompileCacheSync(gated);

      expect([dry.deleted, first.deleted, second.skipped, existsSync(a), existsSync(b)]).toEqual([
        1,
        1,
        true,
        true,
        true,
      ]);
    });
  });

  it("agrees between the sync and async variants", () => {
    const root = foreignRoot();
    sibling(root, "a", 1_000_000);
    sibling(root, "b", 1_000_100);
    const r = pruneNodeCompileCacheSync({ dir: root, minAgeMs: 0, maxAgeMs: 1 });
    expect(r).toEqual({ scanned: 2, deleted: 1, deletedBytes: 10n, errors: 0, kept: 1 });
  });
});
