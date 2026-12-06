import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch-since");
const SINCE_MS = 2_000_000_000_000; // 2033-05-18
const OLD_S = 1_000_000_000; // 2001, before SINCE_MS
const NEW_S = 2_100_000_000; // 2036, after SINCE_MS

let dirSeq = 0;
const watchers: Watcher[] = [];

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  for (const w of watchers.splice(0)) {
    void w.close();
  }
  rmSync(TMP_DIR, { recursive: true, force: true });
});

function freshDir(): string {
  const d = join(TMP_DIR, `d${dirSeq++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

/** A file at `path` whose modification time is `seconds` since 1970. */
function fileAt(path: string, seconds: number, content = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, seconds, seconds);
}

/** The batches delivered once the watcher started and flushed, each event as "<type> <path from dir>". */
async function startBatches(dir: string, options: WatchOptions): Promise<string[]> {
  const batches: WatchBatch[] = [];
  const w = new Watcher({ gitignore: false, ...options, onChange: (b) => void batches.push(b) });
  watchers.push(w);
  await w.start().flush();
  return batches.flatMap((b) =>
    b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}${e.isDir ? "/" : ""}`),
  );
}

describe.each(WATCH_BACKENDS)("Watcher since (%s)", (backend) => {
  function tree(): string {
    const dir = freshDir();
    fileAt(join(dir, "old.txt"), OLD_S);
    fileAt(join(dir, "new.txt"), NEW_S);
    fileAt(join(dir, "sub/new2.txt"), NEW_S);
    fileAt(join(dir, "node_modules/x.js"), NEW_S);
    utimesSync(join(dir, "sub"), NEW_S, NEW_S);
    return dir;
  }

  it("reports, at start, each watched file modified at or after since as an update", async () => {
    const dir = tree();
    const at = freshDir();
    fileAt(join(at, "edge.txt"), SINCE_MS / 1000);
    fileAt(join(at, "before.txt"), SINCE_MS / 1000 - 1);
    const ownDir = freshDir();
    writeFileSync(join(ownDir, "own.txt"), "x"); // its own mtime, sub-millisecond, as written
    const own = statSync(join(ownDir, "own.txt")).mtimeMs;
    const oddDir = freshDir();
    fileAt(join(oddDir, "odd.txt"), 1_733_450_000.123); // a millisecond a double holds only roughly in nanoseconds
    const odd = statSync(join(oddDir, "odd.txt")).mtimeMs; // as stored: Linux keeps 122.9999 ms of it

    const [reported, edge, without, zero, atOwn, atOdd] = await Promise.all([
      startBatches(dir, { backend, paths: dir, since: SINCE_MS }),
      startBatches(at, { backend, paths: at, since: SINCE_MS }),
      startBatches(dir, { backend, paths: dir }),
      startBatches(dir, { backend, paths: dir, since: 0 }),
      startBatches(ownDir, { backend, paths: ownDir, since: own }),
      startBatches(oddDir, { backend, paths: oddDir, since: odd }),
    ]);

    expect({ reported: reported.sort(), edge, without, zero: zero.sort(), atOwn, atOdd }).toEqual({
      reported: ["update new.txt", "update sub/new2.txt"],
      edge: ["update edge.txt"],
      without: [],
      zero: ["update new.txt", "update old.txt", "update sub/new2.txt"],
      atOwn: ["update own.txt"],
      atOdd: ["update odd.txt"],
    });
  });

  it("reports listed files by the same rule", async () => {
    const dir = freshDir();
    const other = freshDir();
    fileAt(join(other, "listed-new.txt"), NEW_S);
    fileAt(join(other, "listed-old.txt"), OLD_S);
    fileAt(join(other, "unlisted.txt"), NEW_S);

    const reported = await startBatches(other, {
      backend,
      paths: dir,
      files: [join(other, "listed-new.txt"), join(other, "listed-old.txt")],
      since: SINCE_MS,
    });

    expect(reported).toEqual(["update listed-new.txt"]);
  });

  it("reports no folder, with directories: true", async () => {
    const dir = tree();

    const reported = await startBatches(dir, { backend, paths: dir, directories: true, since: SINCE_MS });

    expect(reported.sort()).toEqual(["update new.txt", "update sub/new2.txt"]);
  });

  it("carries each file's size and mtimeMs with alwaysStat", async () => {
    const dir = freshDir();
    fileAt(join(dir, "a.txt"), NEW_S, "12345");
    const events: WatchBatch["events"][number][] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitignore: false,
      alwaysStat: true,
      since: SINCE_MS,
      onChange: (b) => void events.push(...b.events),
    });
    watchers.push(w);

    await w.start().flush();

    expect(events.map((e) => [e.type, e.size, e.mtimeMs])).toEqual([["update", 5, NEW_S * 1000]]);
  });

  it("reports only at start: not again for a root added later, nor for the new root's files", async () => {
    const dir = tree();
    const added = freshDir();
    fileAt(join(added, "late.txt"), NEW_S);
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitignore: false,
      since: SINCE_MS,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    await w.start().flush();
    const atStart = batches.splice(0).flatMap((b) => b.paths).length;

    w.add(added);
    await w.flush();

    expect({ atStart, after: batches.flatMap((b) => b.paths) }).toEqual({ atStart: 2, after: [] });
  });
});
