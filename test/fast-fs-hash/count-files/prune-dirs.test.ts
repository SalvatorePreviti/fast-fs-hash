/**
 * pruneFiles with `unit: "dir"` — the candidates are the direct subdirectories and
 * each is evicted with its whole tree. The retention policy is the file mode's, so
 * this covers what differs: what counts as a candidate, what a symlink does, how
 * bytes are measured, and that `id` lets two policies share one directory.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pruneFiles, pruneFilesSync } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot("prune-dirs");

let seq = 0;
/** Fresh empty root for one test. */
function freshRoot(): string {
  const dir = join(ROOT, `case-${seq++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A subdirectory holding `files` × `size` bytes, its whole tree stamped with an explicit mtime for ordering, and
 * again by {@link touch} for anything added afterwards: a unit's age is the newest mtime in its tree.
 */
function unit(root: string, name: string, files: number, size: number, mtimeSec: number): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < files; i++) {
    writeFileSync(join(dir, `e${i}`), Buffer.alloc(size, 0x61));
  }
  return touch(dir, mtimeSec);
}

/** Stamp `dir` and everything under it, symlinks left alone. */
function touch(dir: string, mtimeSec: number): string {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      touch(p, mtimeSec);
    } else if (e.isFile()) {
      utimesSync(p, mtimeSec, mtimeSec);
    }
  }
  utimesSync(dir, mtimeSec, mtimeSec);
  return dir;
}

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const DIRS = { unit: "dir" } as const;

describe("pruneFiles unit: dir", () => {
  it("keeps the newest maxCount directories and removes the rest with their contents", async () => {
    const root = freshRoot();
    for (let i = 0; i < 4; i++) {
      unit(root, `d${i}`, 3, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(root, { ...DIRS, maxCount: 2 });
    expect(r).toEqual({ scanned: 4, deleted: 2, deletedBytes: 60n, errors: 0, kept: 2 });
    expect(readdirSync(root).sort()).toEqual(["d2", "d3"]);
  });

  it("removes nested trees whole, counting every file's bytes", async () => {
    const root = freshRoot();
    const stale = unit(root, "stale", 1, 10, 1_000_000);
    mkdirSync(join(stale, "a", "b"), { recursive: true });
    writeFileSync(join(stale, "a", "deep"), Buffer.alloc(5, 0x61));
    writeFileSync(join(stale, "a", "b", "deeper"), Buffer.alloc(7, 0x61));
    touch(stale, 1_000_000);
    unit(root, "live", 1, 10, 1_000_100);

    const r = await pruneFiles(root, { ...DIRS, maxCount: 1 });
    expect(r.deleted).toBe(1);
    expect(r.deletedBytes).toBe(22n);
    expect(readdirSync(root)).toEqual(["live"]);
  });

  it("reports what a dryRun would take without touching the tree", async () => {
    const root = freshRoot();
    for (let i = 0; i < 3; i++) {
      unit(root, `d${i}`, 2, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(root, { ...DIRS, maxCount: 1, dryRun: true });
    expect(r).toEqual({ scanned: 3, deleted: 2, deletedBytes: 40n, errors: 0, kept: 1 });
    expect(readdirSync(root).sort()).toEqual(["d0", "d1", "d2"]);
  });

  it("keep pins a directory the budget would evict", async () => {
    const root = freshRoot();
    for (let i = 0; i < 4; i++) {
      unit(root, `d${i}`, 1, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(root, { ...DIRS, maxCount: 1, keep: "d0" });
    expect(r.deleted).toBe(2);
    expect(readdirSync(root).sort()).toEqual(["d0", "d3"]);
  });

  it("never evicts the newest directory, whatever the policy says", async () => {
    const root = freshRoot();
    unit(root, "only", 1, 10, 1_000_000);
    unit(root, "older", 1, 10, 999_000);
    const r = await pruneFiles(root, { ...DIRS, maxCount: 0, maxAgeMs: 1 });
    expect(r.deleted).toBe(1);
    expect(readdirSync(root)).toEqual(["only"]);
  });

  it("takes the loose files in the root for neither a candidate nor a casualty", async () => {
    const root = freshRoot();
    writeFileSync(join(root, "loose.log"), "x");
    for (let i = 0; i < 3; i++) {
      unit(root, `d${i}`, 1, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(root, { ...DIRS, maxCount: 1 });
    expect(r.scanned).toBe(3);
    expect(readdirSync(root).sort()).toEqual(["d2", "loose.log"]);
  });

  it("leaves a symlinked directory and its target alone", async () => {
    const root = freshRoot();
    const outside = join(ROOT, `outside-${seq++}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "precious"), "x");
    symlinkSync(outside, join(root, "aaa-link"), "dir");
    for (let i = 0; i < 3; i++) {
      unit(root, `d${i}`, 1, 10, 1_000_000 + i);
    }
    const r = await pruneFiles(root, { ...DIRS, maxCount: 1 });
    // The link is not a candidate, so only the two stale real directories go.
    expect(r.deleted).toBe(2);
    expect(existsSync(join(outside, "precious"))).toBe(true);
    expect(readdirSync(root).sort()).toEqual(["aaa-link", "d2"]);
  });

  it("unlinks a symlink inside an evicted tree without following it", async () => {
    const root = freshRoot();
    const outside = join(ROOT, `outside-${seq++}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "precious"), "x");
    const stale = unit(root, "stale", 1, 10, 1_000_000);
    symlinkSync(outside, join(stale, "link"), "dir");
    touch(stale, 1_000_000);
    unit(root, "live", 1, 10, 1_000_100);

    expect((await pruneFiles(root, { ...DIRS, maxCount: 1 })).deleted).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(outside, "precious"))).toBe(true);
  });

  it("measures a byte budget from the tree, not the directory inode", async () => {
    const root = freshRoot();
    unit(root, "big", 10, 100, 1_000_000); // 1000 bytes
    unit(root, "live", 1, 10, 1_000_100);
    const r = await pruneFiles(root, { ...DIRS, maxTotalBytes: 500 });
    expect(r.deleted).toBe(1);
    expect(r.deletedBytes).toBe(1000n);
    expect(readdirSync(root)).toEqual(["live"]);
  });

  it("evicts by age, with minAgeMs as the floor", async () => {
    const root = freshRoot();
    const nowSec = Math.floor(Date.now() / 1000);
    unit(root, "stale", 1, 10, nowSec - 3600);
    unit(root, "fresh", 1, 10, nowSec);
    unit(root, "newest", 1, 10, nowSec);
    const r = await pruneFiles(root, { ...DIRS, maxAgeMs: 60_000, minAgeMs: 60_000 });
    expect(r.deleted).toBe(1);
    expect(readdirSync(root).sort()).toEqual(["fresh", "newest"]);
  });

  it("ages a directory by the newest file in its tree, not its own mtime", async () => {
    const root = freshRoot();
    const nowSec = Math.floor(Date.now() / 1000);
    const day = 86_400;
    unit(root, "stale", 1, 10, nowSec - 40 * day);
    const rebuilt = unit(root, "rebuilt", 1, 10, nowSec - 40 * day);
    mkdirSync(join(rebuilt, "dist"));
    writeFileSync(join(rebuilt, "dist", "out.js"), "x");
    touch(join(rebuilt, "dist"), nowSec);
    utimesSync(rebuilt, nowSec - 40 * day, nowSec - 40 * day);
    unit(root, "older", 1, 10, nowSec - 39 * day);

    const r = await pruneFiles(root, { ...DIRS, maxAgeMs: 30 * day * 1000 });
    expect(r.deleted).toBe(2);
    expect(readdirSync(root)).toEqual(["rebuilt"]);
  });

  it("keeps a directory whose tree is younger than minAgeMs under a count budget", async () => {
    const root = freshRoot();
    const nowSec = Math.floor(Date.now() / 1000);
    const day = 86_400;
    const rebuilt = unit(root, "rebuilt", 1, 10, nowSec - 40 * day);
    writeFileSync(join(rebuilt, "e0"), "rewritten in place");
    utimesSync(rebuilt, nowSec - 40 * day, nowSec - 40 * day);
    unit(root, "older", 1, 10, nowSec - 39 * day);

    const r = await pruneFiles(root, { ...DIRS, maxCount: 1, minAgeMs: day * 1000 });
    expect(r.deleted).toBe(1);
    expect(readdirSync(root)).toEqual(["rebuilt"]);
  });

  it("keeps the directory with the newest tree under disk pressure", async () => {
    const root = freshRoot();
    const nowSec = Math.floor(Date.now() / 1000);
    const day = 86_400;
    const rebuilt = unit(root, "rebuilt", 1, 10, nowSec - 40 * day);
    writeFileSync(join(rebuilt, "e0"), "rewritten in place");
    utimesSync(rebuilt, nowSec - 40 * day, nowSec - 40 * day);
    unit(root, "older", 1, 10, nowSec - 39 * day);

    const r = await pruneFiles(root, { ...DIRS, minFreeBytes: Number.MAX_SAFE_INTEGER, dryRun: true });
    expect(r.deleted).toBe(1);
    const kept = await pruneFiles(root, { ...DIRS, minFreeBytes: Number.MAX_SAFE_INTEGER });
    expect([kept.deleted, readdirSync(root)]).toEqual([1, ["rebuilt"]]);
  });

  it("ages a directory by a subdirectory changed inside it", async () => {
    const root = freshRoot();
    const nowSec = Math.floor(Date.now() / 1000);
    const day = 86_400;
    const emptied = unit(root, "emptied", 1, 10, nowSec - 40 * day);
    mkdirSync(join(emptied, "sub"));
    touch(emptied, nowSec - 40 * day);
    utimesSync(join(emptied, "sub"), nowSec, nowSec); // a file deleted from it just now
    unit(root, "stale", 1, 10, nowSec - 39 * day);

    const r = await pruneFiles(root, { ...DIRS, maxAgeMs: 30 * day * 1000 });
    expect(r.deleted).toBe(1);
    expect(readdirSync(root)).toEqual(["emptied"]);
  });

  it("removes a tree of any depth", async () => {
    const root = freshRoot();
    const stale = unit(root, "stale", 1, 10, 1_000_000);
    const deepest = join(stale, ...Array.from({ length: 40 }, () => "n"));
    mkdirSync(deepest, { recursive: true });
    writeFileSync(join(deepest, "leaf"), Buffer.alloc(5, 0x61));
    touch(stale, 1_000_000);
    unit(root, "live", 1, 10, 1_000_100);

    const r = await pruneFiles(root, { ...DIRS, maxCount: 1 });
    expect(r).toEqual({ scanned: 2, deleted: 1, deletedBytes: 15n, errors: 0, kept: 1 });
    expect(readdirSync(root)).toEqual(["live"]);
  });

  it("measures a byte budget through a tree of any depth", async () => {
    const root = freshRoot();
    const deep = unit(root, "deep", 0, 0, 1_000_000);
    const deepest = join(deep, ...Array.from({ length: 40 }, () => "n"));
    mkdirSync(deepest, { recursive: true });
    writeFileSync(join(deepest, "big"), Buffer.alloc(1000, 0x61));
    touch(deep, 1_000_000);
    unit(root, "live", 1, 10, 1_000_100);

    const r = await pruneFiles(root, { ...DIRS, maxTotalBytes: 500 });
    expect(r).toEqual({ scanned: 2, deleted: 1, deletedBytes: 1000n, errors: 0, kept: 1 });
    expect(readdirSync(root)).toEqual(["live"]);
  });

  // Permission bits do not stop root, and Windows ignores them on directories.
  const POSIX_USER = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!POSIX_USER)(
    "counts in deletedBytes only the files it could remove, and names the unit with why",
    async () => {
      const root = freshRoot();
      const stale = unit(root, "stale", 1, 10, 1_000_000);
      const readOnly = join(stale, "ro");
      mkdirSync(readOnly);
      writeFileSync(join(readOnly, "stuck"), Buffer.alloc(7, 0x61));
      touch(stale, 1_000_000);
      unit(root, "live", 1, 10, 1_000_100);

      chmodSync(readOnly, 0o555);
      try {
        const r = await pruneFiles(root, { ...DIRS, maxCount: 1, listFailures: true });
        const failures = [{ path: stale, code: "EACCES" }];
        expect(r).toEqual({ scanned: 2, deleted: 0, deletedBytes: 10n, errors: 1, kept: 1, failures });
        expect(existsSync(join(readOnly, "stuck"))).toBe(true);
      } finally {
        chmodSync(readOnly, 0o755);
      }
    },
  );

  it.skipIf(!POSIX_USER)("names a unit it cannot open, read into or empty, with why", async () => {
    // the folder that refuses, "" for the unit itself, and its mode
    for (const [refusing, mode] of [
      ["", 0],
      ["sub", 0],
      ["sub", 0o555],
    ] as const) {
      const root = freshRoot();
      const stale = unit(root, "stale", 1, 10, 1_000_000);
      mkdirSync(join(stale, "sub/empty"), { recursive: true });
      touch(stale, 1_000_000);
      unit(root, "live", 1, 10, 1_000_100);

      chmodSync(join(stale, refusing), mode);
      try {
        const r = await pruneFiles(root, { ...DIRS, maxCount: 1, listFailures: true });
        expect(r).toMatchObject({ deleted: 0, errors: 1, failures: [{ path: stale, code: "EACCES" }] });
      } finally {
        chmodSync(join(stale, refusing), 0o755);
      }
    }
  });

  it.runIf(process.platform === "darwin" && POSIX_USER)("names a unit with the first of its errors", async () => {
    const root = freshRoot();
    const stale = unit(root, "stale", 1, 10, 1_000_000);
    const locked = join(stale, "locked");
    mkdirSync(locked);
    const fixed = join(
      stale,
      readdirSync(stale).find((name) => name !== "locked")!,
    );
    touch(stale, 1_000_000);
    unit(root, "live", 1, 10, 1_000_100);

    execFileSync("chflags", ["uchg", fixed]);
    chmodSync(locked, 0);
    try {
      const r = await pruneFiles(root, { ...DIRS, maxCount: 1, listFailures: true });
      expect(r.failures).toEqual([{ path: stale, code: "EPERM" }]);
    } finally {
      chmodSync(locked, 0o755);
      execFileSync("chflags", ["nouchg", fixed]);
    }
  });

  it.skipIf(!POSIX_USER)("never reports errors from a dryRun, even over an unreadable subdirectory", async () => {
    const root = freshRoot();
    const stale = unit(root, "stale", 1, 10, 1_000_000);
    const locked = join(stale, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "hidden"), Buffer.alloc(7, 0x61));
    touch(stale, 1_000_000);
    unit(root, "live", 1, 10, 1_000_100);

    chmodSync(locked, 0o000);
    try {
      const r = await pruneFiles(root, { ...DIRS, maxCount: 1, dryRun: true });
      expect(r).toEqual({ scanned: 2, deleted: 1, deletedBytes: 10n, errors: 0, kept: 1 });
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("agrees between the sync and async variants", () => {
    const root = freshRoot();
    for (let i = 0; i < 4; i++) {
      unit(root, `d${i}`, 3, 10, 1_000_000 + i);
    }
    expect(pruneFilesSync(root, { ...DIRS, maxCount: 2 })).toEqual({
      scanned: 4,
      deleted: 2,
      deletedBytes: 60n,
      errors: 0,
      kept: 2,
    });
  });
});

// The gates are keyed on the directory, so without an id the first policy to sweep
// silences every other policy over the same directory for its whole interval.
describe("id", () => {
  it("gives each policy its own interval marker, so both sweep", async () => {
    const root = freshRoot();
    for (let i = 0; i < 3; i++) {
      unit(root, `d${i}`, 1, 10, 1_000_000 + i);
    }
    writeFileSync(join(root, "a.log"), "x");
    writeFileSync(join(root, "b.log"), "y");

    const gated = { minIntervalMs: 60_000, leaseMs: 60_000 };
    const dirs = await pruneFiles(root, { ...DIRS, ...gated, id: "dirs", maxCount: 1 });
    const files = await pruneFiles(root, { ...gated, id: "files", match: "*.log", maxCount: 1 });

    expect(dirs.deleted).toBe(2);
    expect(files.deleted).toBe(1);
    expect(existsSync(join(root, ".fast-fs-hash-prune.dirs"))).toBe(true);
    expect(existsSync(join(root, ".fast-fs-hash-prune.files"))).toBe(true);
  });

  it("still gates a repeat of the same policy", async () => {
    const root = freshRoot();
    for (let i = 0; i < 3; i++) {
      unit(root, `d${i}`, 1, 10, 1_000_000 + i);
    }
    const opts = { ...DIRS, id: "dirs", minIntervalMs: 60_000, maxCount: 1 };
    expect((await pruneFiles(root, opts)).deleted).toBe(2);
    for (let i = 3; i < 6; i++) {
      unit(root, `d${i}`, 1, 10, 1_000_000 + i);
    }
    expect((await pruneFiles(root, opts)).skipped).toBe(true);
  });
});
