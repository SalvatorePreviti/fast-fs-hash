/**
 * pruneFiles / pruneFilesSync — delete surplus files under a retention policy
 * (keep newest N / drop older than / stay under a byte budget), with optional
 * suffix-strip grouping, a dryRun preview, and a cheap size guard. Only direct
 * regular files are ever candidates. Sync and async must agree on the same tree,
 * so each case uses its own fixture directory (deletion is destructive).
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pruneFiles, pruneFilesSync } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "tmp", "prune-files");

let seq = 0;
/** Fresh empty directory for one test. */
function freshDir(): string {
  const dir = join(ROOT, `case-${seq++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Write `name` with `size` bytes and an explicit mtime (seconds since epoch) for deterministic ordering. */
function file(dir: string, name: string, size: number, mtimeSec: number): void {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(size, 0x61));
  utimesSync(p, mtimeSec, mtimeSec);
}

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

type Result = { scanned: number; deleted: number; deletedBytes: bigint; errors: number; kept: number };

/** Run pruneFiles (async) and pruneFilesSync on identical twin trees; assert they agree; return the result. */
async function prune(build: (dir: string) => void, options?: Parameters<typeof pruneFiles>[1]): Promise<Result> {
  const a = freshDir();
  const s = freshDir();
  build(a);
  build(s);
  const [ra, rs] = [await pruneFiles(a, options), pruneFilesSync(s, options)];
  expect(ra).toEqual(rs);
  return ra;
}

describe("pruneFiles", () => {
  it("keeps the newest maxCount files and deletes the rest", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 6; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i); // f5 newest … f0 oldest
        }
      },
      { maxCount: 2 }
    );
    expect(r).toEqual({ scanned: 6, deleted: 4, deletedBytes: 40n, errors: 0, kept: 2 });
  });

  it("leaves the directory untouched when already within maxCount (cheap guard, no deletes)", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 3; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { maxCount: 5 }
    );
    expect(r.deleted).toBe(0);
    expect(r.deletedBytes).toBe(0n);
  });

  it("actually removes the oldest files from disk (survivors are the newest)", async () => {
    const dir = freshDir();
    for (let i = 0; i < 4; i++) {
      file(dir, `f${i}.log`, 1, 1_000_000 + i);
    }
    const r = await pruneFiles(dir, { maxCount: 2 });
    expect(r.deleted).toBe(2);
    expect(readdirSync(dir).sort()).toEqual(["f2.log", "f3.log"]);
  });

  it("deletes files older than maxAgeMs, keeps the rest", async () => {
    const now = Date.now();
    const old = Math.floor(now / 1000) - 3600; // 1h ago
    const fresh = Math.floor(now / 1000); // now
    const r = await prune(
      (dir) => {
        file(dir, "old-a.log", 4, old);
        file(dir, "old-b.log", 6, old);
        file(dir, "fresh.log", 5, fresh);
      },
      { maxAgeMs: 60_000 }
    ); // older than 1 minute
    expect(r).toEqual({ scanned: 3, deleted: 2, deletedBytes: 10n, errors: 0, kept: 1 });
  });

  it("keeps newest files under maxTotalBytes and evicts the overflow", async () => {
    // newest→oldest: f3(30) f2(30) f1(30) f0(30); budget 70 keeps f3+f2 (60), evicts f1,f0
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 4; i++) {
          file(dir, `f${i}.bin`, 30, 1_000_000 + i);
        }
      },
      { maxTotalBytes: 70 }
    );
    expect(r).toEqual({ scanned: 4, deleted: 2, deletedBytes: 60n, errors: 0, kept: 2 });
  });

  it("prunes grouped sidecar files as one unit (newest stem wins)", async () => {
    // Two stems; s1 newer than s0. Keep 1 unit → whole s0 group (both files) deleted.
    const r = await prune(
      (dir) => {
        file(dir, "s0.mjs", 10, 1_000_000);
        file(dir, "s0.mjs.map", 3, 1_000_001);
        file(dir, "s1.mjs", 10, 1_000_100);
        file(dir, "s1.mjs.map", 3, 1_000_101);
      },
      { group: [".mjs", ".mjs.map"], maxCount: 1 }
    );
    expect(r).toEqual({ scanned: 4, deleted: 2, deletedBytes: 13n, errors: 0, kept: 2 });
  });

  it("keys groups by directory, so equal basenames in different roots stay separate units", async () => {
    // Same stem in both roots: keying on the basename alone merged them into one
    // unit, whose age was the newer root's — so the stale root was never pruned.
    const older = freshDir();
    const newer = freshDir();
    for (const [dir, t] of [
      [older, 1_000_000],
      [newer, 1_000_100],
    ] as const) {
      file(dir, "bundle.mjs", 10, t);
      file(dir, "bundle.mjs.map", 3, t);
    }
    const r = await pruneFiles([older, newer], { group: [".mjs", ".mjs.map"], maxCount: 1 });
    expect(r).toEqual({ scanned: 4, deleted: 2, deletedBytes: 13n, errors: 0, kept: 2 });
    expect(readdirSync(older)).toEqual([]); // the stale unit went whole
    expect(readdirSync(newer).sort()).toEqual(["bundle.mjs", "bundle.mjs.map"]);
  });

  it("dryRun reports what would be deleted but removes nothing", async () => {
    const dir = freshDir();
    for (let i = 0; i < 5; i++) {
      file(dir, `f${i}.log`, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(dir, { maxCount: 2, dryRun: true });
    expect(r).toEqual({ scanned: 5, deleted: 3, deletedBytes: 30n, errors: 0, kept: 2 });
    expect(readdirSync(dir).length).toBe(5); // nothing actually removed
  });

  it("only considers matching candidates and never touches non-matches", async () => {
    const dir = freshDir();
    for (let i = 0; i < 4; i++) {
      file(dir, `f${i}.log`, 10, 1_000_000 + i);
    }
    file(dir, "keep.txt", 10, 1_000_000); // not a .log → never a candidate
    const r = await pruneFiles(dir, { extensions: "log", maxCount: 1 });
    expect(r.deleted).toBe(3);
    expect(existsSync(join(dir, "keep.txt"))).toBe(true);
  });

  it("never deletes directories, only files", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, "subdir"));
    for (let i = 0; i < 3; i++) {
      file(dir, `f${i}.log`, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(dir, { maxCount: 1 });
    expect(r.deleted).toBe(2); // two oldest .log files
    expect(existsSync(join(dir, "subdir"))).toBe(true);
  });

  it("caps deletions per call with maxDeletes (leftovers stay for next time)", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 6; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { maxCount: 1, maxDeletes: 2 }
    );
    // 5 would be evicted, but only 2 deleted this call; the other 3 counted as kept.
    expect(r).toEqual({ scanned: 6, deleted: 2, deletedBytes: 20n, errors: 0, kept: 4 });
  });

  it("spends the maxDeletes budget on the stalest units first", async () => {
    const dir = freshDir();
    for (let i = 0; i < 6; i++) {
      file(dir, `f${i}.log`, 10, 1_000_000 + i); // f0 oldest … f5 newest
    }
    const r = await pruneFiles(dir, { maxCount: 1, maxDeletes: 2 });
    expect(r).toEqual({ scanned: 6, deleted: 2, deletedBytes: 20n, errors: 0, kept: 4 });
    // Deleting newest-first would retain the stalest files — backwards for every policy.
    expect(readdirSync(dir).sort()).toEqual(["f2.log", "f3.log", "f4.log", "f5.log"]);
  });

  it("never treats hidden files as candidates unless skipHidden is false", async () => {
    const build = (dir: string): void => {
      file(dir, ".gitignore", 5, 1_000_000); // oldest → first evicted if a candidate
      file(dir, ".npmrc", 5, 1_000_001);
      for (let i = 0; i < 3; i++) {
        file(dir, `x${i}.log`, 10, 1_000_010 + i);
      }
    };

    const kept = freshDir();
    build(kept);
    const r = await pruneFiles(kept, { maxCount: 2 });
    expect(r).toEqual({ scanned: 3, deleted: 1, deletedBytes: 10n, errors: 0, kept: 2 });
    expect(readdirSync(kept).sort()).toEqual([".gitignore", ".npmrc", "x1.log", "x2.log"]);

    const opted = freshDir();
    build(opted);
    const r2 = await pruneFiles(opted, { maxCount: 2, skipHidden: false });
    expect(r2).toEqual({ scanned: 5, deleted: 3, deletedBytes: 20n, errors: 0, kept: 2 });
    expect(readdirSync(opted).sort()).toEqual(["x1.log", "x2.log"]);
  });

  it("skips entirely below minEntries (returns all-zeros)", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 3; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { maxCount: 1, minEntries: 10 }
    );
    expect(r).toEqual({ scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0 });
  });

  it("prunes across an array of directories as one unit set", async () => {
    const d1 = freshDir();
    const d2 = freshDir();
    file(d1, "a.log", 10, 1_000_000);
    file(d1, "b.log", 10, 1_000_002);
    file(d2, "c.log", 10, 1_000_001);
    file(d2, "d.log", 10, 1_000_003); // newest overall
    const r = await pruneFiles([d1, d2], { maxCount: 2 });
    expect(r.deleted).toBe(2); // keep the 2 newest across both dirs
    expect(existsSync(join(d1, "b.log"))).toBe(true); // 1_000_002 kept
    expect(existsSync(join(d2, "d.log"))).toBe(true); // 1_000_003 kept
    expect(existsSync(join(d1, "a.log"))).toBe(false); // oldest deleted
    expect(existsSync(join(d2, "c.log"))).toBe(false);
  });

  it("minFreeBytes deletes nothing when the volume already has enough free space", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 4; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { minFreeBytes: 1 }
    ); // any real volume has ≥ 1 byte free
    expect(r).toEqual({ scanned: 4, deleted: 0, deletedBytes: 0n, errors: 0, kept: 4 });
  });

  it("minFreeBytes evicts oldest-first until the (unreachable) target frees everything", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 4; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { minFreeBytes: Number.MAX_SAFE_INTEGER }
    ); // never satisfiable → deletes all
    expect(r).toEqual({ scanned: 4, deleted: 4, deletedBytes: 40n, errors: 0, kept: 0 });
  });

  it("applies the most restrictive of several limits together", async () => {
    // 5 files × 10 bytes. maxCount:3 alone keeps 3; maxTotalBytes:25 keeps only 2 → 3 deleted.
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 5; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { maxCount: 3, maxTotalBytes: 25 }
    );
    expect(r).toEqual({ scanned: 5, deleted: 3, deletedBytes: 30n, errors: 0, kept: 2 });
  });

  it("counts files it could not unlink as errors, not deleted", async () => {
    const dir = freshDir();
    for (let i = 0; i < 3; i++) {
      file(dir, `f${i}.log`, 10, 1_000_000 + i);
    }
    chmodSync(dir, 0o555); // read + execute, no write → entries cannot be unlinked
    try {
      const r = await pruneFiles(dir, { maxCount: 1 });
      expect(r.scanned).toBe(3);
      expect(r.deleted + r.errors).toBe(2); // the 2 oldest were slated for deletion
      if (r.errors === 0) {
        return; // running as root / a permissive FS bypassed the mode — nothing to assert
      }
      expect(r).toEqual({ scanned: 3, deleted: 0, deletedBytes: 0n, errors: 2, kept: 1 });
    } finally {
      chmodSync(dir, 0o755); // restore so afterEach can clean up
    }
  });

  // On macOS mtime/size come from getattrlistbulk (nanoseconds) instead of a
  // per-file lstat. Eviction order is decided on mtime, so these pin that the
  // ns→ms conversion still orders sub-second-apart files correctly and that
  // exactly the intended survivors remain — the counts alone would not catch a
  // reversed or collapsed ordering.
  describe("eviction identity (bulk-scan parity)", () => {
    /** Prune for real and return the surviving basenames, sorted. */
    function survivors(build: (dir: string) => void, options: Parameters<typeof pruneFilesSync>[1]): string[] {
      const dir = freshDir();
      build(dir);
      pruneFilesSync(dir, options);
      return readdirSync(dir).sort();
    }

    it("keeps exactly the newest files when mtimes differ by milliseconds", () => {
      const kept = survivors(
        (dir) => {
          for (let i = 0; i < 8; i++) {
            const p = join(dir, `f${i}.log`);
            writeFileSync(p, "x");
            // 5 ms apart: below one second, so a truncating conversion would tie.
            const t = 1_700_000_000 + i * 0.005;
            utimesSync(p, t, t);
          }
        },
        { maxCount: 3 }
      );
      expect(kept).toEqual(["f5.log", "f6.log", "f7.log"]);
    });

    it("sheds the stalest first when maxDeletes caps the call", () => {
      const kept = survivors(
        (dir) => {
          for (let i = 0; i < 8; i++) {
            file(dir, `f${i}.log`, 10, 1_000_000 + i);
          }
        },
        { maxCount: 1, maxDeletes: 3 }
      );
      expect(kept).toEqual(["f3.log", "f4.log", "f5.log", "f6.log", "f7.log"]);
    });

    it("never deletes a symlink, even when it is the oldest entry", () => {
      const kept = survivors(
        (dir) => {
          file(dir, "target.log", 10, 1_000_500);
          symlinkSync(join(dir, "target.log"), join(dir, "old-link.log"));
          for (let i = 0; i < 3; i++) {
            file(dir, `f${i}.log`, 10, 1_001_000 + i);
          }
        },
        { maxCount: 1 }
      );
      expect(kept).toEqual(["f2.log", "old-link.log"]);
    });
  });

  it("is tolerant of a missing directory (all-zeros, no throw)", async () => {
    const r = await pruneFiles(join(ROOT, "does-not-exist"), { maxCount: 1 });
    expect(r).toEqual({ scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0 });
  });

  it("throws synchronously on a non-string directory", () => {
    // @ts-expect-error deliberate wrong type
    expect(() => pruneFiles(123)).toThrow();
    // @ts-expect-error deliberate wrong type
    expect(() => pruneFilesSync(123)).toThrow();
  });
});
