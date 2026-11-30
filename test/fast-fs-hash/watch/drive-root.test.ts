import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { WatchOptions } from "fast-fs-hash";
import { GitIgnore, getWatchEventsSince, Watcher, writeWatchSnapshot } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";

// A tree at a volume root: on Windows a `subst` drive over a fresh folder; on POSIX `/` itself, its rules keeping
// only one fresh folder.
const TMP_DIR = tmpRoot(join(__dirname, ".."), "drive-root");
const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100, gitignore: false } as const;

let dirSeq = 0;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) {
    c();
  }
});

/** Under load fseventsd drops the events of a stream on `/` (the whole machine's churn), barrier cookies with them, so
 *  each flush() waits for the next drop or the stall: shortened from 10 s, answering by rescan, until the test ends. */
function shortenFSEventsStall(): void {
  const prior = process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
  cleanups.push(() => {
    if (prior === undefined) {
      delete process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
    } else {
      process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = prior;
    }
  });
  process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = "500";
}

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
  shortenFSEventsStall();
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

/** A fresh folder (its real path) holding a.txt and sub/b.txt. */
function freshFolder(): string {
  const dir = join(TMP_DIR, `p${dirSeq++}`);
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "1");
  writeFileSync(join(dir, "sub", "b.txt"), "1");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync.native(dir);
}

/** gitignore lines that, under `/`, ignore everything but the folders down to `dir` and what is in it. */
function keepOnly(dir: string): string[] {
  const parts = dir.split("/").filter(Boolean);
  const rules = ["/*"];
  for (let i = 1; i <= parts.length; ++i) {
    const p = `/${parts.slice(0, i).join("/")}`;
    rules.push(`!${p}`);
    if (i < parts.length) {
      rules.push(`${p}/*`);
    }
  }
  return rules;
}

describe.runIf(process.platform !== "win32")("POSIX /", () => {
  for (const backend of WATCH_BACKENDS) {
    const opts = (extra: Partial<WatchOptions>): WatchOptions => ({ backend, ...FAST, ...extra });

    it(`[${backend}] reports changes in a tree at / under one slash, its anchored rules and globs judged from /`, async () => {
      const dir = freshFolder();
      expect(
        await eventsPerStep(opts({ paths: "/", ignoreRules: keepOnly(dir), ignore: [`${dir.slice(1)}/*.lo?`] }), [
          () => writeWhole(join(dir, "a.txt"), "22"),
          () => writeWhole(join(dir, "x.log"), "1"),
          () => writeWhole(join(dir, "sub", "c.txt"), "1"),
        ]),
      ).toEqual([[`update ${dir}/a.txt`], [], [`create ${dir}/sub/c.txt`]]);
    });

    it(`[${backend}] judges an ignore glob under / and under a root nested in it from each`, async () => {
      const dir = freshFolder();
      expect(
        await eventsPerStep(
          opts({
            paths: ["/", dir],
            // the rules apply at the nested root too, where `/*` would ignore its own files
            ignoreRules: [...keepOnly(dir), "!/x.log", "!/y.txt", "!/z.md"],
            ignore: ["*.lo?", `${dir.slice(1)}/*.tx?`],
          }),
          [
            () => writeWhole(join(dir, "x.log"), "1"),
            () => writeWhole(join(dir, "y.txt"), "1"),
            () => writeWhole(join(dir, "z.md"), "1"),
          ],
        ),
      ).toEqual([[], [], [`create ${dir}/z.md`]]);
    });

    it(`[${backend}] reports a file listed under a tree at / once, with the tree's changes`, async () => {
      const dir = freshFolder();
      expect(
        await eventsPerStep(opts({ paths: "/", ignoreRules: keepOnly(dir), files: [join(dir, "sub", "b.txt")] }), [
          () => writeWhole(join(dir, "sub", "b.txt"), "22"),
          () => writeWhole(join(dir, "sub", "c.txt"), "1"),
        ]),
      ).toEqual([[`update ${dir}/sub/b.txt`], [`create ${dir}/sub/c.txt`]]);
    });

    it(`[${backend}] reports a followed folder link's files under a root nested in /, and the link's own path`, async () => {
      const dir = freshFolder();
      symlinkSync(join(dir, "sub"), join(dir, "l"));
      expect(
        await eventsPerStep(
          opts({
            paths: ["/", dir],
            followSymlinks: true,
            ignoreRules: [...keepOnly(dir), "!/sub", "!/l"],
          }),
          [() => writeWhole(join(dir, "sub", "c.txt"), "1")],
        ),
      ).toEqual([[`create ${dir}/l/c.txt`, `create ${dir}/sub/c.txt`]]);
    });

    it(`[${backend}] reports a write under a root reached through a symlink, nested in /, under both roots`, async () => {
      const dir = freshFolder();
      const link = join(dirname(dir), `link${dirSeq++}`);
      symlinkSync(dir, link);
      cleanups.push(() => unlinkSync(link));
      expect(
        await eventsPerStep(opts({ paths: ["/", link], ignoreRules: [...keepOnly(dir), "!/a.txt"] }), [
          () => writeWhole(join(dir, "a.txt"), "22"),
        ]),
      ).toEqual([[`update ${dir}/a.txt`, `update ${link}/a.txt`].sort()]);
    });

    it(`[${backend}] never follows a link to a folder above a root nested in /, added by setPaths()`, async () => {
      const dir = freshFolder();
      const side = join(dirname(dir), `side${dirSeq++}.txt`);
      writeFileSync(side, "1");
      cleanups.push(() => rmSync(side, { force: true }));
      symlinkSync(dirname(dir), join(dir, "up"));
      const seen: string[] = [];
      shortenFSEventsStall();
      const w = new Watcher({
        ...opts({ paths: "/", followSymlinks: true, ignoreRules: [...keepOnly(dir), "!/up", "!/sub", "!/a.txt"] }),
        onChange: (b) => seen.push(...b.events.map((e) => `${e.type} ${e.path}`)),
      });
      cleanups.push(() => w.close());
      await w.start().flush();
      seen.length = 0;
      w.setPaths(["/", dir]);
      await w.flush();
      writeWhole(join(dir, "sub", "c.txt"), "1");
      await w.flush();
      expect(seen.sort()).toEqual([`create ${dir}/sub/c.txt`]);
    });
  }
});
