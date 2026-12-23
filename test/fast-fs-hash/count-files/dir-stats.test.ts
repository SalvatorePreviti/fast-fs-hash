/**
 * dirStats / dirStatsSync — count entries (broken into files/dirs/others) and
 * sum regular-file sizes as a bigint. Default counts every entry; onlyFiles /
 * skipHidden narrow. Sync and async must agree; totals cross-checked vs known sizes.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import type { DirStats, DirStatsCounts, DirStatsOptions } from "fast-fs-hash";
import { dirStats, dirStatsSync } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot("dir-stats");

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
  rmSync(APART, { recursive: true, force: true });
});

/** Assert dirStats (async) and dirStatsSync agree, and return the result. */
async function stats(dir: string | string[], options: DirStatsOptions = {}): Promise<DirStatsCounts> {
  const [a, s] = [await dirStats(dir, options), dirStatsSync(dir, options)];
  expect(a).toEqual(s);
  return a;
}

const WORKER = join(import.meta.dirname, "..", "_worker-thread-helper.mjs");

/** Beside TMP_DIR, whose entries tests count. */
const APART = tmpRoot("dir-stats-apart");
const WIDE = join(APART, "wide");

/** 60 folders of 4 folders of a 3-byte file each: one tree, which no test changes. */
function wide(): string {
  if (!existsSync(WIDE)) {
    for (let i = 0; i < 60; i++) {
      for (let j = 0; j < 4; j++) {
        mkdirSync(join(WIDE, `d${i}`, `e${j}`), { recursive: true });
        writeFileSync(join(WIDE, `d${i}`, `e${j}`, "f"), "abc");
      }
    }
  }
  return WIDE;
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
    const D = tmpRoot("dir-stats-classify");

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
    const empty = join(APART, "empty");
    mkdirSync(empty, { recursive: true });
    expect(await stats(empty)).toEqual(zero);
    rmSync(empty, { recursive: true, force: true });
  });

  it("gives no disk space unless asked", async () => {
    expect(Object.keys(await stats(TMP_DIR))).toEqual(["count", "files", "dirs", "others", "bytes"]);
  });

  it("leaves bytes out with bytes: false, the counts and the disk space the same", async () => {
    for (const diskBytes of [false, true]) {
      const { bytes, ...rest } = await stats(TMP_DIR, { recursive: true, diskBytes });
      expect(bytes).toBe(138n);
      expect(await stats(TMP_DIR, { recursive: true, diskBytes, bytes: false })).toStrictEqual(rest);
    }
    const sized: DirStats = dirStatsSync(TMP_DIR, { bytes: true }); // its type promises bytes
    expect(sized.bytes).toBe(35n);
  });

  it("answers the same from many calls at once as from one, over more folders than threads", async () => {
    const root = wide();
    const one = { count: 540, files: 240, dirs: 300, others: 0, bytes: 720n };
    // More than the pool has threads: none may wait on a helper that has no thread to start on.
    const many = await Promise.all(Array.from({ length: 64 }, () => dirStats(root, { recursive: true })));
    expect(many).toEqual(many.map(() => one));
    expect(await stats(root, { recursive: true, max: 100 })).toMatchObject({ count: 100 });
  });

  it("outlives a worker thread ended while its walks run", async () => {
    const root = wide();
    for (let round = 0; round < 5; round++) {
      const worker = new Worker(WORKER, { workerData: { mode: "dir-stats", dir: root } });
      await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
      await worker.terminate();
      expect(await stats(root, { recursive: true })).toMatchObject({ count: 540, bytes: 720n });
    }
  });

  it("gives the newest time of the entries it counts, each by its own, with newestMtime alone", async () => {
    const root = join(APART, "times");
    mkdirSync(join(root, "sub/deep"), { recursive: true });
    mkdirSync(join(root, "old"));
    for (const path of ["newer", "times/top.js", "times/sub/deep/leaf.ts", "times/old/f"]) {
      writeFileSync(join(APART, path), "x");
    }
    symlinkSync(join(APART, "newer"), join(root, "link"));
    lutimesSync(join(root, "link"), 500.25, 500.25);
    for (const [path, seconds] of [
      ["newer", 900],
      ["times/top.js", 100],
      ["times/sub/deep/leaf.ts", 400.123456],
      ["times/sub/deep", 200],
      ["times/sub", 450.5],
      ["times/old", 50],
      ["times", 1000],
    ] as const) {
      utimesSync(join(APART, path), seconds, seconds);
    }
    // before 1970: node reads a negative number as now
    utimesSync(join(root, "old/f"), new Date(-5e6), new Date(-5e6));
    const time = (path: string): number => lstatSync(join(root, path)).mtimeMs;

    for (const ways of [{}, { bytes: false }, { diskBytes: true }]) {
      const newest = async (dir: string | string[], options: DirStatsOptions): Promise<number | undefined> =>
        (await stats(dir, { ...options, ...ways, newestMtime: true })).newestMtimeMs;
      expect(await newest(root, {})).toBe(time("link"));
      expect(await newest(root, { recursive: true, exclude: "link" })).toBe(time("sub"));
      expect(await newest(root, { recursive: true, onlyFiles: true })).toBe(time("sub/deep/leaf.ts"));
      expect(await newest(root, { onlyFiles: true })).toBe(time("top.js"));
      expect(await newest([join(root, "sub"), join(root, "old")], {})).toBe(time("sub/deep"));
      expect(await newest(join(root, "old"), {})).toBe(0);
      expect(await newest(join(root, "missing"), {})).toBe(0);
      expect(await stats(root, { recursive: true, ...ways })).not.toHaveProperty("newestMtimeMs");
    }
    // more folders than one thread walks
    for (let i = 0; i < 100; i++) {
      mkdirSync(join(APART, "many", String(i), "in"), { recursive: true });
    }
    utimesSync(join(APART, "many/50/in"), 2e9, 2e9);
    expect((await stats(join(APART, "many"), { recursive: true, newestMtime: true })).newestMtimeMs).toBe(2e12);
  });

  // The listing gives the time of the folder a file system is mounted on.
  it.runIf(process.platform === "darwin")("takes a mounted folder's own time", async () => {
    const mounts = "/System/Volumes";
    const newest = (): number => Math.max(...readdirSync(mounts).map((name) => lstatSync(join(mounts, name)).mtimeMs));
    // they are in use: one written between the two looks makes a round more
    let [before, told, after]: (number | undefined)[] = [0, 0, 1];
    for (let round = 0; round < 50 && before !== after; ++round) {
      before = newest();
      told = dirStatsSync(mounts, { newestMtime: true }).newestMtimeMs;
      after = newest();
    }
    expect([told, before]).toEqual([after, after]);
  });

  it("types a call that asks nothing new as before, bytes always there", () => {
    const r: ReturnType<typeof dirStatsSync> = dirStatsSync(TMP_DIR);
    const bytes: bigint = r.bytes;
    expect(bytes).toBe(35n);
  });

  it.runIf(process.platform === "win32")("gives no disk space on Windows, asked or not", async () => {
    expect(Object.keys(await stats(TMP_DIR, { diskBytes: true }))).toEqual([
      "count",
      "files",
      "dirs",
      "others",
      "bytes",
    ]);
  });

  describe.skipIf(process.platform === "win32")("diskBytes", () => {
    const ROOT = join(APART, "disk");
    const isRoot = process.getuid?.() === 0; // reads what its mode forbids

    /** `name` under a fresh `dir`, flushed: some volumes give a file its blocks only then. */
    const put = (path: string, size: number): string => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, Buffer.alloc(size, 0x61), { flush: true });
      return path;
    };
    /** What lstat says the paths take, each as given. */
    const blocks = (...paths: string[]): bigint =>
      paths.reduce((sum, p) => sum + BigInt(lstatSync(p).blocks) * 512n, 0n);

    const disk = async (paths: string | string[], options?: DirStatsOptions) => {
      const r = await stats(paths, { recursive: true, diskBytes: true, ...options });
      return [r.diskBytes, r.unreadable];
    };

    beforeAll(() => mkdirSync(ROOT, { recursive: true }));

    it("is what du counts: folders, a sparse file, links never followed, a file of several links once", async () => {
      const [one, two, shut] = [join(ROOT, "du", "one"), join(ROOT, "du", "two"), join(ROOT, "du", "one", "shut")];
      const shared = put(join(one, "nested", "deeper", "shared"), 50_000);
      put(join(one, "small"), 1);
      put(join(shut, "hidden"), 9000);
      put(join(two, "own"), 20_000);
      linkSync(shared, join(two, "shared"));
      truncateSync(put(join(two, "sparse"), 10), 64 * 1024 * 1024);
      symlinkSync(one, join(two, "link"), "dir");
      const link = join(ROOT, "du", "link");
      symlinkSync(one, link, "dir");
      const roots = [one, two, put(join(ROOT, "du", "file"), 30_000), link];
      const shown = [one, join(one, "nested"), join(one, "nested", "deeper"), shared, join(one, "small"), shut, two];
      const each = blocks(...shown, join(two, "own"), join(two, "sparse"), join(two, "link"), roots[2]!, link);
      const hidden = isRoot ? blocks(join(shut, "hidden")) : 0n;
      chmodSync(shut, 0);
      try {
        const r = await stats(roots, { recursive: true, diskBytes: true });

        const du = spawnSync("du", ["-sk", ...roots], { encoding: "utf8" }).stdout;
        const kilobytes = du.split("\n").reduce((sum, line) => sum + Number.parseInt(line || "0", 10), 0);
        // FreeBSD's du leaves out the folder it cannot read
        const left = process.platform === "freebsd" && !isRoot ? blocks(shut) : 0n;
        expect([r.diskBytes, r.unreadable]).toEqual([BigInt(kilobytes) * 1024n + left, isRoot ? 0 : 1]);
        expect(r.diskBytes).toBe(each + hidden);
        expect(blocks(join(two, "sparse"))).toBeLessThan(1024n * 1024n); // the volume keeps the hole
      } finally {
        chmodSync(shut, 0o700);
      }
    });

    it("leaves the other figures as they are without it, a directory given through a link too", async () => {
      const dir = join(ROOT, "same");
      put(join(dir, "sub", "f"), 7);
      const link = join(ROOT, "same-link");
      symlinkSync(dir, link, "dir");
      for (const root of [dir, link]) {
        const { diskBytes, unreadable, ...rest } = await stats(root, { recursive: true, diskBytes: true });
        expect(rest).toEqual({ count: 2, files: 1, dirs: 1, others: 0, bytes: 7n });
        expect([diskBytes, unreadable]).toEqual([
          root === link ? blocks(link) : blocks(dir, join(dir, "sub"), join(dir, "sub", "f")),
          0,
        ]);
      }
    });

    it("sums the entries that match, and each directory given itself", async () => {
      const dir = join(ROOT, "match");
      const [ts] = [put(join(dir, "a.ts"), 5000), put(join(dir, "b.js"), 9000), put(join(dir, "sub", "c.js"), 9000)];
      expect(await stats(dir, { recursive: true, extensions: "ts", diskBytes: true })).toEqual({
        count: 1,
        files: 1,
        dirs: 0,
        others: 0,
        bytes: 5000n,
        diskBytes: blocks(dir, ts),
        unreadable: 0,
      });
      const all = await stats(dir, { diskBytes: true });
      expect(all.diskBytes).toBe(blocks(dir, ts, join(dir, "b.js"), join(dir, "sub")));
    });

    it("counts each link itself, never what it leads to: a file, a folder, nothing, itself", async () => {
      const dir = join(ROOT, "symlinks");
      const target = join(ROOT, "symlinks-target");
      put(join(target, "big"), 50_000);
      mkdirSync(dir);
      const links = Object.entries({
        file: join(target, "big"),
        folder: target,
        "its own folder": dir,
        dangling: join(ROOT, "nowhere"),
        loop: "loop",
      }).map(([name, to]) => (symlinkSync(to, join(dir, name)), join(dir, name)));
      const r = await stats(dir, { recursive: true, diskBytes: true });
      expect([r.others, r.count, r.diskBytes, r.unreadable]).toEqual([5, 5, blocks(dir, ...links), 0]);
      // Given themselves too: the dangling one and the loop hold nothing to list, and are there all the same.
      expect(await disk(links)).toEqual([blocks(...links), 0]);
    });

    it("counts a socket and a pipe", async () => {
      const dir = join(ROOT, "special");
      const file = put(join(dir, "f"), 5000);
      const [pipe, socket] = [join(dir, "pipe"), join(dir, "socket")];
      expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
      // Bound by its name in the folder: a socket's path has about 100 characters at most.
      const listen = `const server = require("net").createServer().listen("socket", () => {
        require("fs").renameSync("socket", "kept"); // closing removes the name it was bound by
        server.close();
      });`;
      expect(spawnSync(process.execPath, ["-e", listen], { cwd: dir }).status).toBe(0);
      renameSync(join(dir, "kept"), socket);
      const r = await stats(dir, { diskBytes: true });
      expect([r.files, r.others, r.diskBytes, r.unreadable]).toEqual([1, 2, blocks(dir, file, pipe, socket), 0]);
    });

    it("counts everything once when a path is given twice, or inside another one, a file of three links too", async () => {
      const dir = join(ROOT, "once");
      const [file, deep] = [put(join(dir, "f"), 5000), put(join(dir, "sub", "deeper", "g"), 9000)];
      const sub = join(dir, "sub");
      linkSync(file, join(sub, "f2"));
      linkSync(file, join(sub, "deeper", "f3"));
      const link = join(ROOT, "once-link");
      symlinkSync(dir, link, "dir");
      const whole = blocks(dir, file, sub, join(sub, "deeper"), deep);
      const seen = new Map<string, unknown>();
      for (const [name, paths] of Object.entries({
        alone: [dir],
        twice: [dir, dir],
        "inside, first or last": [join(sub, "deeper"), dir, sub],
        "a file in it, by each name": [deep, join(sub, "f2"), file, dir],
        "through a link too": [link, dir],
      })) {
        seen.set(name, await disk(paths));
      }
      expect(Object.fromEntries(seen)).toEqual({
        alone: [whole, 0],
        twice: [whole, 0],
        "inside, first or last": [whole, 0],
        "a file in it, by each name": [whole, 0],
        "through a link too": [whole + blocks(link), 0],
      });
      // `max` is every entry of `dir`: it ends the walk before a path given second has its own.
      expect(await disk([dir, sub], { max: 6 })).toEqual([whole, 0]);
      expect(await disk([sub, dir], { max: 6 })).toEqual([whole, 0]);
      // A folder the filters leave out of one path's matches but not of the other's is still the other's alone.
      expect(await disk([dir, sub], { match: "g" })).toEqual([blocks(dir, sub, deep), 0]);
      expect(await disk([dir, sub], { recursive: false })).toEqual([blocks(dir, file, sub, join(sub, "deeper")), 0]);
    });

    it("never counts what a link leads to when one takes the place of a folder during the walk", async () => {
      const dir = join(ROOT, "swap");
      const [big, inside] = [join(dir, "big"), join(dir, "inside")];
      const [folder, link] = [join(inside, "folder"), join(dir, "link")];
      put(join(big, "f"), 500_000);
      put(join(folder, "f"), 5000);
      symlinkSync(big, link, "dir");
      const limit = async (paths: string[]) => (await stats(paths, { recursive: true, diskBytes: true })).diskBytes!;
      const given = [big, wide(), folder]; // `folder` waits for `wide`: swapped after it was found to be a folder
      const [asGiven, asEntry] = [await limit(given), await limit([inside])];
      const own = blocks(link);
      const swaps = new Int32Array(new SharedArrayBuffer(4));
      const worker = new Worker(WORKER, { workerData: { mode: "swap", a: folder, b: link, swaps } });
      try {
        await expect.poll(() => Atomics.load(swaps, 0)).toBeGreaterThan(0);
        for (let round = 0; round < 150; round++) {
          const r = await Promise.all([given, [inside]].map((p) => dirStats(p, { recursive: true, diskBytes: true })));
          expect(Number(r[0]!.diskBytes)).toBeLessThanOrEqual(Number(asGiven + own));
          expect(Number(r[1]!.diskBytes)).toBeLessThanOrEqual(Number(asEntry + own));
        }
      } finally {
        await worker.terminate();
      }
    });

    it("never throws while the tree is removed under it, and closes what it opened", async () => {
      const dir = join(ROOT, "vanishing");
      const open = (): number => readdirSync("/dev/fd").length;
      await stats(ROOT, { recursive: true, diskBytes: true });
      const before = open();
      for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 100; i++) {
          mkdirSync(join(dir, `a${i}`, "b"), { recursive: true });
          writeFileSync(join(dir, `a${i}`, "b", "f"), "x");
        }
        const walks = [1, 2, 3].map(() => dirStats(dir, { recursive: true, diskBytes: true }));
        rmSync(dir, { recursive: true });
        for (const r of await Promise.all(walks)) {
          expect(r.count).toBeLessThanOrEqual(300);
          expect(r.count).toBe(r.files + r.dirs + r.others);
        }
      }
      expect(await disk(dir)).toEqual([0n, 1]);
      expect(open()).toBe(before);
    });

    it("counts a file of several links once when one is given itself, and when max ends the scan on it", async () => {
      const dir = join(ROOT, "links");
      const file = put(join(dir, "f"), 5000);
      const other = join(ROOT, "links-other");
      linkSync(file, other);
      const r = await stats([other, dir, other], { max: 1, diskBytes: true });
      expect(r).toEqual({
        count: 1,
        files: 1,
        dirs: 0,
        others: 0,
        bytes: 5000n,
        diskBytes: blocks(dir, file),
        unreadable: 0,
      });
    });

    it("counts what it cannot read in unreadable, each once, and a path that is not there", async () => {
      const dir = join(ROOT, "unsearchable");
      put(join(dir, "sub", "f"), 1);
      put(join(dir, "g"), 1);
      chmodSync(dir, 0o400); // its names can be listed, nothing under it read
      try {
        const r = await stats([dir, join(ROOT, "nope")], { recursive: true, diskBytes: true });
        expect([r.diskBytes, r.unreadable]).toEqual(
          isRoot ? [blocks(dir, join(dir, "g"), join(dir, "sub"), join(dir, "sub", "f")), 1] : [blocks(dir), 3],
        );
        const within = join(ROOT, "unsearchable-in");
        const shut = join(within, "shut");
        mkdirSync(shut, { recursive: true });
        chmodSync(shut, 0);
        const seen = [await disk(within), await disk([within, shut]), await disk([shut, within])];
        chmodSync(shut, 0o700);
        expect(seen).toEqual(seen.map(() => [blocks(within, shut), isRoot ? 0 : 1]));
      } finally {
        chmodSync(dir, 0o700);
      }
    });
  });

  it("throws synchronously on a non-string directory", () => {
    // @ts-expect-error deliberate wrong type
    expect(() => dirStats(123)).toThrow();
    // @ts-expect-error deliberate wrong type
    expect(() => dirStatsSync(123)).toThrow();
  });
});
