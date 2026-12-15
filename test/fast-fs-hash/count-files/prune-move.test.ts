/**
 * pruneFiles with `moveTo`: what the policy rejects is renamed into a folder instead of deleted. The selection is
 * pruneFiles' own (prune-files.test.ts, prune-dirs.test.ts): these rows hold where an entry goes, what is refused
 * before anything moves, and what the result counts.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

import { pruneFiles, pruneFilesSync } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot("prune-move");

let seq = 0;
/** Fresh empty folder for one test. */
function freshDir(): string {
  const dir = join(ROOT, `case-${seq++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Writes each `path: text` under `dir`, folders made (`path/` an empty one); the first is the oldest, by a second. */
function files(dir: string, tree: Record<string, string>): string {
  let mtime = 1_000_000;
  for (const [path, text] of Object.entries(tree)) {
    const full = join(dir, path);
    if (path.endsWith("/")) {
      mkdirSync(full, { recursive: true });
      continue;
    }
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
    utimesSync(full, mtime, mtime);
    for (let up = join(full, ".."); up !== dir && up.length > dir.length; up = join(up, "..")) {
      utimesSync(up, mtime, mtime);
    }
    mtime++;
  }
  return dir;
}

/** Every file under `dir` as `path: text`, an empty folder as `path/: ""`. */
function tree(dir: string): Record<string, string> {
  const found: [string, string][] = [];
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = join(e.parentPath, e.name);
    const path = relative(dir, full).split(sep).join("/");
    if (e.isFile()) {
      found.push([path, readFileSync(full, "utf8")]);
    } else if (e.isDirectory() && readdirSync(full).length === 0) {
      found.push([`${path}/`, ""]);
    }
  }
  return Object.fromEntries(found);
}

/** What `call` ends with: its result, or `Name: message` of what it throws or rejects with. */
async function outcome(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (e) {
    return String(e);
  }
}

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("pruneFiles moveTo", () => {
  for (const [variant, run] of [
    ["pruneFiles", pruneFiles],
    ["pruneFilesSync", pruneFilesSync],
  ] as const) {
    it(`${variant} renames what the policy rejects under its own name into a folder made as needed, the rest left`, async () => {
      const dir = files(freshDir(), { "a.log": "a", "b.log": "bb", "c.log": "ccc", "d.txt": "d" });
      const moveTo = join(freshDir(), "deep", "er");

      const r = await run(dir, { match: "*.log", maxCount: 1, moveTo, listDeleted: true });

      expect(r).toEqual({
        scanned: 3,
        deleted: 2,
        deletedBytes: 3n,
        errors: 0,
        kept: 1,
        deletedPaths: [join(dir, "a.log"), join(dir, "b.log")],
      });
      expect(tree(dir)).toEqual({ "c.log": "ccc", "d.txt": "d" });
      expect(tree(moveTo)).toEqual({ "a.log": "a", "b.log": "bb" });
      expect(statSync(join(moveTo, "a.log")).mtimeMs).toBe(1_000_000_000);
    });
  }

  it("moves folders whole under unit: dir, counting their files' bytes, by count, by age and in a dry run", async () => {
    const seen = new Map<string, unknown>();
    for (const [name, policy] of Object.entries({
      count: { maxCount: 1 },
      age: { maxAgeMs: 60_000, minAgeMs: 1 },
      dry: { maxCount: 1, dryRun: true },
    })) {
      const dir = files(freshDir(), { "old/x": "12345", "old/in/y": "678", "new/z": "9" });
      const moveTo = join(freshDir(), "to");
      const r = await pruneFiles(dir, { unit: "dir", moveTo, ...policy });
      seen.set(name, [r, tree(dir), existsSync(moveTo) && tree(moveTo)]);
    }
    const result = { scanned: 2, deleted: 1, deletedBytes: 8n, errors: 0, kept: 1 };
    const moved = [result, { "new/z": "9" }, { "old/x": "12345", "old/in/y": "678" }];
    expect(Object.fromEntries(seen)).toEqual({
      count: moved,
      age: moved,
      dry: [result, { "old/x": "12345", "old/in/y": "678", "new/z": "9" }, false],
    });
  });

  it("makes no folder when nothing is to move, nor in a dry run, which names what would", async () => {
    const dir = files(freshDir(), { a: "a", b: "b" });
    const moveTo = join(dir, "..", "never", "made");
    expect(await pruneFiles(dir, { maxCount: 2, minEntries: 1, moveTo })).toEqual({
      scanned: 2,
      deleted: 0,
      deletedBytes: 0n,
      errors: 0,
      kept: 2,
    });
    expect((await pruneFiles(dir, { maxCount: 1, moveTo, dryRun: true, listDeleted: true })).deletedPaths).toEqual([
      join(dir, "a"),
    ]);
    expect(existsSync(join(moveTo, ".."))).toBe(false);
    expect(tree(dir)).toEqual({ a: "a", b: "b" });
  });

  it("never replaces what the folder holds: the entry stays and counts in errors, a file or a folder", async () => {
    const dir = files(freshDir(), { "a.log": "mine", "b.log": "b", "sub/x": "mine", "z.log": "z", "zub/x": "z" });
    const moveTo = files(freshDir(), { "a.log": "theirs", "sub/": "" });
    expect({
      files: await pruneFiles(dir, { maxCount: 1, moveTo }),
      dirs: await pruneFiles(dir, { unit: "dir", maxCount: 1, moveTo }),
    }).toEqual({
      files: { scanned: 3, deleted: 1, deletedBytes: 1n, errors: 1, kept: 1 },
      dirs: { scanned: 2, deleted: 0, deletedBytes: 0n, errors: 1, kept: 1 },
    });
    expect(tree(dir)).toEqual({ "a.log": "mine", "sub/x": "mine", "z.log": "z", "zub/x": "z" });
    expect(tree(moveTo)).toEqual({ "a.log": "theirs", "b.log": "b", "sub/": "" });
  });

  it("of one name in two folders moved at once, the second to arrive stays where it is", async () => {
    const names = Array.from({ length: 60 }, (_, i) => `f${i}`);
    const [one, two] = ["1", "2"].map((text) => files(freshDir(), Object.fromEntries(names.map((n) => [n, text]))));
    const moveTo = freshDir();
    const policy = { maxAgeMs: 1, keepNewest: false, moveTo };
    const [r1, r2] = await Promise.all([pruneFiles(one, policy), pruneFiles(two, policy)]);

    expect([r1.deleted + r2.deleted, r1.errors + r2.errors]).toEqual([60, 60]);
    const [left1, left2, moved] = [one, two, moveTo].map(tree);
    expect(Object.keys(moved).sort()).toEqual([...names].sort());
    // Whichever sweep moved a name, the other's copy is the one left.
    expect(names.map((n) => [n, moved[n], left1[n], left2[n]])).toEqual(
      names.map((n) => (moved[n] === "1" ? [n, "1", undefined, "2"] : [n, "2", "1", undefined])),
    );
  });

  it("an entry taken by someone else since the listing counts in neither deleted nor errors", async () => {
    const names = Array.from({ length: 200 }, (_, i) => `f${i}`);
    let ahead = false;
    // Again when the sweep reached the taken names before this thread had taken them all, as on a busy machine.
    for (let round = 0; !ahead && round < 20; round++) {
      const dir = files(freshDir(), Object.fromEntries(names.map((n) => [n, "x"])));
      const moveTo = join(freshDir(), "to");
      const sweep = pruneFiles(dir, { maxAgeMs: 1, keepNewest: false, moveTo });
      // The sweep runs on another thread, oldest first: its first move shows it has listed every file.
      const deadline = Date.now() + 5000;
      while (!existsSync(join(moveTo, "f0")) && Date.now() < deadline) {}
      for (const name of names.slice(180)) {
        rmSync(join(dir, name), { force: true });
      }
      ahead = existsSync(join(dir, "f179"));
      const r = await sweep;
      if (ahead) {
        expect(r).toEqual({ scanned: 200, deleted: 180, deletedBytes: 180n, errors: 0, kept: 0 });
        expect(Object.keys(tree(moveTo)).sort()).toEqual(names.slice(0, 180).sort());
      }
    }
    expect(ahead).toBe(true);
  });

  it("holds keep, minAgeMs and the newest, and spends maxDeletes on the stalest", async () => {
    const dir = files(freshDir(), { pinned: "p", a: "a", b: "b", c: "c" });
    writeFileSync(join(dir, "fresh1"), "f");
    writeFileSync(join(dir, "fresh2"), "f");
    const moveTo = freshDir();
    const r = await pruneFiles(dir, { maxCount: 1, keep: "pinned", minAgeMs: 60_000, maxDeletes: 2, moveTo });
    expect(r).toEqual({ scanned: 6, deleted: 2, deletedBytes: 2n, errors: 0, kept: 4 });
    expect(Object.keys(tree(moveTo)).sort()).toEqual(["a", "b"]);
  });

  describe("a folder inside the pruned one", () => {
    it("takes its files, never entered", async () => {
      const dir = files(freshDir(), { a: "a", b: "b", "_backup/old": "old" });
      const r = await pruneFiles(dir, { maxCount: 1, moveTo: join(dir, "_backup") });
      expect(r).toEqual({ scanned: 2, deleted: 1, deletedBytes: 1n, errors: 0, kept: 1 });
      expect(tree(dir)).toEqual({ b: "b", "_backup/old": "old", "_backup/a": "a" });
    });

    it("is no candidate under unit: dir, nor is a folder it is in, however it is spelled", async () => {
      const seen = new Map<string, unknown>();
      for (const [name, spelled] of Object.entries({
        itself: (dir: string) => join(dir, "_backup"),
        deeper: (dir: string) => join(dir, "_backup", "day"),
        "not made yet": (dir: string) => join(dir, "_backup", "new", "er"),
        "through a link": (dir: string) => {
          const link = join(freshDir(), "link");
          symlinkSync(join(dir, "_backup", "day"), link, "junction");
          return link;
        },
      })) {
        // The backup is the newest folder: as a candidate it would take the one place maxCount leaves.
        const dir = files(freshDir(), { "a/x": "a", "b/x": "b", "_backup/day/kept": "k" });
        const r = await pruneFiles(dir, { unit: "dir", maxCount: 1, moveTo: spelled(dir) });
        seen.set(name, [r, tree(dir)]);
      }
      const result = { scanned: 2, deleted: 1, deletedBytes: 1n, errors: 0, kept: 1 };
      const rest = { "b/x": "b", "_backup/day/kept": "k" };
      expect(Object.fromEntries(seen)).toEqual({
        itself: [result, { ...rest, "_backup/a/x": "a" }],
        deeper: [result, { ...rest, "_backup/day/a/x": "a" }],
        "not made yet": [result, { ...rest, "_backup/new/er/a/x": "a" }],
        "through a link": [result, { ...rest, "_backup/day/a/x": "a" }],
      });
    });
  });

  describe("refuses before anything moves", () => {
    /** How both variants and a dry run of `options` end over one fresh folder, which each leaves as it was. */
    async function refused(options: (dir: string) => Parameters<typeof pruneFiles>[1]): Promise<unknown[]> {
      const before = { a: "a", b: "b" };
      const dir = files(freshDir(), before);
      const o = { maxCount: 1, ...options(dir) };
      const ends = [
        await outcome(() => pruneFiles(dir, o)),
        await outcome(() => pruneFilesSync(dir, o)),
        await outcome(() => pruneFiles(dir, { ...o, dryRun: true })),
      ];
      expect(tree(dir)).toEqual(before);
      return ends;
    }
    const thrice = (message: RegExp): unknown[] => Array.from({ length: 3 }, () => expect.stringMatching(message));

    it.runIf(process.platform !== "win32")("a folder on another volume, made or not", async () => {
      expect(statSync("/dev").dev).not.toBe(statSync(freshDir()).dev);
      for (const moveTo of ["/dev", "/dev/fast-fs-hash-no-such-folder"]) {
        expect(await refused(() => ({ moveTo }))).toEqual(thrice(/^Error: .*another volume/));
      }
    });

    it("a pruned folder itself, through a link too", async () => {
      expect(await refused((dir) => ({ moveTo: dir }))).toEqual(thrice(/^Error: .*pruned/));
      const linked = (dir: string): string => {
        const link = join(freshDir(), "link");
        symlinkSync(dir, link, "junction");
        return link;
      };
      expect(await refused((dir) => ({ moveTo: linked(dir) }))).toEqual(thrice(/^Error: .*pruned/));
    });

    it("a path that is a file", async () => {
      expect(await refused((dir) => ({ moveTo: join(dir, "b") }))).toEqual(thrice(/^Error: .*not a directory/));
    });

    it("an empty path, which would mean the working directory", async () => {
      expect(await refused(() => ({ moveTo: "" }))).toEqual(thrice(/^TypeError: .*empty/));
    });

    it("minFreeBytes, as a move on one volume frees nothing, but not its 0", async () => {
      const moveTo = join(freshDir(), "to");
      expect(await refused(() => ({ moveTo, minFreeBytes: 1n }))).toEqual(thrice(/^TypeError: .*minFreeBytes/));
      const dir = files(freshDir(), { a: "a", b: "b" });
      expect((await pruneFiles(dir, { maxCount: 1, moveTo, minFreeBytes: 0 })).deleted).toBe(1);
    });

    it("a folder that cannot be made, as one under a file", async () => {
      const dir = files(freshDir(), { a: "a", b: "b" });
      const moveTo = join(dir, "b", "to");
      for (const run of [pruneFiles, pruneFilesSync]) {
        expect(await outcome(() => run(dir, { maxCount: 1, moveTo }))).toMatch(/^Error: .*cannot/);
      }
      expect(tree(dir)).toEqual({ a: "a", b: "b" });
    });

    it("leaving the lease and the interval free for the call that can move", async () => {
      const dir = files(freshDir(), { a: "a", b: "b" });
      const gates = { maxCount: 1, leaseMs: 60_000, minIntervalMs: 60_000 };
      const ends = [
        await outcome(() => pruneFiles(dir, { ...gates, moveTo: dir })),
        await outcome(() => pruneFiles(dir, { ...gates, moveTo: join(dir, "b", "to") })),
      ];
      expect(ends).toEqual([expect.stringMatching(/^Error/), expect.stringMatching(/^Error/)]);
      const moveTo = join(dir, "to");
      expect((await pruneFiles(dir, { ...gates, moveTo })).deleted).toBe(1);
      expect((await pruneFiles(dir, { ...gates, moveTo })).skipped).toBe(true);
    });
  });
});
