import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { WatchOptions } from "fast-fs-hash";
import { GitIgnore, getWatchEventsSince, Watcher, writeWatchSnapshot } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";

// A tree at a drive root, on a `subst` drive over a fresh folder (Windows only: no other platform has drive roots).
const TMP_DIR = tmpRoot(join(__dirname, ".."), "drive-root");
const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100, gitignore: false } as const;

let dirSeq = 0;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) {
    c();
  }
});

/** A fresh folder holding a.txt and sub/b.txt (`dir`), mapped to a free drive letter: `drive`, its root as `X:\`. */
function substDrive(): { drive: string; dir: string } {
  const dir = join(TMP_DIR, `d${dirSeq++}`);
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "1");
  writeFileSync(join(dir, "sub", "b.txt"), "1");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (let code = 0x5a; code > 0x44; --code) {
    const letter = String.fromCharCode(code);
    if (!existsSync(`${letter}:\\`)) {
      execFileSync("subst", [`${letter}:`, dir]);
      cleanups.push(() => existsSync(`${letter}:\\`) && execFileSync("subst", [`${letter}:`, "/d"]));
      return { drive: `${letter}:\\`, dir };
    }
  }
  throw new Error("no free drive letter");
}

/** `content` written to `path` (in a drive's folder, not through the drive) whole: made outside the folder, then
 *  renamed in (a write in place can be seen half done). */
function writeWhole(path: string, content: string): void {
  const staged = join(TMP_DIR, `staged-${dirSeq++}`);
  writeFileSync(staged, content);
  renameSync(staged, path);
}

/** A started watcher (closed after the test) and the events of each `step`, as `type path`, sorted. */
async function eventsPerStep(options: WatchOptions, steps: (() => void)[]): Promise<string[][]> {
  const seen: string[] = [];
  const w = new Watcher({ ...options, onChange: (b) => seen.push(...b.events.map((e) => `${e.type} ${e.path}`)) });
  cleanups.push(() => w.close());
  await w.start().flush();
  seen.length = 0;
  const out: string[][] = [];
  for (const step of steps) {
    step();
    await w.flush();
    out.push(seen.splice(0).sort());
  }
  return out;
}

