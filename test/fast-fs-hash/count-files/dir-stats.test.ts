/**
 * dirStats / dirStatsSync — count entries (broken into files/dirs/others) and
 * sum regular-file sizes as a bigint. Default counts every entry; onlyFiles /
 * skipHidden narrow. Sync and async must agree; totals cross-checked vs known sizes.
 */

import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { dirStats, dirStatsSync } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "dir-stats");

// Known sizes — root: a.ts=10, b.ts=20, c.js=5, sub/(dir) ; sub: d.ts=100, e.js=3
function file(name: string, size: number): void {
  writeFileSync(join(TMP_DIR, name), Buffer.alloc(size, 0x61));
}

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(join(TMP_DIR, "sub"), { recursive: true });
  file("a.ts", 10);
  file("b.ts", 20);
  file("c.js", 5);
  file(join("sub", "d.ts"), 100);
  file(join("sub", "e.js"), 3);
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

type Stats = { count: number; files: number; dirs: number; others: number; bytes: bigint };

/** Assert dirStats (async) and dirStatsSync agree, and return the result. */
async function stats(dir: Parameters<typeof dirStats>[0], options?: Parameters<typeof dirStats>[1]): Promise<Stats> {
  const [a, s] = [await dirStats(dir, options), dirStatsSync(dir, options)];
  expect(a).toEqual(s);
  return a;
}

