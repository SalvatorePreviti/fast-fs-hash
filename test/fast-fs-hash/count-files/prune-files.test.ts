/**
 * pruneFiles / pruneFilesSync — delete surplus files under a retention policy
 * (keep newest N / drop older than / stay under a byte budget), with optional
 * suffix-strip grouping, a dryRun preview, and a cheap size guard. Only direct
 * regular files are ever candidates. Sync and async must agree on the same tree,
 * so each case uses its own fixture directory (deletion is destructive).
 */

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  pruneFiles,
  pruneFilesSync,
  pruneNodeCompileCache,
  pruneNodeCompileCacheSync,
  removeFiles,
  removeFilesSync,
} from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot("prune-files");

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
  it("refuses an empty directory path, which would resolve to the working directory", async () => {
    // Dry runs: without the guard each call only scans the working directory, never deletes from it.
    const calls: Record<string, () => unknown> = {
      pruneFiles: () => pruneFiles("", { maxCount: 0, dryRun: true }),
      pruneFilesSync: () => pruneFilesSync(["", "."], { maxCount: 0, dryRun: true }),
      removeFiles: () => removeFiles("", { dryRun: true }),
      removeFilesSync: () => removeFilesSync([""], { dryRun: true }),
      pruneNodeCompileCache: () => pruneNodeCompileCache({ dir: "", maxAgeMs: 0, dryRun: true }),
      pruneNodeCompileCacheSync: () => pruneNodeCompileCacheSync({ dir: "", maxAgeMs: 0, dryRun: true }),
    };
    const seen: Record<string, string> = {};
    for (const [name, call] of Object.entries(calls)) {
      try {
        const r = call();
        seen[name] =
          r instanceof Promise
            ? await r.then(
                () => "resolved",
                (e: Error) => `rejected ${e.name}`,
              )
            : "returned";
      } catch (e) {
        seen[name] = `threw ${(e as Error).name}`;
      }
    }
    expect(seen).toEqual({
      pruneFiles: "threw TypeError", // as for a directory of the wrong type
      pruneFilesSync: "threw TypeError",
      removeFiles: "threw TypeError",
      removeFilesSync: "threw TypeError",
      pruneNodeCompileCache: "rejected TypeError", // an async function
      pruneNodeCompileCacheSync: "threw TypeError",
    });
  });

  it("among files of one mtime keeps those whose path sorts first", async () => {
    const build = (dir: string): void => {
      for (const name of ["c.log", "a.log", "d.log", "b.log"]) {
        file(dir, name, 10, 1_000_000);
      }
    };
    expect((await prune(build, { maxCount: 2 })).kept).toBe(2);
    const dir = freshDir();
    build(dir);
    await pruneFiles(dir, { maxCount: 2 });
    expect(readdirSync(dir).sort()).toEqual(["a.log", "b.log"]);
  });

  it("among units of one mtime keeps the one holding the path that sorts first, in whatever order its files are listed", async () => {
    // Eight name sets: the directory lists a unit's `.js.map` before its `.js` in some of them, on any filesystem.
    const kept: Record<number, string[]> = {};
    for (let k = 0; k < 8; k++) {
      const dir = freshDir();
      for (const name of [`p${k}.js`, `p${k}.js.map`, `p${k}.js.a`]) {
        file(dir, name, 10, 1_000_000);
      }
      await pruneFiles(dir, { maxCount: 1, group: [".js", ".js.map"] });
      kept[k] = readdirSync(dir).sort();
    }
    expect(kept).toEqual(Object.fromEntries(Array.from({ length: 8 }, (_, k) => [k, [`p${k}.js`, `p${k}.js.map`]])));
  });

  it("keeps the newest maxCount files and deletes the rest", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 6; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i); // f5 newest … f0 oldest
        }
      },
      { maxCount: 2 },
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
      { maxCount: 5 },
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
      { maxAgeMs: 60_000 },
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
      { maxTotalBytes: 70 },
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
      { group: [".mjs", ".mjs.map"], maxCount: 1 },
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

  describe("listDeleted", () => {
    const six = (dir: string): void => {
      for (let i = 0; i < 6; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i); // f0 oldest … f5 newest
      }
    };

    it("names the files a sweep deleted, stalest first, and none it kept or left for the next call", async () => {
      const a = freshDir();
      const s = freshDir();
      six(a);
      six(s);

      const ra = await pruneFiles(a, { maxCount: 1, maxDeletes: 2, listDeleted: true });
      const rs = pruneFilesSync(s, { maxCount: 1, maxDeletes: 2, listDeleted: true });

      expect([ra.deletedPaths, rs.deletedPaths]).toEqual([
        [join(a, "f0.log"), join(a, "f1.log")],
        [join(s, "f0.log"), join(s, "f1.log")],
      ]);
    });

    it("names under dryRun the files a sweep would delete, deleting none", async () => {
      const dir = freshDir();
      six(dir);

      const r = await pruneFiles(dir, { maxCount: 4, dryRun: true, listDeleted: true });

      expect([r.deletedPaths, readdirSync(dir).length]).toEqual([[join(dir, "f0.log"), join(dir, "f1.log")], 6]);
    });

    it("names the folders a sweep removed under unit: 'dir'", async () => {
      const dir = freshDir();
      for (let i = 0; i < 3; i++) {
        const sub = join(dir, `d${i}`);
        mkdirSync(sub);
        file(sub, "x.bin", 10, 1_000_000 + i);
        utimesSync(sub, 1_000_000 + i, 1_000_000 + i);
      }

      const r = await pruneFiles(dir, { unit: "dir", maxCount: 1, listDeleted: true });

      expect(r.deletedPaths).toEqual([join(dir, "d0"), join(dir, "d1")]);
    });

    it("names nothing when the interval skipped the sweep, and is absent unless asked", async () => {
      const dir = freshDir();
      six(dir);

      const plain = await pruneFiles(dir, { maxCount: 4, minIntervalMs: 60_000 });
      const skipped = await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000, listDeleted: true });

      expect(["deletedPaths" in plain, skipped.skipped, skipped.deletedPaths]).toEqual([false, true, []]);
    });
  });

  it("caps deletions per call with maxDeletes (leftovers stay for next time)", async () => {
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 6; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { maxCount: 1, maxDeletes: 2 },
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
      { maxCount: 1, minEntries: 10 },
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
      { minFreeBytes: 1 },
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
      { minFreeBytes: Number.MAX_SAFE_INTEGER },
    ); // never satisfiable → evicts everything it is allowed to
    // …which is everything but the newest unit: a retention policy never empties
    // a directory, even under disk pressure. Use removeFiles for that.
    expect(r).toEqual({ scanned: 4, deleted: 3, deletedBytes: 30n, errors: 0, kept: 1 });
  });

  it("applies the most restrictive of several limits together", async () => {
    // 5 files × 10 bytes. maxCount:3 alone keeps 3; maxTotalBytes:25 keeps only 2 → 3 deleted.
    const r = await prune(
      (dir) => {
        for (let i = 0; i < 5; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
      },
      { maxCount: 3, maxTotalBytes: 25 },
    );
    expect(r).toEqual({ scanned: 5, deleted: 3, deletedBytes: 30n, errors: 0, kept: 2 });
  });

  it("removes a read-only file, a folder holding one and a read-only folder, as unlink and rmdir ignore the mode", async () => {
    const dir = freshDir();
    file(dir, "ro.log", 10, 1_000_000);
    chmodSync(join(dir, "ro.log"), 0o444);
    mkdirSync(join(dir, "holds"));
    file(join(dir, "holds"), "ro.txt", 10, 1_000_000);
    chmodSync(join(dir, "holds", "ro.txt"), 0o444);
    mkdirSync(join(dir, "itself"));
    chmodSync(join(dir, "itself"), 0o555);

    const files = await removeFiles(dir, { match: "*.log" });
    const dirs = await removeFiles(dir, { unit: "dir", match: ["holds", "itself"] });

    expect({ files: [files.deleted, files.errors], dirs: [dirs.deleted, dirs.errors], left: readdirSync(dir) }).toEqual(
      {
        files: [1, 0],
        dirs: [2, 0],
        left: [],
      },
    );
  });

  it("removes a link to a folder inside an evicted tree as itself, its target's files untouched", async () => {
    const dir = freshDir();
    const outside = freshDir();
    file(outside, "keep.txt", 10, 1_000_000);
    mkdirSync(join(dir, "unit"));
    file(join(dir, "unit"), "own.txt", 10, 1_000_000);
    symlinkSync(outside, join(dir, "unit", "j"), "junction"); // a junction on Windows, a symlink elsewhere

    const r = await removeFiles(dir, { unit: "dir", match: "unit" });

    expect({ deleted: r.deleted, errors: r.errors, left: readdirSync(dir), outside: readdirSync(outside) }).toEqual({
      deleted: 1,
      errors: 0,
      left: [],
      outside: ["keep.txt"],
    });
  });

  /** CreateFileW on the folder with share mode 0: a lock, not a sweep. */
  const SHARE_NOTHING = [
    "$k = Add-Type -PassThru -Name K -Namespace W -MemberDefinition '[DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode)] public static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);'",
    "$h = $k::CreateFileW($env:UNIT, 1, 0, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)",
    "[Console]::Out.Write('ready'); [Console]::Out.Flush(); Start-Sleep 120",
  ].join("; ");

  it.runIf(process.platform === "win32").each([
    {
      how: "has as its current folder",
      command: process.execPath,
      args: ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
      inUnit: true,
    },
    {
      how: "holds open sharing nothing",
      command: "powershell.exe",
      args: ["-NoProfile", "-Command", SHARE_NOTHING],
      inUnit: false,
    },
  ])(
    "counts a unit another process $how in errors, and removes it once that process ends",
    async ({ command, args, inUnit }) => {
      const dir = freshDir();
      const unit = join(dir, "u");
      mkdirSync(unit);
      file(unit, "f.txt", 10, 1_000_000);
      const child = spawn(command, args, { cwd: inUnit ? unit : dir, env: { ...process.env, UNIT: unit } });
      await new Promise((resolve) => child.stdout.once("data", resolve));

      const held = await removeFiles(dir, { unit: "dir", match: "u", listFailures: true });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
      const freed = await removeFiles(dir, { unit: "dir", match: "u" });

      expect({
        held: [held.deleted, held.errors, held.failures],
        freed: [freed.deleted, freed.errors],
        left: readdirSync(dir),
      }).toEqual({
        held: [0, 1, [{ path: unit, code: "EBUSY" }]],
        freed: [1, 0],
        left: [],
      });
    },
  );

  it.runIf(process.platform === "win32")(
    "counts a unit another sweep is removing in neither result's errors",
    async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "u"));
      for (let i = 0; i < 2000; i++) {
        file(join(dir, "u"), `f${i}.txt`, 10, 1_000_000);
      }

      const pending = removeFiles(dir, { unit: "dir", match: "u" });
      const sync = removeFilesSync(dir, { unit: "dir", match: "u" });
      const async = await pending;

      expect({
        deleted: sync.deleted + async.deleted,
        errors: [sync.errors, async.errors],
        left: readdirSync(dir),
      }).toEqual({
        deleted: 1,
        errors: [0, 0],
        left: [],
      });
    },
  );

  it("counts files it could not unlink as errors, not deleted, and names them with listFailures", async () => {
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
      const failures = ["f0.log", "f1.log"].map((name) => ({ path: join(dir, name), code: "EACCES" }));
      expect(await pruneFiles(dir, { maxCount: 1, listFailures: true })).toEqual({ ...r, failures });
      expect(removeFilesSync(dir, { exclude: "f2.log", listFailures: true })).toEqual({
        ...r,
        scanned: 2,
        kept: 0,
        failures: expect.arrayContaining(failures),
      });
      expect((await pruneFiles(dir, { maxCount: 1, dryRun: true, listFailures: true })).failures).toEqual([]);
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
        { maxCount: 3 },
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
        { maxCount: 1, maxDeletes: 3 },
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
        { maxCount: 1 },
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

  // Claims are process-global and outlive the test file, so every key here is
  // unique — see test/fast-fs-hash/lease/lease.test.ts for the shared-registry trap.
  describe("leaseMs", () => {
    const build = (dir: string): void => {
      for (let i = 0; i < 4; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i);
      }
    };

    const LEASED = { maxCount: 1, leaseMs: 60_000 };

    it("sweeps once per interval and reports the skip", async () => {
      const dir = freshDir();
      build(dir);

      const first = await pruneFiles(dir, LEASED);
      expect(first.deleted).toBe(3);
      expect(first.skipped).toBeUndefined();

      // Re-populate: a second sweep would delete again if it ran.
      build(dir);
      const second = await pruneFiles(dir, LEASED);
      expect(second).toEqual({ scanned: 0, deleted: 0, deletedBytes: 0n, errors: 0, kept: 0, skipped: true });
      expect(readdirSync(dir).length).toBe(4);
    });

    it("sweeps once per interval in the sync variant too", () => {
      const dir = freshDir();
      build(dir);

      expect(pruneFilesSync(dir, LEASED).deleted).toBe(3);
      build(dir);
      expect(pruneFilesSync(dir, LEASED).skipped).toBe(true);
      expect(readdirSync(dir).length).toBe(4);
    });

    it("shares one lease between the sync and async variants", async () => {
      const dir = freshDir();
      build(dir);

      expect((await pruneFiles(dir, LEASED)).deleted).toBe(3);
      expect(pruneFilesSync(dir, LEASED).skipped).toBe(true);
    });

    it("keys on the directory, so distinct dirs do not block each other", async () => {
      const a = freshDir();
      const b = freshDir();
      build(a);
      build(b);

      expect((await pruneFiles(a, LEASED)).deleted).toBe(3);
      expect((await pruneFiles(b, LEASED)).deleted).toBe(3);
      expect((await pruneFiles(a, LEASED)).skipped).toBe(true); // same dir, now leased
    });

    it("keys on the directory, so two policies over one dir take turns unless they name an id", async () => {
      const dir = freshDir();
      build(dir);

      expect((await pruneFiles(dir, { maxCount: 1, leaseMs: 60_000 })).deleted).toBe(3);
      build(dir);
      // A different policy, same directory: the lease is already held.
      expect((await pruneFiles(dir, { maxTotalBytes: 20, leaseMs: 60_000 })).skipped).toBe(true);
      // …until it says which policy it is, which is what `id` is for. Two survive a 20-byte
      // budget over 10-byte files, so this is the byte policy running, not the count one.
      expect((await pruneFiles(dir, { maxTotalBytes: 20, leaseMs: 60_000, id: "other" })).deleted).toBe(2);
    });

    it("never leases a dryRun — it mutates nothing, and the report must always arrive", async () => {
      const dir = freshDir();
      build(dir);

      expect((await pruneFiles(dir, { ...LEASED, dryRun: true })).deleted).toBe(3);
      // Repeatable, and it left the real sweep's lease untaken.
      expect((await pruneFiles(dir, { ...LEASED, dryRun: true })).deleted).toBe(3);
      expect(readdirSync(dir).length).toBe(4);
      expect((await pruneFiles(dir, LEASED)).deleted).toBe(3);
    });

    // Marshalling the options throws before the native call — and the lease is now
    // taken *inside* it, so there is no window in which a JS failure can strand one.
    // Native failures are covered by an RAII guard on the C++ side.
    const boom = (): Parameters<typeof pruneFiles>[1] => ({
      ...LEASED,
      get minEntries(): number {
        throw new Error("boom");
      },
    });

    it("strands no lease when the call throws before the sweep, so the next call retries", async () => {
      const dir = freshDir();
      build(dir);
      expect(() => pruneFiles(dir, boom())).toThrow("boom");

      expect((await pruneFiles(dir, LEASED)).deleted).toBe(3);
    });

    it("strands no lease when the sync call throws", () => {
      const dir = freshDir();
      build(dir);
      expect(() => pruneFilesSync(dir, boom())).toThrow("boom");

      expect(pruneFilesSync(dir, LEASED).deleted).toBe(3);
    });

    it("leaves the lease free when the interval marker skips the sweep", async () => {
      const dir = freshDir();
      build(dir);
      expect((await pruneFiles(dir, { maxCount: 3, minIntervalMs: 60_000 })).deleted).toBe(1);
      expect((await pruneFiles(dir, { ...LEASED, minIntervalMs: 60_000 })).skipped).toBe(true);
      expect((await pruneFiles(dir, LEASED)).deleted).toBe(2);
    });

    it("leases nothing when leaseMs is zero or negative", async () => {
      const dir = freshDir();
      build(dir);
      // Both calls sweeping IS the assertion: a lease would have skipped the second.
      // Deliberately not `leaseCount()` — the registry is process-global and shared
      // across vitest's threads pool, so another test file moves it under us.
      expect((await pruneFiles(dir, { maxCount: 1, leaseMs: 0 })).deleted).toBe(3);
      build(dir);
      expect((await pruneFiles(dir, { maxCount: 1, leaseMs: -1 })).deleted).toBe(3);
    });

    it("holds the lease for leaseMs: Infinity, or any value past the clock's range (once per process)", async () => {
      const skipped: Record<string, boolean | undefined> = {};
      for (const leaseMs of [Number.POSITIVE_INFINITY, 2e13]) {
        const dir = freshDir();
        build(dir);
        await pruneFiles(dir, { maxCount: 1, leaseMs });
        build(dir);
        skipped[String(leaseMs)] = (await pruneFiles(dir, { maxCount: 1, leaseMs })).skipped;
      }
      expect(skipped).toEqual({ Infinity: true, "20000000000000": true });
    });
  });

  // Unlike leaseMs, this one survives a process restart, so it is a marker file's
  // mtime rather than an in-memory claim.
  describe("minIntervalMs", () => {
    const STAMP = ".fast-fs-hash-prune";
    const build = (dir: string): void => {
      for (let i = 0; i < 4; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i);
      }
    };

    it("sweeps once, stamps the directory, then skips", async () => {
      const dir = freshDir();
      build(dir);
      const opts = { maxCount: 1, minIntervalMs: 60_000 };

      expect((await pruneFiles(dir, opts)).deleted).toBe(3);
      expect(existsSync(join(dir, STAMP))).toBe(true);

      build(dir);
      expect((await pruneFiles(dir, opts)).skipped).toBe(true);
      expect(readdirSync(dir).filter((f) => f !== STAMP).length).toBe(4);
    });

    it("holds across processes — a stale stamp is honoured by a caller that never swept", async () => {
      const dir = freshDir();
      build(dir);
      // Stand in for "an earlier process already swept": stamp without sweeping.
      writeFileSync(join(dir, STAMP), "");

      expect((await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 })).skipped).toBe(true);
      expect(readdirSync(dir).filter((f) => f !== STAMP).length).toBe(4);
    });

    it("minIntervalMs: Infinity sweeps once, then always skips", async () => {
      const dir = freshDir();
      build(dir);
      const opts = { maxCount: 1, minIntervalMs: Number.POSITIVE_INFINITY };
      const first = await pruneFiles(dir, opts);
      build(dir);
      expect([first.deleted, (await pruneFiles(dir, opts)).skipped]).toEqual([3, true]);
    });

    it("sweeps when the stamp is in the future (a clock set back, a copied directory)", async () => {
      const dir = freshDir();
      build(dir);
      writeFileSync(join(dir, STAMP), "");
      const tomorrow = Math.floor(Date.now() / 1000) + 86_400;
      utimesSync(join(dir, STAMP), tomorrow, tomorrow);
      const r = await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 });
      expect([r.skipped, r.deleted]).toEqual([undefined, 3]);
    });

    it("never writes through a symlink planted at the stamp's path", async () => {
      const dir = freshDir();
      build(dir);
      const outside = join(freshDir(), "planted.txt");
      symlinkSync(outside, join(dir, STAMP));
      lutimesSync(join(dir, STAMP), 1_000_000, 1_000_000); // the link itself is old: the sweep runs and stamps
      const first = await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 });
      build(dir);
      const second = await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 }); // the link itself was stamped
      expect([first.deleted, second.skipped, existsSync(outside)]).toEqual([3, true, false]);
    });

    it("still skips on a stamp a little in the future (a file server's clock ahead of this machine's)", async () => {
      const dir = freshDir();
      build(dir);
      writeFileSync(join(dir, STAMP), "");
      const soon = Math.floor(Date.now() / 1000) + 5;
      utimesSync(join(dir, STAMP), soon, soon);
      expect((await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 })).skipped).toBe(true);
    });

    it("never gates by the mtime of a symlink's target planted at the stamp's path", async () => {
      const dir = freshDir();
      build(dir);
      const outside = join(freshDir(), "fresh.txt");
      writeFileSync(outside, "");
      symlinkSync(outside, join(dir, STAMP));
      lutimesSync(join(dir, STAMP), 1_000_000, 1_000_000);
      const r = await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 });
      expect([r.skipped, r.deleted]).toEqual([undefined, 3]);
    });

    it("sweeps again once the interval has elapsed", async () => {
      const dir = freshDir();
      build(dir);
      const opts = { maxCount: 1, minIntervalMs: 60_000 };
      expect((await pruneFiles(dir, opts)).deleted).toBe(3);

      // Age the stamp past the window.
      const old = Math.floor(Date.now() / 1000) - 3600;
      utimesSync(join(dir, STAMP), old, old);
      build(dir);
      expect((await pruneFiles(dir, opts)).deleted).toBe(3);
    });

    it("never deletes its own stamp — it is hidden, and prune skips hidden by default", async () => {
      const dir = freshDir();
      build(dir);
      await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000 });
      // A wide-open sweep that would otherwise take everything.
      const old = Math.floor(Date.now() / 1000) - 3600;
      utimesSync(join(dir, STAMP), old, old);
      await pruneFiles(dir, { match: "*", maxCount: 0, maxAgeMs: 1, minIntervalMs: 60_000 });
      expect(existsSync(join(dir, STAMP))).toBe(true);
    });

    it("never takes its markers for candidates, hidden files included", async () => {
      const dir = freshDir();
      file(dir, "old.bin", 100, 1_000_000);
      file(dir, "new.bin", 100, 1_000_100);
      const yesterday = Math.floor(Date.now() / 1000) - 86_400;
      file(dir, `${STAMP}.p`, 0, yesterday);
      file(dir, STAMP, 0, yesterday);
      file(dir, `${STAMP}s`, 100, 1_000_050); // a look-alike, not a marker

      const r = await pruneFiles(dir, { id: "p", minIntervalMs: 3_600_000, maxTotalBytes: 50, skipHidden: false });
      expect(r).toEqual({ scanned: 3, deleted: 2, deletedBytes: 200n, errors: 0, kept: 1 });
      expect(readdirSync(dir).sort()).toEqual([STAMP, `${STAMP}.p`, "new.bin"]);
    });

    it("does not read or write the stamp for a dryRun", async () => {
      const dir = freshDir();
      build(dir);
      const r = await pruneFiles(dir, { maxCount: 1, minIntervalMs: 60_000, dryRun: true });
      expect(r.deleted).toBe(3);
      expect(r.skipped).toBeUndefined();
      expect(existsSync(join(dir, STAMP))).toBe(false);
    });

    it("agrees between the sync and async variants", () => {
      const dir = freshDir();
      build(dir);
      const opts = { maxCount: 1, minIntervalMs: 60_000 };
      expect(pruneFilesSync(dir, opts).deleted).toBe(3);
      build(dir);
      expect(pruneFilesSync(dir, opts).skipped).toBe(true);
    });

    it("does not stamp when the interval is off", async () => {
      const dir = freshDir();
      build(dir);
      await pruneFiles(dir, { maxCount: 1 });
      expect(existsSync(join(dir, STAMP))).toBe(false);
    });
  });

  describe("exclude", () => {
    it("drops matches from the candidate set, so the budget applies to what is left", async () => {
      const r = await prune(
        (dir) => {
          for (let i = 0; i < 4; i++) {
            file(dir, `f${i}.log`, 10, 1_000_000 + i);
          }
          for (let i = 0; i < 3; i++) {
            file(dir, `mine${i}.log`, 10, 1_000_000 + i);
          }
        },
        { maxCount: 2, exclude: "mine*" },
      );
      // Never candidates at all: not scanned, not counted against the budget, not deleted.
      expect(r).toEqual({ scanned: 4, deleted: 2, deletedBytes: 20n, errors: 0, kept: 2 });
    });

    it("wins over match", async () => {
      const dir = freshDir();
      file(dir, "a.log", 10, 1_000_000);
      file(dir, "b.log", 10, 1_000_001);
      await pruneFiles(dir, { match: "*.log", exclude: "b.*", maxAgeMs: 1_000, keepNewest: false });
      expect(readdirSync(dir).sort()).toEqual(["b.log"]);
    });

    it("and match read a ** within a name as a *, as git does", async () => {
      const dir = freshDir();
      for (const name of ["a.log", "b.log", "c.txt"]) {
        file(dir, name, 10, 1_000_000);
      }
      await pruneFiles(dir, { match: "**.log", exclude: "b**", maxAgeMs: 1_000, keepNewest: false });
      expect(readdirSync(dir).sort()).toEqual(["b.log", "c.txt"]);
    });
  });

  describe("keepNewest", () => {
    it("false lets a policy empty the directory, for candidates that are dead rather than surplus", async () => {
      const r = await prune(
        (dir) => {
          for (let i = 0; i < 3; i++) {
            file(dir, `f${i}.log`, 10, 1_000_000 + i);
          }
        },
        { maxCount: 0, maxAgeMs: 1_000, keepNewest: false },
      );
      expect(r.deleted).toBe(3);
      expect(r.kept).toBe(0);
    });

    it("false still honours keep and the minAgeMs floor", async () => {
      const dir = freshDir();
      file(dir, "old.log", 10, 1_000_000);
      file(dir, "pinned.log", 10, 1_000_001);
      writeFileSync(join(dir, "fresh.log"), "x"); // written now, so inside minAgeMs
      await pruneFiles(dir, {
        match: "*.log",
        maxAgeMs: 1_000,
        minAgeMs: 60_000,
        keep: ["pinned.log"],
        keepNewest: false,
      });
      expect(readdirSync(dir).sort()).toEqual(["fresh.log", "pinned.log"]);
    });
  });

  describe("never deleting live artifacts", () => {
    it("keeps the newest file of a folder given twice, by one spelling or through a link", async () => {
      const left: Record<string, string[]> = {};
      for (const how of ["same", "link"]) {
        const [dir, before, after] = [freshDir(), freshDir(), freshDir()];
        for (let i = 0; i < 4; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
        file(before, "b.log", 10, 900_000);
        file(after, "a.log", 10, 900_000);
        const alias = how === "same" ? dir : `${dir}-link`;
        if (how === "link") {
          symlinkSync(dir, alias);
        }
        const r = pruneFilesSync([dir, before, alias, after], { maxCount: 1 });
        left[how] = [...readdirSync(dir), ...readdirSync(before), ...readdirSync(after), `deleted ${r.deleted}`];
      }
      expect(left).toEqual({ same: ["f3.log", "deleted 5"], link: ["f3.log", "deleted 5"] });
    });

    it("keeps the newest folder of a root given twice, with unit: dir", () => {
      const dir = freshDir();
      for (let i = 0; i < 3; i++) {
        mkdirSync(join(dir, `d${i}`));
        file(join(dir, `d${i}`), "x", 10, 1_000_000 + i);
        utimesSync(join(dir, `d${i}`), 1_000_000 + i, 1_000_000 + i);
      }
      const r = pruneFilesSync([dir, dir], { unit: "dir", maxCount: 1 });
      expect([readdirSync(dir), r.deleted]).toEqual([["d2"], 2]);
    });

    it("always keeps the newest unit, however small the budget", async () => {
      // A byte budget below one artifact must not empty the cache it exists to bound.
      const r = await prune(
        (dir) => {
          for (let i = 0; i < 4; i++) {
            file(dir, `f${i}.bin`, 100, 1_000_000 + i);
          }
        },
        { maxTotalBytes: 10 },
      );
      expect(r.deleted).toBe(3);
      expect(r.kept).toBe(1);
    });

    it("keeps the newest unit even at maxCount 0", async () => {
      const r = await prune(
        (dir) => {
          for (let i = 0; i < 3; i++) {
            file(dir, `f${i}.log`, 10, 1_000_000 + i);
          }
        },
        { maxCount: 0, maxAgeMs: 1 }, // "everything is too old"
      );
      expect(r.kept).toBe(1);
    });

    it("still deletes everything via removeFiles — the invariant is prune-only", async () => {
      const dir = freshDir();
      for (let i = 0; i < 3; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i);
      }
      expect((await removeFiles(dir, { match: "*.log" })).deleted).toBe(3);
      expect(readdirSync(dir)).toEqual([]);
    });

    it("keep pins a unit the budget would otherwise evict", async () => {
      const dir = freshDir();
      for (let i = 0; i < 5; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i); // f0 oldest
      }
      // maxCount 1 would leave only f4; pin the two oldest.
      const r = await pruneFiles(dir, { maxCount: 1, keep: ["f0.log", "f1.log"] });
      expect(r.deleted).toBe(2);
      expect(readdirSync(dir).sort()).toEqual(["f0.log", "f1.log", "f4.log"]);
    });

    it("keep pins the whole unit, so sidecars are never torn apart", async () => {
      const dir = freshDir();
      file(dir, "old.mjs", 10, 1_000_000);
      file(dir, "old.mjs.map", 3, 1_000_000);
      file(dir, "new.mjs", 10, 1_000_100);
      file(dir, "new.mjs.map", 3, 1_000_100);
      // Naming only the .mjs must save its .map too.
      const r = await pruneFiles(dir, { group: [".mjs", ".mjs.map"], maxCount: 1, keep: "old.mjs" });
      expect(r.deleted).toBe(0);
      expect(readdirSync(dir).sort()).toEqual(["new.mjs", "new.mjs.map", "old.mjs", "old.mjs.map"]);
    });

    it("ignores keep names that are not in the directory", async () => {
      const r = await prune(
        (dir) => {
          for (let i = 0; i < 4; i++) {
            file(dir, `f${i}.log`, 10, 1_000_000 + i);
          }
        },
        { maxCount: 1, keep: ["nope.log"] },
      );
      expect(r.deleted).toBe(3);
    });

    it("minAgeMs protects fresh units from the count budget", async () => {
      const dir = freshDir();
      const nowSec = Math.floor(Date.now() / 1000);
      const oldSec = nowSec - 3600;
      file(dir, "stale-a.log", 10, oldSec);
      file(dir, "stale-b.log", 10, oldSec + 1);
      file(dir, "fresh-a.log", 10, nowSec);
      file(dir, "fresh-b.log", 10, nowSec);
      // maxCount 1 would keep only the newest; the floor saves both fresh ones.
      const r = await pruneFiles(dir, { maxCount: 1, minAgeMs: 60_000 });
      expect(r.deleted).toBe(2);
      expect(readdirSync(dir).sort()).toEqual(["fresh-a.log", "fresh-b.log"]);
    });

    it("minAgeMs does not stop maxAgeMs from reaping genuinely old units", async () => {
      const dir = freshDir();
      const nowSec = Math.floor(Date.now() / 1000);
      file(dir, "stale.log", 10, nowSec - 3600);
      file(dir, "fresh.log", 10, nowSec);
      const r = await pruneFiles(dir, { maxAgeMs: 60_000, minAgeMs: 60_000 });
      expect(r.deleted).toBe(1);
      expect(readdirSync(dir)).toEqual(["fresh.log"]);
    });

    it("a minAgeMs reaching past 1970 (protect forever) keeps every file", async () => {
      const deleted: Record<string, number> = {};
      for (const minAgeMs of [100 * 365 * 86_400_000, Number.POSITIVE_INFINITY]) {
        const dir = freshDir();
        for (let i = 0; i < 4; i++) {
          file(dir, `f${i}.log`, 10, 1_000_000 + i);
        }
        deleted[String(minAgeMs)] = (await pruneFiles(dir, { maxCount: 1, minAgeMs })).deleted;
      }
      expect(deleted).toEqual({ "3153600000000": 0, Infinity: 0 });
    });

    it("a budget of Infinity is no limit", async () => {
      const dir = freshDir();
      for (let i = 0; i < 4; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i);
      }
      const inf = Number.POSITIVE_INFINITY;
      const r = await pruneFiles(dir, { maxCount: inf, maxTotalBytes: inf, keepNewest: false });
      expect([r.scanned, r.kept, r.deleted, readdirSync(dir).length]).toEqual([4, 4, 0, 4]);
    });

    it("a minEntries of Infinity never sweeps", async () => {
      const dir = freshDir();
      for (let i = 0; i < 4; i++) {
        file(dir, `f${i}.log`, 10, 1_000_000 + i);
      }
      const r = await pruneFiles(dir, { maxCount: 1, minEntries: Number.POSITIVE_INFINITY });
      expect([r.scanned, r.deleted, readdirSync(dir).length]).toEqual([0, 0, 4]);
    });
  });
});
