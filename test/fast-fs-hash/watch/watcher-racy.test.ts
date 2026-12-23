import {
  chmodSync,
  closeSync,
  constants,
  futimesSync,
  lutimesSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { binding } from "../../../packages/fast-fs-hash/src/core/init-native";
import { tmpRoot } from "../_tmp-root";
import { DEFAULT_BACKEND, WATCH_BACKENDS } from "./_backends";
import { foldLoadSplits } from "./_load-splits";

const TMP_DIR = tmpRoot("watch-racy");
/** libuv's open flag for a Windows handle that shares nothing (uv/win.h); Node exports no name for it. */
const UV_FS_O_EXLOCK = 0x10000000;
const OLD_S = 1_000_000_000; // 2001: far from the clock, so a write would have moved it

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

/** The next whole second: an mtime a coarse volume (HFS+, FAT) could give a file written now, within its tick. */
function nextSecond(): number {
  return Math.floor(Date.now() / 1000) + 1;
}

/** Fails unless now is within `at`'s tick (3 s for a whole-second mtime, FSH_RACY_COARSE_NS in file-stamp.h): a
 *  file read before now was then read within it, the premise of a write that keeps `at`, since a read past the tick
 *  takes an equal stat as unchanged. */
function expectReadWithinTick(at: number): void {
  expect(Date.now(), "the file read within its mtime's tick").toBeLessThan((at + 3) * 1000);
}

/** `content` written to `path`, its mtime then set to `seconds`: a write the stat shows only by its size. */
function writeAt(path: string, content: string, seconds: number): void {
  writeFileSync(path, content);
  utimesSync(path, seconds, seconds);
}

/** `content` written over `path` in place, its mtime set to `seconds` through the same handle before it closes: Windows
 *  holds an in-place write's record until the close, so no read sees the write's own mtime. */
function rewriteAt(path: string, content: string, seconds: number): void {
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, content, 0);
    futimesSync(fd, seconds, seconds);
  } finally {
    closeSync(fd);
  }
}

/** Each event in `batches` as "<type> <path from dir>", folded (foldLoadSplits): a write and its mtime set may land
 *  in two batches. */