describe("dirStats", () => {
  it("breaks the count into files/dirs/others and sums file sizes (default: all entries)", async () => {
    const r = await stats(TMP_DIR);
    expect(r).toEqual({ count: 4, files: 3, dirs: 1, others: 0, bytes: 35n }); // a b c + sub
    expect(typeof r.bytes).toBe("bigint");
  });

  it("onlyFiles restricts to regular files (no dir in the count)", async () => {
    expect(await stats(TMP_DIR, { onlyFiles: true })).toEqual({ count: 3, files: 3, dirs: 0, others: 0, bytes: 35n });
  });

  it("honors an extension filter", async () => {
    expect(await stats(TMP_DIR, { extensions: "ts" })).toEqual({ count: 2, files: 2, dirs: 0, others: 0, bytes: 30n });
    expect(await stats(TMP_DIR, { extensions: "js" })).toEqual({ count: 1, files: 1, dirs: 0, others: 0, bytes: 5n });
  });

  it("honors a glob filter", async () => {
    expect(await stats(TMP_DIR, { match: "a.*" })).toEqual({ count: 1, files: 1, dirs: 0, others: 0, bytes: 10n });
  });

  it("honors an exclude filter, which outranks the include filters", async () => {
    expect(await stats(TMP_DIR, { match: "*.ts", exclude: "b.*" })).toEqual({
      count: 1,
      files: 1,
      dirs: 0,
      others: 0,
      bytes: 10n,
    });
    // Excluded entries are not candidates at all, so their bytes leave the sum too.
    expect(await stats(TMP_DIR, { exclude: ["a.ts", "sub"] })).toEqual({
      count: 2,
      files: 2,
      dirs: 0,
      others: 0,
      bytes: 25n,
    });
  });

  it("recurses and sums the whole tree", async () => {
    // root: a b c sub ; sub: d e
    expect(await stats(TMP_DIR, { recursive: true })).toEqual({
      count: 6,
      files: 5,
      dirs: 1,
      others: 0,
      bytes: 138n, // 35 + 100 + 3
    });
    expect(await stats(TMP_DIR, { recursive: true, extensions: "ts" })).toEqual({
      count: 3,
      files: 3,
      dirs: 0,
      others: 0,
      bytes: 130n, // 10 + 20 + 100
    });
  });

  it("does not walk an excluded directory, so its bytes never enter the sum", async () => {
    expect(await stats(TMP_DIR, { recursive: true, exclude: "sub" })).toEqual({
      count: 3,
      files: 3,
      dirs: 0,
      others: 0,
      bytes: 35n, // sub/d.ts's 100 bytes are not merely uncounted — the directory is never read
    });
  });

  it("sums across an array of directories", async () => {
    const sub = join(TMP_DIR, "sub");
    expect(await stats([TMP_DIR, sub])).toEqual({ count: 6, files: 5, dirs: 1, others: 0, bytes: 138n });
  });

  it("caps the count at max (bytes is the sum of whatever was counted)", async () => {
    const r = await stats(TMP_DIR, { max: 2 });
    expect([r.count, r.files + r.dirs + r.others]).toEqual([2, 2]);
    expect(r.bytes).toBeGreaterThanOrEqual(0n);
    expect(r.bytes).toBeLessThanOrEqual(35n);
  });

  it("applies max as a shared budget across an array of directories, recursing too", async () => {
    const sub = join(TMP_DIR, "sub");
    const shared = await stats([TMP_DIR, sub], { max: 5 });
    const deep = await stats(TMP_DIR, { max: 5, recursive: true });
    expect([shared.count, shared.files + shared.dirs + shared.others, deep.count]).toEqual([5, 5, 5]);
  });

  it("stops at max reached on a folder, never walking the subfolders it listed", async () => {
    const tree = `${TMP_DIR}-only-folders`;
    rmSync(tree, { recursive: true, force: true });
    for (const d of ["d0", "d1"]) {
      mkdirSync(join(tree, d), { recursive: true });
      writeFileSync(join(tree, d, "x"), "x");
      writeFileSync(join(tree, d, "y"), "y");
    }
    try {
      expect(await stats(tree, { max: 1, recursive: true })).toMatchObject({ count: 1, dirs: 1 });
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it("follows a root that is a symlink to a folder", async () => {
    const link = `${TMP_DIR}-root-link`;
    rmSync(link, { force: true });
    symlinkSync(TMP_DIR, link);
    try {
      expect(await stats(link, { recursive: true })).toEqual(await stats(TMP_DIR, { recursive: true }));
    } finally {
      rmSync(link, { force: true });
    }
  });

  // On macOS the scan reads name+type+size straight from getattrlistbulk rather
  // than readdir + one lstat per file. These pin the classification that path has
  // to reproduce: a symlink is `others` (never followed, so its target's bytes are
  // not counted) and dot-entries obey skipHidden.
  describe("entry classification (bulk-scan parity)", () => {
    // Its own tree, not a child of TMP_DIR — nesting it there would silently
    // change the entry counts every test above asserts.
    const D = tmpRoot(join(__dirname, ".."), "dir-stats-classify");

    beforeAll(() => {
      rmSync(D, { recursive: true, force: true });
      mkdirSync(join(D, "realdir"), { recursive: true });
      writeFileSync(join(D, "plain.ts"), Buffer.alloc(40, 0x61));
      writeFileSync(join(D, ".hidden.ts"), Buffer.alloc(7, 0x61));
      symlinkSync(join(D, "plain.ts"), join(D, "link-to-file"));
      symlinkSync(join(D, "realdir"), join(D, "link-to-dir"));
    });

    afterAll(() => {
      rmSync(D, { recursive: true, force: true });
    });

    it("counts symlinks as others and excludes their targets from bytes", async () => {
      // 2 symlinks + 1 dir + 2 files (incl. the dotfile); bytes = 40 + 7 only.
      expect(await stats(D)).toEqual({ count: 5, files: 2, dirs: 1, others: 2, bytes: 47n });
    });

    it("skipHidden drops dot-entries without disturbing the other tallies", async () => {
      expect(await stats(D, { skipHidden: true })).toEqual({
        count: 4,
        files: 1,
        dirs: 1,
        others: 2,
        bytes: 40n,
      });
    });

    it("onlyFiles excludes symlinks (a symlink is not a regular file)", async () => {
      expect(await stats(D, { onlyFiles: true })).toEqual({ count: 2, files: 2, dirs: 0, others: 0, bytes: 47n });
    });

    it("never descends a symlinked directory when recursing", async () => {
      // realdir is empty, so recursion adds nothing; following link-to-dir would
      // re-count the whole subtree.
      expect(await stats(D, { recursive: true })).toEqual({ count: 5, files: 2, dirs: 1, others: 2, bytes: 47n });
    });
  });

  it("returns all zeros for a missing or empty directory", async () => {
    const zero = { count: 0, files: 0, dirs: 0, others: 0, bytes: 0n };
    expect(await stats(join(TMP_DIR, "nope"))).toEqual(zero);
    const empty = join(TMP_DIR, "empty");
    mkdirSync(empty, { recursive: true });
    expect(await stats(empty)).toEqual(zero);
    rmSync(empty, { recursive: true, force: true });
  });

  it("throws synchronously on a non-string directory", () => {
    // @ts-expect-error deliberate wrong type
    expect(() => dirStats(123)).toThrow();
    // @ts-expect-error deliberate wrong type
    expect(() => dirStatsSync(123)).toThrow();
  });
});