describe.runIf(process.platform === "win32")("a drive root", () => {
  for (const backend of WATCH_BACKENDS) {
    const opts = (extra: Partial<WatchOptions>): WatchOptions => ({ backend, ...FAST, ...extra });

    it(`[${backend}] reports changes in a tree at a drive root under one separator after the drive`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      expect(
        await eventsPerStep(opts({ paths: drive }), [
          () => writeWhole(join(dir, "a.txt"), "22"),
          () => writeWhole(join(dir, "sub", "b.txt"), "22"),
          () => writeWhole(join(dir, "c.txt"), "1"),
          () => unlinkSync(join(dir, "a.txt")),
        ]),
      ).toEqual([[`update ${d}/a.txt`], [`update ${d}/sub/b.txt`], [`create ${d}/c.txt`], [`delete ${d}/a.txt`]]);
    });

    it(`[${backend}] reports a file listed under a tree at a drive root once, with the tree's changes`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      expect(
        await eventsPerStep(opts({ paths: drive, files: [`${drive}sub\\b.txt`] }), [
          () => writeWhole(join(dir, "sub", "b.txt"), "22"),
          () => writeWhole(join(dir, "a.txt"), "22"),
        ]),
      ).toEqual([[`update ${d}/sub/b.txt`], [`update ${d}/a.txt`]]);
    });

    it(`[${backend}] reports a file listed directly in a drive root, and a file root there`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      expect(
        await eventsPerStep(opts({ files: [`${drive}a.txt`] }), [() => writeWhole(join(dir, "a.txt"), "22")]),
      ).toEqual([[`update ${d}/a.txt`]]);
      expect(
        await eventsPerStep(opts({ paths: `${drive}a.txt` }), [() => writeWhole(join(dir, "a.txt"), "333")]),
      ).toEqual([[`update ${d}/a.txt`]]);
    });

    it(`[${backend}] applies the .gitignore of a work tree whose top is a drive root, and its changes`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      mkdirSync(`${drive}.git`);
      writeFileSync(`${drive}.gitignore`, "*.log\n");
      const cwd = process.cwd();
      mkdirSync(join(drive, "gone"));
      process.chdir(join(drive, "gone"));
      process.chdir(cwd); // the drive's own current folder stays `gone`, then removed: `Y:` alone names nothing
      rmSync(join(dir, "gone"), { recursive: true });
      cleanups.push(() => {
        process.chdir(drive);
        process.chdir(cwd);
      });
      expect(
        await eventsPerStep(opts({ paths: drive, gitignore: true }), [
          () => writeWhole(join(dir, "x.log"), "1"),
          () => writeWhole(join(dir, "sub", "y.log"), "1"),
          () => writeWhole(join(dir, "a.txt"), "22"),
          () => writeWhole(join(dir, ".gitignore"), "/*.txt\n"), // another length: a rewrite can share its mtime
        ]),
      ).toEqual([
        [],
        [],
        [`update ${d}/a.txt`],
        [`create ${d}/sub/y.log`, `create ${d}/x.log`, `delete ${d}/a.txt`, `update ${d}/.gitignore`],
      ]);
    });

    it(`[${backend}] ignores an absolute path under a drive root`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      expect(
        await eventsPerStep(opts({ paths: drive, ignore: [`${drive}sub`] }), [
          () => writeWhole(join(dir, "sub", "b.txt"), "22"),
          () => writeWhole(join(dir, "a.txt"), "22"),
        ]),
      ).toEqual([[], [`update ${d}/a.txt`]]);
    });

    it(`[${backend}] reports a drive root removed and mapped again, the root itself under its own spelling`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      const all = [`${d}/`, `${d}/a.txt`, `${d}/sub`, `${d}/sub/b.txt`];
      expect(
        await eventsPerStep(opts({ paths: drive, directories: true }), [
          () => execFileSync("subst", [d, "/d"]),
          () => execFileSync("subst", [d, dir]),
        ]),
      ).toEqual([all.map((p) => `delete ${p}`), all.map((p) => `create ${p}`)]);
    });

    it(`[${backend}] watches the root of a drive whose current folder is a folder below it`, async () => {
      const { drive, dir } = substDrive();
      const d = drive.slice(0, 2);
      const cwd = process.cwd();
      process.chdir(join(drive, "sub"));
      process.chdir(cwd); // drive d's own current folder stays sub, as Windows keeps one per drive
      cleanups.push(() => {
        process.chdir(drive); // the letter's next mapping starts at its root
        process.chdir(cwd);
      });
      expect(await eventsPerStep(opts({ paths: drive }), [() => writeWhole(join(dir, "a.txt"), "22")])).toEqual([
        [`update ${d}/a.txt`],
      ]);
    });
  }

  it("judges paths under a drive root as a watcher on it does", () => {
    const drive = substDrive().drive;
    mkdirSync(`${drive}.git`);
    writeFileSync(`${drive}sub\\.gitignore`, "*.tmp\n");
    const rules = new GitIgnore({ root: drive, ignoreRules: ["*.log"] });
    expect([
      rules.isIgnored(`${drive}x.log`),
      rules.isIgnored(`${drive}sub\\y.tmp`),
      rules.isIgnored(`${drive}y.tmp`),
      rules.isIgnored(`${drive}a.txt`),
    ]).toEqual([true, true, false, false]);
  });

  it("reports what changed under a drive root since a snapshot of it", async () => {
    const { drive, dir } = substDrive();
    const d = drive.slice(0, 2);
    const snap = join(TMP_DIR, `snap-${dirSeq++}.bin`);
    cleanups.push(() => rmSync(snap, { force: true }));
    await writeWatchSnapshot(drive, snap);
    writeWhole(join(dir, "a.txt"), "22");
    writeWhole(join(dir, "sub", "c.txt"), "1");
    const batch = await getWatchEventsSince(drive, snap);
    expect(batch.events.map((e) => `${e.type} ${e.path}`).sort()).toEqual([
      `create ${d}/sub/c.txt`,
      `update ${d}/a.txt`,
    ]);
  });
});