function netIn(dir: string, batches: WatchBatch[]): string[] {
  return foldLoadSplits(batches).flatMap((b) =>
    b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`),
  );
}

describe.each(WATCH_BACKENDS)("Watcher, a write within one mtime tick (%s)", (backend) => {
  const resolved = backend === "default" ? DEFAULT_BACKEND : backend;
  /** Poll sees no write, and an FSEvents write flag or a Windows MODIFIED record may be of a write already read: each
   *  judges a file within a tick of its mtime by its content. */
  const BY_CONTENT = resolved === "poll" || resolved === "fsevents" || resolved === "windows";
  /** FSEvents reads off the loop thread, so a read may land between a write and its mtime set back, a change it
   *  reports. Windows does too, but rewriteAt's write is one record at its close, and the other backends read on the
   *  loop (poll at the scans flush asks): a synchronous write-then-set is one change to them. */
  const READS_BETWEEN = resolved === "fsevents";

  async function watch(dir: string, extra: Partial<WatchOptions> = {}): Promise<{ w: Watcher; batches: WatchBatch[] }> {
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      pollIntervalMs: 60_000, // poll scans only when flush asks
      debounceMs: 10,
      gitignore: false,
      ...extra,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    await w.start().flush();
    return { w, batches };
  }

  function fresh(): string {
    const d = join(TMP_DIR, `d${dirSeq++}`);
    mkdirSync(d, { recursive: true });
    return d;
  }

  it.each(
    [
      {
        step: "a same-size write that keeps the file's mtime, read within a tick of it",
        at: "next",
        now: "bbbb",
        seen: ["update f.txt"],
      },
      { step: "a same-size write whose mtime is set back to one long before", at: "old", now: "bbbb", seen: [] },
      { step: "a same-size write whose mtime is set back to one an hour ahead", at: "ahead", now: "bbbb", seen: [] },
      {
        step: "the same bytes written again within the tick",
        at: "next",
        now: "aaaa",
        seen: BY_CONTENT ? [] : ["update f.txt"],
      },
    ].filter((row) => row.seen.length > 0 || !READS_BETWEEN),
  )("reports $step as $seen", async ({ at, now, seen }) => {
    const dir = fresh();
    // A write sets the mtime near the clock: one far from it cannot hide a write.
    const seconds = at === "next" ? nextSecond() : at === "ahead" ? nextSecond() + 3600 : OLD_S;
    writeAt(join(dir, "f.txt"), "aaaa", seconds);
    const { w, batches } = await watch(dir);
    if (at === "next") {
      expectReadWithinTick(seconds);
    }
    const before = netIn(dir, batches.splice(0)); // the write before start, seen by the walk: no event of it

    rewriteAt(join(dir, "f.txt"), now, seconds); // by content where BY_CONTENT; kqueue and inotify see the write
    await w.flush();

    expect([before, netIn(dir, batches)]).toEqual([[], seen]);
  });

  it("reports such a write to a file made after start", async () => {
    const dir = fresh();
    const { w, batches } = await watch(dir);
    const at = nextSecond();
    writeAt(join(dir, "f.txt"), "aaaa", at);
    await w.flush();
    expectReadWithinTick(at);
    const made = netIn(dir, batches.splice(0));

    writeAt(join(dir, "f.txt"), "bbbb", at);
    await w.flush();

    expect([made, netIn(dir, batches)]).toEqual([["create f.txt"], ["update f.txt"]]);
  });

  it("reports such a write to a file in a root added after start", async () => {
    const dir = fresh();
    const added = fresh();
    const at = nextSecond();
    writeAt(join(added, "f.txt"), "aaaa", at);
    const { w, batches } = await watch(dir);
    w.add(added); // baselines the root before it returns
    expectReadWithinTick(at);

    writeAt(join(added, "f.txt"), "bbbb", at);
    await w.flush();

    expect(netIn(added, batches)).toEqual(["update f.txt"]);
  });

  it("reports such a write to a file listed after start", async () => {
    const dir = fresh();
    const at = nextSecond();
    writeAt(join(dir, "f.txt"), "aaaa", at);
    writeAt(join(dir, "g.txt"), "gggg", OLD_S);
    const { w, batches } = await watch(dir, { paths: undefined, files: [join(dir, "g.txt")] });
    w.addFiles(join(dir, "f.txt")); // baselines the file before it returns
    expectReadWithinTick(at);

    rewriteAt(join(dir, "f.txt"), "bbbb", at);
    await w.flush();

    expect(netIn(dir, batches)).toEqual(["update f.txt"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports nothing for a mode change alone to a file listed again after it was unlisted and rewritten within the tick",
    async () => {
      const dir = fresh();
      const file = join(dir, "f.txt");
      const at = nextSecond();
      writeAt(file, "aaaa", at);
      writeAt(join(dir, "g.txt"), "gggg", OLD_S);
      const { w, batches } = await watch(dir, { paths: undefined, files: [file, join(dir, "g.txt")] });
      expectReadWithinTick(at);
      w.setFiles([join(dir, "g.txt")]);
      writeAt(file, "bbbb", at); // unwatched: its listing again reads this content
      w.setFiles([file, join(dir, "g.txt")]);
      await w.flush();
      const relisted = netIn(dir, batches.splice(0));

      chmodSync(file, 0o444);
      await w.flush();

      expect({ relisted, changed: netIn(dir, batches) }).toEqual({ relisted: [], changed: [] });
    },
  );

  it.each([
    { how: "a followed link", extra: (_link: string): Partial<WatchOptions> => ({ followSymlinks: true }) },
    {
      how: "a listed member link",
      extra: (link: string): Partial<WatchOptions> => ({ paths: undefined, files: [link] }),
    },
  ])("reports such a write to the target outside the tree of $how, at the link", async (row) => {
    const dir = fresh();
    const outside = fresh();
    const at = nextSecond();
    writeAt(join(outside, "t.txt"), "aaaa", at);
    symlinkSync(join(outside, "t.txt"), join(dir, "l"));
    const { w, batches } = await watch(dir, row.extra(join(dir, "l")));
    expectReadWithinTick(at);

    writeAt(join(outside, "t.txt"), "bbbb", at);
    await w.flush();

    expect(netIn(dir, batches)).toEqual(["update l"]);
  });

  it.each([
    { how: "a file root", root: (dir: string) => join(dir, "f.txt"), seen: "update f.txt" },
    { how: "a file root that is a link, at the link", root: (dir: string) => join(dir, "l"), seen: "update l" },
  ])("reports such a write to $how", async (row) => {
    const dir = fresh();
    const outside = fresh();
    const at = nextSecond();
    writeAt(join(dir, "f.txt"), "aaaa", at);
    writeAt(join(outside, "t.txt"), "aaaa", at);
    symlinkSync(join(outside, "t.txt"), join(dir, "l"));
    const { w, batches } = await watch(dir, { paths: row.root(dir) });
    expectReadWithinTick(at);

    writeAt(row.seen === "update l" ? join(outside, "t.txt") : join(dir, "f.txt"), "bbbb", at);
    await w.flush();

    expect(netIn(dir, batches)).toEqual([row.seen]);
  });

  it("reports nothing for a followed link's own mtime set within its target's tick, at it and under a link to its folder", async () => {
    const dir = fresh();
    const outside = fresh();
    const at = nextSecond();
    writeAt(join(outside, "u.txt"), "aaaa", at);
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(outside, "u.txt"), join(dir, "sub", "m"));
    symlinkSync(join(dir, "sub"), join(dir, "l"), "dir");
    const { w, batches } = await watch(dir, { followSymlinks: true });
    expectReadWithinTick(at);

    lutimesSync(join(dir, "sub", "m"), at, at); // the link's own times, its target unchanged
    writeFileSync(join(dir, "marker"), "1");
    await w.flush();

    expect(netIn(dir, batches)).toEqual(["create marker"]);
  });

  it("reports nothing for a link in the tree, its own mtime within the tick, when the file outside it is rewritten", async () => {
    const dir = fresh();
    const outside = fresh();
    writeFileSync(join(outside, "t.txt"), "aaaa");
    symlinkSync(join(outside, "t.txt"), join(dir, "l"));
    const at = nextSecond();
    lutimesSync(join(dir, "l"), at, at); // the link itself racy: its content is its target path, not the file's
    const { w, batches } = await watch(dir);
    expectReadWithinTick(at);

    writeFileSync(join(outside, "t.txt"), "bbbb");
    await w.flush();

    expect(netIn(dir, batches)).toEqual([]);
  });

  it("reports a write after start once, its mtime the clock's", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "f.txt"), "aaaa");
    const { w, batches } = await watch(dir);

    writeFileSync(join(dir, "f.txt"), "bbbb", { flag: "r+" }); // not emptied first, a change of its own
    await w.flush();

    expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path)}`))).toEqual(["update f.txt"]);
  });

  // FSEvents answers a flush by a rescan only under the stall knob; poll's flush is always a scan.
  it.runIf(resolved === "fsevents" || resolved === "poll")(
    "reports such a write once, inside the flush, when a rescan answers the flush",
    async () => {
      const dir = fresh();
      const at = nextSecond();
      writeAt(join(dir, "f.txt"), "aaaa", at);
      process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = "1"; // FSEvents answers each flush by a rescan
      try {
        const { w, batches } = await watch(dir, { alwaysStat: true });
        // The events carrying the write's final stat: off the loop thread the stat before the mtime set may be read too.
        const raw = () =>
          batches.flatMap((b) =>
            b.events
              .filter((e) => e.mtimeMs === at * 1000 && e.path.endsWith("f.txt"))
              .map((e) => `${e.type} ${relative(dir, e.path)}`),
          );
        batches.length = 0;
        expectReadWithinTick(at);

        writeAt(join(dir, "f.txt"), "bbbb", at);
        await w.flush();
        const inFlush = raw();
        if (resolved === "fsevents") {
          // The write's own event comes after the rescan: a file written after it arrives behind it in the stream.
          writeFileSync(join(dir, "later.txt"), "");
          await expect.poll(() => batches.some((b) => b.events.some((e) => e.path.endsWith("later.txt")))).toBe(true);
        }

        expect([inFlush, raw()]).toEqual([["update f.txt"], ["update f.txt"]]);
      } finally {
        delete process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
      }
    },
  );

  it.runIf(resolved === "fsevents")("counts for the tests' reader each rescan of every root", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "f.txt"), "aaaa");
    process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = "1"; // a rescan answers a flush whose cookie is not back by then
    try {
      const w = (await watch(dir)).w;
      const before = binding.watchDropsForTests()!.rescans;
      await vi.waitFor(async () => {
        await w.flush();
        expect(binding.watchDropsForTests()!.rescans).toBeGreaterThan(before);
      });
      expect(binding.watchDropsForTests()!.longestNs).toBeGreaterThan(0);
    } finally {
      delete process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
    }
  });

  it.skipIf(process.platform === "win32")(
    "reports a link in the tree pointed elsewhere within the tick, at a target name as long",
    async () => {
      const dir = fresh();
      writeFileSync(join(dir, "t1.ts"), "one");
      writeFileSync(join(dir, "t2.ts"), "two");
      symlinkSync("t1.ts", join(dir, "l"));
      const at = nextSecond();
      lutimesSync(join(dir, "l"), at, at); // ext4 may give the new link the freed inode: only its target path tells
      const { w, batches } = await watch(dir);

      expectReadWithinTick(at);
      rmSync(join(dir, "l"));
      symlinkSync("t2.ts", join(dir, "l")); // as ln -sf does
      lutimesSync(join(dir, "l"), at, at);
      await w.flush();

      expect(netIn(dir, batches)).toEqual(["update l"]);
    },
  );

  it.runIf(resolved === "poll").each([
    { how: "truncated, then written at the same size", flags: "w" },
    { how: "written in place at the same size, its racy record equal to the stale listing", flags: "r+" },
  ])("reports a write once when its handle closes after a flush: $how", async (row) => {
    const dir = fresh();
    const at = nextSecond();
    writeAt(join(dir, "f.txt"), "aaaa", at);
    const { w, batches } = await watch(dir);

    const fd = openSync(join(dir, "f.txt"), row.flags); // held across a scan
    const seen = (b: WatchBatch[]) => b.flatMap((x) => x.events).map((e) => `${e.type} ${relative(dir, e.path)}`);
    let held: string[];
    try {
      writeSync(fd, "bbbb", 0);
      await w.flush();
      held = seen(batches.splice(0));
    } finally {
      closeSync(fd);
    }
    if (process.platform === "win32") {
      // real wait: NTFS's listing catches up with the close within about 30 ms, and no state Node reads shows it
      // (readdir has no stat): the scan after it is the one that could report the write again.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await w.flush();

    expect({ held, closed: seen(batches) }).toEqual({ held: ["update f.txt"], closed: [] });
  });

  it("reports nothing after start for writes made before it, each within the tick", async () => {
    const dir = fresh();
    const at = nextSecond();
    for (let i = 0; i < 20; i++) {
      writeAt(join(dir, `f${i}.txt`), "aaaa", at);
    }
    const { w, batches } = await watch(dir);
    expectReadWithinTick(at);
    await w.flush();

    expect(netIn(dir, batches)).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports such a write at the read that cannot open the file, and not again once it is readable",
    async () => {
      const dir = fresh();
      const at = nextSecond();
      writeAt(join(dir, "f.txt"), "aaaa", at);
      const { w, batches } = await watch(dir);
      expectReadWithinTick(at);

      writeAt(join(dir, "f.txt"), "bbbb", at);
      chmodSync(join(dir, "f.txt"), 0o000);
      await w.flush();
      const unreadable = netIn(dir, batches.splice(0));
      chmodSync(join(dir, "f.txt"), 0o644);
      await w.flush();

      expect([unreadable, netIn(dir, batches)]).toEqual([["update f.txt"], []]);
    },
  );

  it.skipIf(READS_BETWEEN || process.platform === "win32" || process.getuid?.() === 0)(
    "reports nothing more once a file, unreadable when its write was seen, is readable again unchanged",
    async () => {
      const dir = fresh();
      const at = nextSecond();
      writeAt(join(dir, "f.txt"), "aaaa", at);
      const { w, batches } = await watch(dir);
      expectReadWithinTick(at);

      writeAt(join(dir, "f.txt"), "bbbbb", at); // its size tells the write
      chmodSync(join(dir, "f.txt"), 0o000);
      await w.flush();
      chmodSync(join(dir, "f.txt"), 0o644);
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path)}`))).toEqual([
        "update f.txt",
      ]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a mode change alone within the tick that leaves the file unreadable where content is compared",
    async () => {
      const dir = fresh();
      const at = nextSecond();
      writeAt(join(dir, "f.txt"), "aaaa", at);
      const { w, batches } = await watch(dir);
      expectReadWithinTick(at);

      chmodSync(join(dir, "f.txt"), 0o000);
      await w.flush();
      chmodSync(join(dir, "f.txt"), 0o644);

      expect(netIn(dir, batches)).toEqual(BY_CONTENT ? ["update f.txt"] : []);
    },
  );

  it.each(
    [
      { step: "a mode change alone", change: (file: string) => chmodSync(file, 0o444) }, // Windows: its read-only flag
      {
        step: "its times set again to their own values",
        change: (file: string, at: number) => utimesSync(file, at, at),
      },
    ].flatMap((row) => [
      { ...row, root: "its folder" },
      { ...row, root: "the file itself" },
    ]),
  )("reports nothing for $step within the tick, the file readable, watched as $root", async (row) => {
    const dir = fresh();
    const at = nextSecond();
    writeAt(join(dir, "f.txt"), "aaaa", at);
    const { w, batches } = await watch(dir, row.root === "its folder" ? {} : { paths: join(dir, "f.txt") });
    expectReadWithinTick(at);

    row.change(join(dir, "f.txt"), at); // Windows sends a write's record for either
    await w.flush();

    expect(netIn(dir, batches)).toEqual([]);
  });

  it.runIf(resolved === "windows")(
    "reports a same-size write within the tick after one read while a writer held the file without read sharing",
    async () => {
      const dir = fresh();
      const file = join(dir, "f.txt");
      const at = nextSecond();
      writeAt(file, "aaaa", at);
      const { w, batches } = await watch(dir);
      const stat = () => {
        const s = statSync(file, { bigint: true });
        return `${s.size} ${s.mtimeNs}`;
      };
      // Each write's mtime is set on its handle before it writes, so no read sees the write's own mtime.
      const tick = at + 1;
      // Its record comes while the writer holds it, so its read is refused; no record follows the close. The write
      // moves the mtime, so the premise of `after` is that refused read within the write's own tick, not `at`'s.
      const held = openSync(file, constants.O_RDWR | UV_FS_O_EXLOCK);
      futimesSync(held, tick, tick);
      writeSync(held, "bbbb", 0);
      await w.flush();
      expectReadWithinTick(tick);
      closeSync(held);
      await w.flush();
      const whileHeld = netIn(dir, batches.splice(0));
      const heldStat = stat();

      // The content before the hold back, at the same size and the very mtime that read saw, as a second write within
      // its tick leaves them.
      const again = openSync(file, "r+");
      futimesSync(again, tick, tick);
      writeSync(again, "aaaa", 0);
      closeSync(again);
      const statKept = stat() === heldStat;
      const rewritten = readFileSync(file, "utf8");
      await w.flush();

      expect({ whileHeld, again: [statKept, rewritten], after: netIn(dir, batches) }).toEqual({
        whileHeld: ["update f.txt"],
        again: [true, "aaaa"],
        after: ["update f.txt"],
      });
    },
  );

  it.runIf(resolved === "windows")(
    "reports a record within the tick of a file past 1 MiB, a write or not",
    async () => {
      const dir = fresh();
      const at = nextSecond();
      writeAt(join(dir, "f.txt"), "a".repeat((1 << 20) + 1), at);
      const { w, batches } = await watch(dir);
      expectReadWithinTick(at);

      utimesSync(join(dir, "f.txt"), at, at); // its record: too large to read, an equal racy stat reports
      await w.flush();

      expect(netIn(dir, batches)).toEqual(["update f.txt"]);
    },
  );
});
