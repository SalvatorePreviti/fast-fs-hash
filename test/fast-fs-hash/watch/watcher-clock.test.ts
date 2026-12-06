import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { WatchChanges, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { setWatcherHistoryCap, watcherPendingPaths } from "../../../packages/fast-fs-hash/src/Watcher";
import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch-clock");
// A debounce no test outlives: each batch is one flush()'s.
const HELD = { debounceMs: 60_000, maxDebounceMs: 60_000, gitignore: false } as const;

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

async function started(options: WatchOptions): Promise<Watcher> {
  const w = new Watcher(options);
  watchers.push(w);
  await w.start().flush();
  return w;
}

/** Each event as "<type> <name>", a folder's name ending in "/". */
const names = (changes: WatchChanges): string[] =>
  changes.events.map((e) => `${e.type} ${basename(e.path)}${e.isDir ? "/" : ""}`);

describe("Watcher.changesSince()", () => {
  it("merges the changes delivered after a clock, one per path", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "kept.txt"), "0");
    writeFileSync(join(dir, "gone.txt"), "0");
    writeFileSync(join(dir, "replaced.txt"), "0");
    writeFileSync(join(dir, "twice.txt"), "0");
    const w = await started({ ...HELD, paths: dir });
    const clock = w.clock;
    const none = w.changesSince(clock);

    writeFileSync(join(dir, "new.txt"), "1");
    writeFileSync(join(dir, "brief.txt"), "1");
    rmSync(join(dir, "gone.txt"));
    rmSync(join(dir, "replaced.txt"));
    writeFileSync(join(dir, "twice.txt"), "11");
    await w.flush();
    writeFileSync(join(dir, "new.txt"), "22");
    rmSync(join(dir, "brief.txt"));
    writeFileSync(join(dir, "replaced.txt"), "333");
    writeFileSync(join(dir, "twice.txt"), "4444");
    await w.flush();
    const changes = w.changesSince(clock);

    expect({ none: [none.fresh, none.events, none.clock === clock], fresh: changes.fresh }).toEqual({
      none: [false, [], true],
      fresh: false,
    });
    // Each batch's own order is the core's: compared as a set (the order test pins the order across batches).
    expect(names(changes).sort()).toEqual([
      "create new.txt",
      "delete gone.txt",
      "update replaced.txt",
      "update twice.txt",
    ]);
    expect(w.changesSince(changes.clock).events).toEqual([]);
  });

  it("reports a file the last change left, with the last change's stats (alwaysStat)", async () => {
    const dir = freshDir();
    const w = await started({ ...HELD, paths: dir, alwaysStat: true });
    const clock = w.clock;

    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();
    writeFileSync(join(dir, "a.txt"), "12345");
    await w.flush();
    const changes = w.changesSince(clock);

    expect(changes.events.map((e) => [e.type, basename(e.path), e.size])).toEqual([["create", "a.txt", 5]]);
  });

  it("orders paths by their first change after the clock", async () => {
    const dir = freshDir();
    const w = await started({ ...HELD, paths: dir });
    const clock = w.clock;

    writeFileSync(join(dir, "b.txt"), "1");
    await w.flush();
    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();
    writeFileSync(join(dir, "b.txt"), "2");
    await w.flush();

    expect(names(w.changesSince(clock))).toEqual(["create b.txt", "create a.txt"]);
  });

  it("reports a file replaced by a folder as the file's delete, then the folder's create (directories: true)", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "x"), "0");
    mkdirSync(join(dir, "tmp"));
    const w = await started({ ...HELD, paths: dir, directories: true });
    const clock = w.clock;

    rmSync(join(dir, "x"));
    await w.flush();
    mkdirSync(join(dir, "x"));
    mkdirSync(join(dir, "brief"));
    await w.flush();
    rmSync(join(dir, "brief"), { recursive: true });
    rmSync(join(dir, "tmp"), { recursive: true });
    await w.flush();
    mkdirSync(join(dir, "tmp"));
    await w.flush();

    expect(names(w.changesSince(clock))).toEqual(["delete x", "create x/"]);
  });

  it("answers only the changes after a clock taken between them", async () => {
    const dir = freshDir();
    const w = await started({ ...HELD, paths: dir });
    const start = w.clock;
    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();
    const middle = w.clock;
    writeFileSync(join(dir, "b.txt"), "1");
    await w.flush();

    expect([names(w.changesSince(start)), names(w.changesSince(middle))]).toEqual([
      ["create a.txt", "create b.txt"],
      ["create b.txt"],
    ]);
  });

  it("names, read inside a listener, the batch being delivered", async () => {
    const dir = freshDir();
    const clocks: string[] = [];
    const w = await started({ ...HELD, paths: dir, onChange: () => void clocks.push(w.clock) });
    const start = w.clock;

    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();
    writeFileSync(join(dir, "b.txt"), "1");
    await w.flush();

    expect([names(w.changesSince(start)), ...clocks.map((c) => names(w.changesSince(c)))]).toEqual([
      ["create a.txt", "create b.txt"],
      ["create b.txt"],
      [],
    ]);
  });

  it("holds a paused watcher's changes out until flush() delivers them", async () => {
    const dir = freshDir();
    const w = await started({ ...HELD, paths: dir });
    const clock = w.clock;

    w.pause();
    writeFileSync(join(dir, "a.txt"), "1");
    await expect.poll(() => watcherPendingPaths(w)).toEqual([join(dir, "a.txt").replaceAll("\\", "/")]);
    const whilePaused = names(w.changesSince(clock));
    await w.flush();

    expect({ whilePaused, flushed: names(w.changesSince(clock)) }).toEqual({
      whilePaused: [],
      flushed: ["create a.txt"],
    });
  });

  it("reports only what the filter kept", async () => {
    const dir = freshDir();
    const w = await started({ ...HELD, paths: dir, filter: (p) => !p.endsWith(".log") });
    const clock = w.clock;

    writeFileSync(join(dir, "a.txt"), "1");
    writeFileSync(join(dir, "a.log"), "1");
    await w.flush();

    expect(names(w.changesSince(clock))).toEqual(["create a.txt"]);
  });

  it("answers from what it delivered before close()", async () => {
    const dir = freshDir();
    const w = await started({ ...HELD, paths: dir });
    const clock = w.clock;
    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();
    await w.close();

    const changes = w.changesSince(clock);

    expect([changes.fresh, names(changes)]).toEqual([false, ["create a.txt"]]);
  });

  it("answers fresh, with no events and its own clock, for a clock it cannot answer", async () => {
    const dir = freshDir();
    const other = await started({ ...HELD, paths: freshDir() });
    const w = await started({ ...HELD, paths: dir });
    const own = w.clock;
    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();
    const tokens = [other.clock, "", "x", `${own}0`, own.replace(/:\d+$/, ":99")];

    const answers = tokens.map((t) => w.changesSince(t));

    expect(answers.map((a) => [a.fresh, a.events.length, a.clock === w.clock])).toEqual(
      tokens.map(() => [true, 0, true]),
    );
  });

  it("answers fresh for a clock older than the history it keeps", async () => {
    const restore = setWatcherHistoryCap(2);
    try {
      const dir = freshDir();
      const w = await started({ ...HELD, paths: dir });
      const oldest = w.clock;
      for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
        writeFileSync(join(dir, name), "1");
        await w.flush();
      }
      const kept = w.clock;
      writeFileSync(join(dir, "f.txt"), "1");
      await w.flush();

      expect([w.changesSince(oldest).fresh, names(w.changesSince(kept))]).toEqual([true, ["create f.txt"]]);
    } finally {
      restore();
    }
  });
});
