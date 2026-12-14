import { fork, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import type { WatchBackend, WatchBatch, WatchEvent, WatchOptions } from "fast-fs-hash";
import { toComparablePath, WatchError, Watcher, watch } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";
import { DEFAULT_BACKEND, UNSUPPORTED_BACKEND, WATCH_BACKENDS } from "./_backends";
import { waitFor } from "./_wait-for";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch");

/** Whether the test folder's volume ignores a name's case (macOS and Windows by default; not Linux, FreeBSD). */
const CASE_INSENSITIVE = (() => {
  mkdirSync(TMP_DIR, { recursive: true });
  const probe = join(TMP_DIR, "case-probe");
  writeFileSync(probe, "");
  return existsSync(join(TMP_DIR, "CASE-PROBE"));
})();

/** Windows refuses a rename onto an existing folder or folder link (EPERM): steps swapping one in place cannot run. */
const WINDOWS = process.platform === "win32";

// Poll fast in tests so scans + debounce settle well within the timeout.
const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100, gitignore: false } as const; // fixtures sit in this checkout: its .gitignore is not theirs

let dirSeq = 0;
const watchers: Watcher[] = [];

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    // The watchers a failed or timed-out test left: a swap to poll (an OS limit) or a watcher not watching names it.
    console.error(`watchers: ${JSON.stringify(watchers.map((w) => ({ backend: w.backend, watching: w.watching })))}`);
  }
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

function toPosix(p: string): string {
  return process.platform === "win32" ? p.replaceAll("\\", "/") : p;
}

/** `p`'s long spelling on macOS APFS: through the Data volume's mount point, which its firmlinks hide. */
function firmlinked(p: string): string {
  return `/System/Volumes/Data${realpathSync.native(p)}`;
}

/** Whether this machine has a second spelling of the test folders (macOS APFS with a Data volume). */
const HAS_FIRMLINK = process.platform === "darwin" && existsSync(firmlinked(__dirname));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** The backends that read their events on the loop thread, between JS's calls, so see no write half done. */
const LOOP_BACKENDS: readonly string[] = ["kqueue", "inotify"];

/** Each collected array's batches as the watcher delivered them, unfolded and never spliced: a failure's evidence. */
const rawBatches = new WeakMap<WatchBatch[], WatchBatch[]>();

/** The batches `collect` received for `batches`, as delivered. */
function rawOf(batches: WatchBatch[]): WatchBatch[] {
  return rawBatches.get(batches) ?? [];
}

/** A watcher (tracked for teardown), not started, and its batches, those not yet spliced off as one step's: folded
 *  (foldLoadSplits) unless its backend is a loop one. A row reading several steps splices each off at its end. */
function collect(options: WatchOptions): { w: Watcher; batches: WatchBatch[] } {
  const batches: WatchBatch[] = [];
  const raw: WatchBatch[] = [];
  const w = new Watcher({
    ...options,
    onChange: (b) => {
      raw.push(b);
      batches.push(b);
      if (!LOOP_BACKENDS.includes(w.backend)) {
        batches.splice(0, batches.length, ...foldLoadSplits(batches));
      }
    },
  });
  watchers.push(w);
  rawBatches.set(batches, raw);
  return { w, batches };
}

/** Start a watcher as `collect` makes it, and collect its batches. */
async function startCollect(options: WatchOptions): Promise<WatchBatch[]> {
  const { w, batches } = collect(options);
  await w.start().flush();
  return batches;
}

function has(batches: WatchBatch[], path: string, type?: string): boolean {
  const want = toPosix(path);
  return batches.some((b) => b.events.some((e) => e.path === want && (type === undefined || e.type === type)));
}

/** `batches` with what load splits across them folded: an update after the path's create or update in an earlier batch
 *  merges into that event (a file seen empty, then written); a create and a later batch's delete undoing it both go.
 *  Anything else stays, two events of one path in one batch included when no earlier batch holds that path. */
function foldLoadSplits(batches: WatchBatch[]): WatchBatch[] {
  const kept: (WatchEvent | null)[][] = batches.map((b) => [...b.events]);
  const last = new Map<string, [number, number]>(); // a path's latest create or update, from a batch before this one
  const added: [string, [number, number]][] = []; // this batch's, moved to `last` at its end
  batches.forEach((b, bi) => {
    const folded = new Set<string>(); // paths this batch already folded: a second event of one path stays
    b.events.forEach((e, ei) => {
      const key = `${e.path}${e.isDir ? "/" : ""}`;
      const at = folded.has(key) ? undefined : last.get(key);
      const earlier = at && kept[at[0]]![at[1]]!;
      folded.add(key);
      if (at && earlier && e.type === "update") {
        kept[at[0]]![at[1]] = { ...e, type: earlier.type };
        kept[bi]![ei] = null;
        return;
      }
      if (at && earlier && e.type === "delete" && earlier.type === "create") {
        kept[at[0]]![at[1]] = null;
        kept[bi]![ei] = null;
        last.delete(key);
        return;
      }
      last.delete(key);
      if (e.type !== "delete") {
        added.push([key, [bi, ei]]);
      }
    });
    for (const [key, at] of added.splice(0)) {
      last.set(key, at);
    }
  });
  return batches.map((b, bi) => {
    const events = kept[bi]!.filter((e) => e !== null);
    return { ...b, events, paths: events.map((e) => e.path) };
  });
}

/** Every event collected (as `collect` folds them), in arrival order, `type path` relative to `dir`, a folder's
 *  ending in `/`. */
function seenIn(dir: string, batches: WatchBatch[]): string[] {
  return batches.flatMap((b) =>
    b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}${e.isDir ? "/" : ""}`),
  );
}

/** Every event delivered, as `seenIn` spells it, sorted. */
function netIn(dir: string, batches: WatchBatch[]): string[] {
  return seenIn(dir, batches).sort();
}

/** `p`'s 8.3 short spelling (Windows), or `p` where the volume makes none. */
function shortPath(p: string): string {
  const r = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${p}") do @echo %~sI`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  return r.stdout.trim() || p;
}

/** A WatchError's code; any other error (a listener's throw) by its message. */
function errorCode(e: Error): string {
  return e instanceof WatchError ? e.code : e.message;
}

const CHILD_SCRIPT = join(__dirname, "..", "_child-process-helper.mjs");

describe("foldLoadSplits", () => {
  it("folds only what batches split, into the earlier event with the later's fields: a create then its delete or update in one batch both stay", () => {
    const at = (type: WatchEvent["type"], name: string, size = 0): WatchEvent => ({
      type,
      path: `/d/${name}`,
      isDir: false,
      size,
    });
    const netIn = (batches: WatchBatch[]) =>
      foldLoadSplits(batches)
        .flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(3)} ${e.size}`))
        .sort();
    const batch = (...events: WatchEvent[]): WatchBatch => ({
      events,
      paths: events.map((e) => e.path),
      overflow: false,
    });

    expect({
      split: netIn([
        batch(at("create", "a")),
        batch(at("delete", "a"), at("create", "b")),
        batch(at("update", "b", 2)),
      ]),
      within: netIn([batch(at("create", "a"), at("delete", "a"), at("create", "b"), at("update", "b"))]),
      twiceLater: netIn([batch(at("update", "f", 1)), batch(at("update", "f", 2), at("update", "f", 3))]),
    }).toEqual({
      twiceLater: ["update f 2", "update f 3"],
      split: ["create b 2"],
      within: ["create a 0", "create b 0", "delete a 0", "update b 0"],
    });
  });
});

for (const backend of WATCH_BACKENDS) {
  const label = backend;
  const opts = (extra?: Partial<WatchOptions>): WatchOptions => ({ backend, ...FAST, ...extra });
  /** Whether the backend scans on a thread of its own, beside JS's own file system calls. */
  const SCANS_BESIDE_JS = ["poll", "windows"].includes(backend === "default" ? DEFAULT_BACKEND : backend);
  /** Whether the backend reads its events on the loop thread, between JS's own calls. */
  const EVENTS_ON_LOOP = LOOP_BACKENDS.includes(backend === "default" ? DEFAULT_BACKEND : backend);

  /** As another program's slower step: the backend handles the events so far before JS's next call, and no root
   *  check runs meanwhile (a loop-thread backend gets two loop turns, the others a held JS thread). */
  async function aMomentLater(): Promise<void> {
    if (EVENTS_ON_LOOP) {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }

  /** Fork a child that starts a watcher, then report whether it exited unprompted. */
  async function childExitsOnItsOwn(watchArgs: Record<string, unknown>): Promise<boolean> {
    const dir = freshDir();
    const child = fork(CHILD_SCRIPT, [JSON.stringify({ mode: "watch-ref", dir, backend, ...watchArgs })]);
    try {
      await new Promise<void>((res, rej) => {
        child.once("message", () => res());
        child.once("exit", () => rej(new Error("child exited before it was ready")));
      });
      // Long enough that a non-keepalive loop has drained many times over.
      const exited = await Promise.race([
        new Promise<boolean>((res) => child.once("exit", () => res(true))),
        sleep(1500).then(() => false),
      ]);
      return exited;
    } finally {
      child.kill();
    }
  }

  describe(`Watcher [${label}] — tree mode`, () => {
    it("detects file creation under a watched root", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      const file = join(dir, "new.txt");
      writeFileSync(file, "hello");

      await waitFor(() => has(batches, file, "create"));
      expect(has(batches, file, "create")).toBe(true);
    });

    it("detects file updates (content change)", async () => {
      const dir = freshDir();
      const file = join(dir, "a.txt");
      writeFileSync(file, "one");

      const batches = await startCollect(opts({ paths: dir }));

      writeFileSync(file, "one-two-three"); // different size → guaranteed change
      await waitFor(() => has(batches, file, "update"));
      expect(has(batches, file, "update")).toBe(true);
    });

    it("detects file deletion", async () => {
      const dir = freshDir();
      const file = join(dir, "gone.txt");
      writeFileSync(file, "bye");

      const batches = await startCollect(opts({ paths: dir }));

      rmSync(file);
      await waitFor(() => has(batches, file, "delete"));
      expect(has(batches, file, "delete")).toBe(true);
    });

    it.each([
      { name: "a file", from: "a.txt", to: "A.txt", file: "", expected: ["create A.txt", "delete a.txt"] },
      { name: "a folder", from: "a", to: "A", file: "x.txt", expected: ["create A/x.txt", "delete a/x.txt"] },
    ])(
      "reports a rename that only changes $name's case as the old name's delete and the new name's create, without a flush()",
      async (c) => {
        const dir = freshDir();
        if (c.file) {
          mkdirSync(join(dir, c.from));
          writeFileSync(join(dir, c.from, c.file), "1");
        } else {
          writeFileSync(join(dir, c.from), "1");
        }
        const batches = await startCollect(opts({ paths: dir }));

        renameSync(join(dir, c.from), join(dir, c.to));
        await waitFor(() => seenIn(dir, batches).length >= 2);

        expect(seenIn(dir, batches).sort()).toEqual(c.expected);
      },
    );

    it.runIf(WINDOWS)(
      "reports files reached through their 8.3 short names by their long names, without a flush()",
      async (ctx) => {
        const dir = freshDir();
        const outside = join(dir, "..", `${basename(dir)}-out.txt`);
        mkdirSync(join(dir, "a long folder name"));
        mkdirSync(join(dir, "an ignored folder"));
        writeFileSync(join(dir, "a long file name.txt"), "1");
        writeFileSync(join(dir, "an ignored folder", "y.txt"), "1");
        const file = shortPath(join(dir, "a long file name.txt"));
        if (basename(file) === "a long file name.txt") {
          ctx.skip("this volume makes no 8.3 names");
        }
        const batches = await startCollect(opts({ paths: dir, ignore: ["an ignored folder"] }));
        const put = (path: string) => {
          writeFileSync(outside, "1");
          renameSync(outside, path); // in whole: a write after the create could be a second event
        };
        const steps: [() => void, string[]][] = [
          [() => put(join(dir, "notes.txt~")), ["create notes.txt~"]],
          [() => appendFileSync(file, "2"), ["update a long file name.txt"]],
          [
            () => {
              appendFileSync(join(shortPath(join(dir, "an ignored folder")), "y.txt"), "2");
              put(join(shortPath(join(dir, "a long folder name")), "x.txt"));
            },
            ["create a long folder name/x.txt"],
          ],
          [
            () => renameSync(file, join(dir, "a long file name 2.txt")), // may take the alias the rename frees
            ["create a long file name 2.txt", "delete a long file name.txt"],
          ],
          [() => rmSync(shortPath(join(dir, "a long file name 2.txt"))), ["delete a long file name 2.txt"]],
          [() => put(join(dir, "end.txt")), ["create end.txt"]], // lands after anything the step before reported
        ];
        for (const [act, expected] of steps) {
          act();
          await waitFor(() => seenIn(dir, batches).length >= expected.length);
          expect(netIn(dir, batches.splice(0))).toEqual(expected);
        }
      },
    );

    it.runIf(WINDOWS)(
      "reports a file root's writes made through its 8.3 short name, without a flush()",
      async (ctx) => {
        const dir = freshDir();
        const root = join(dir, "a long file name.txt");
        writeFileSync(root, "1");
        const file = shortPath(root);
        if (basename(file) === basename(root)) {
          ctx.skip("this volume makes no 8.3 names");
        }
        const batches = await startCollect(opts({ paths: root }));

        appendFileSync(file, "2");
        await waitFor(() => seenIn(dir, batches).length > 0);

        expect(seenIn(dir, batches)).toEqual(["update a long file name.txt"]);
      },
    );

    it.skipIf(!CASE_INSENSITIVE).each([
      { name: "a folder root", from: "a", to: "A", file: "a/x.txt", seen: "update a/x.txt" },
      { name: "a file root", from: "a.txt", to: "A.txt", file: "a.txt", seen: "update a.txt" },
    ])("keeps reporting the writes in $name renamed only in case, without a flush()", async (c) => {
      const dir = freshDir();
      if (c.file !== c.from) {
        mkdirSync(join(dir, c.from));
      }
      writeFileSync(join(dir, c.file), "1");
      const batches = await startCollect(opts({ paths: join(dir, c.from), alwaysStat: true }));
      const file = toPosix(join(dir, c.file));
      const sized = (size: number) => batches.some((b) => b.events.some((e) => e.path === file && e.size === size));

      renameSync(join(dir, c.from), join(dir, c.to));
      writeFileSync(join(dir, c.file), "22");
      await waitFor(() => sized(2)); // each step waits for its own write, not a half of the one before
      const first = seenIn(dir, batches.splice(0));
      writeFileSync(join(dir, c.file), "333");
      await waitFor(() => sized(3));

      expect([...first, ...seenIn(dir, batches)]).toEqual([c.seen, c.seen]);
    });

    it.skipIf(!CASE_INSENSITIVE)(
      "reports a file root spelled in another case than on disk by its updates when saved atomically",
      async () => {
        const dir = freshDir();
        writeFileSync(join(dir, "foo.txt"), "1");
        const root = join(dir, "Foo.txt");
        const batches = await startCollect(opts({ paths: root }));
        const w = watchers[watchers.length - 1];

        writeFileSync(join(dir, "tmp"), "22");
        renameSync(join(dir, "tmp"), join(dir, "foo.txt"));
        await w.flush();
        const first = seenIn(dir, batches.splice(0));
        writeFileSync(join(dir, "foo.txt"), "333");
        await w.flush();

        expect([...first, ...seenIn(dir, batches)]).toEqual(["update Foo.txt", "update Foo.txt"]);
      },
    );

    it("watches a folder moved in over a folder of the same name", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["stage"] }));
      const w = watchers[watchers.length - 1];
      const seen = () => batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));

      mkdirSync(join(dir, "stage")); // the root's own change comes first, then the folder's removal
      writeFileSync(join(dir, "stage", "n.txt"), "1");
      rmSync(join(dir, "sub"), { recursive: true });
      renameSync(join(dir, "stage"), join(dir, "sub"));
      await w.flush();
      const moved = seen().sort();
      batches.splice(0);
      writeFileSync(join(dir, "sub", "n.txt"), "22");
      await w.flush();

      expect({ moved, after: seen() }).toEqual({
        moved: ["create sub/n.txt", "delete sub/f.txt"],
        after: ["update sub/n.txt"],
      });
    });

    it("reports a folder moved into the tree and out again by its files, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(join(dir, "out", "m"), { recursive: true });
      mkdirSync(root);
      writeFileSync(join(dir, "out", "m", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));

      renameSync(join(dir, "out", "m"), join(root, "m"));
      await waitFor(() => seenIn(root, batches).includes("create m/f.txt"));
      const movedIn = seenIn(root, batches.splice(0));
      renameSync(join(root, "m"), join(dir, "out", "n"));
      await waitFor(() => seenIn(root, batches).includes("delete m/f.txt"));

      expect([...movedIn, ...seenIn(root, batches)]).toEqual(["create m/f.txt", "delete m/f.txt"]);
    });

    it("delivers writes behind a followed symlink to a folder and to a file outside the root, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "file.txt"), "1");
      symlinkSync(join(dir, "t"), join(root, "L"));
      symlinkSync(join(dir, "file.txt"), join(root, "F"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      await watchers[watchers.length - 1].flush(); // FSEvents may report the setup's links late
      batches.length = 0;

      const put = (path: string, text: string): void => {
        writeFileSync(join(dir, "stage"), text); // whole, then renamed in: never seen empty
        renameSync(join(dir, "stage"), path);
      };
      put(join(dir, "t", "f.txt"), "22");
      put(join(dir, "t", "g.txt"), "1");
      put(join(dir, "file.txt"), "22");
      await waitFor(() => seenIn(root, batches).length >= 3);

      expect(seenIn(root, batches).sort()).toEqual(["create L/g.txt", "update F", "update L/f.txt"]);
    });

    it("delivers writes behind a followed symlink in a root add() watches, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const added = join(dir, "added");
      mkdirSync(root);
      mkdirSync(added);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(join(dir, "t"), join(added, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      w.add(added);
      await w.flush();
      batches.length = 0;

      writeFileSync(join(dir, "stage"), "22"); // whole, then renamed in: never seen empty
      renameSync(join(dir, "stage"), join(dir, "t", "f.txt"));
      await waitFor(() => seenIn(added, batches).length >= 1);

      expect(seenIn(added, batches)).toEqual(["update L/f.txt"]);
    });

    it("keeps following a kept root's symlinks and stops following a removed root's when setPaths() swaps one root", async () => {
      const dir = freshDir();
      const roots = ["kept", "removed", "added"].map((name) => join(dir, name));
      for (const [i, root] of roots.entries()) {
        mkdirSync(root);
        mkdirSync(join(dir, `t${i}`));
        writeFileSync(join(dir, `t${i}`, "f.txt"), "1");
        symlinkSync(join(dir, `t${i}`), join(root, "L"));
      }
      const batches = await startCollect(opts({ paths: roots.slice(0, 2), followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      w.setPaths([roots[0], roots[2]]);
      await w.flush();
      const swapped = seenIn(dir, batches).sort();
      batches.length = 0;

      for (let i = 0; i < 3; ++i) {
        writeFileSync(join(dir, `t${i}`, "f.txt"), "22");
      }
      await w.flush();

      expect({ swapped, written: seenIn(dir, batches).sort() }).toEqual({
        swapped: [],
        written: ["update added/L/f.txt", "update kept/L/f.txt"],
      });
    });

    it("keeps following a symlink a dropped root named once setPaths() leaves only the root it is in", async () => {
      const dir = freshDir();
      const kept = join(dir, "kept");
      const link = join(kept, "L");
      mkdirSync(kept);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      const batches = await startCollect(opts({ paths: [kept, link], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      w.setPaths([kept]);
      await w.flush();
      const dropped = seenIn(dir, batches).sort();
      batches.length = 0;

      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect({ dropped, written: seenIn(dir, batches) }).toEqual({ dropped: [], written: ["update kept/L/f.txt"] });
    });

    it("reports a followed symlinked folder pointed elsewhere by its files, without a flush()", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      for (const t of ["t1", "t2"]) {
        mkdirSync(join(dir, t));
      }
      writeFileSync(join(dir, "t1", "a.txt"), "1");
      writeFileSync(join(dir, "t2", "b.txt"), "1");
      symlinkSync(join(dir, "t1"), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      await watchers[watchers.length - 1].flush(); // FSEvents may report the setup's link late
      batches.length = 0;

      rmSync(join(root, "L"));
      symlinkSync(join(dir, "t2"), join(root, "L"));
      await waitFor(() => seenIn(root, batches).length >= 2);

      expect(seenIn(root, batches).sort()).toEqual(["create L/b.txt", "delete L/a.txt"]);
    });

    it("keeps watching a file and a folder moved into folders that changed just before", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "d1", "sub"), { recursive: true });
      mkdirSync(join(dir, "d2"));
      writeFileSync(join(dir, "d1", "a.txt"), "1");
      writeFileSync(join(dir, "d1", "sub", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))
          .sort();
      };

      // Each destination folder changes first, so its rescan meets the moved item before the item's own move event.
      writeFileSync(join(dir, "d2", "x.txt"), "1");
      renameSync(join(dir, "d1", "a.txt"), join(dir, "d2", "c.txt"));
      mkdirSync(join(dir, "d2", "n"));
      renameSync(join(dir, "d1", "sub"), join(dir, "d2", "n", "sub"));
      const moved = await step();
      writeFileSync(join(dir, "d2", "c.txt"), "22");
      writeFileSync(join(dir, "d2", "n", "sub", "f.txt"), "22");

      expect({ moved, written: await step() }).toEqual({
        moved: [
          "create d2/c.txt",
          "create d2/n/sub/f.txt",
          "create d2/x.txt",
          "delete d1/a.txt",
          "delete d1/sub/f.txt",
        ],
        written: ["update d2/c.txt", "update d2/n/sub/f.txt"],
      });
    });

    it("reports a symlink in a tree that does not follow links as a file: made, pointed elsewhere, removed", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const link = join(root, "L");
      mkdirSync(root);
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "22");
      const batches = await startCollect(opts({ paths: root }));
      // The live events up to a marker written after the step's change: a flush() would re-read the tree first. It
      // is renamed in whole, so a poll never reads it half written.
      const step = async (marker: string) => {
        writeFileSync(join(dir, marker), "1");
        renameSync(join(dir, marker), join(root, marker));
        await waitFor(() => has(batches, join(root, marker), "create"));
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };

      symlinkSync(join(dir, "a.txt"), link);
      const made = await step("m1");
      rmSync(link);
      symlinkSync(join(dir, "b.txt"), link);
      const repointed = await step("m2");
      writeFileSync(join(dir, "b.txt"), "333"); // the target, outside the root: nothing for the link
      rmSync(link);

      expect({ made, repointed, removed: await step("m3") }).toEqual({
        made: ["create L", "create m1"],
        repointed: ["create m2", "update L"],
        removed: ["create m3", "delete L"],
      });
    });

    it("reports a symlink pointed elsewhere in a tree that does not follow links by flush()", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "t1.ts"), "one");
      writeFileSync(join(dir, "t2.ts"), "two");
      symlinkSync("t1.ts", join(dir, "ln"));
      // A whole second lutimes sets exactly, the old link's and the new one's; not on Linux, where such a re-point
      // keeps size and mtime and ext4 may reuse its inode, a gap no field closes yet.
      const at = new Date(2001, 0, 1);
      const pin = (path: string) => process.platform !== "linux" && lutimesSync(path, at, at);
      pin(join(dir, "ln"));
      const batches = await startCollect(opts({ paths: dir, followSymlinks: false }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      writeFileSync(join(dir, "t1.ts"), "one!"); // the target written: the link itself is unchanged
      await w.flush();
      const written = seenIn(dir, batches.splice(0)).sort();
      rmSync(join(dir, "ln"));
      symlinkSync("t2.ts", join(dir, "ln")); // as ln -sf does, the target's name as long
      pin(join(dir, "ln")); // as a re-point within one tick of the clock leaves it

      await w.flush();
      expect({ written, repointed: seenIn(dir, batches) }).toEqual({
        written: ["update t1.ts"],
        repointed: ["update ln"],
      });
    });

    it("reports nothing for a symlink, not followed, whose times are set to what they were", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "t.ts"), "one");
      symlinkSync("t.ts", join(dir, "ln"));
      const at = new Date(2001, 0, 1);
      lutimesSync(join(dir, "ln"), at, at);
      const batches = await startCollect(opts({ paths: dir, followSymlinks: false }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      lutimesSync(join(dir, "ln"), at, at); // a record of the link: read again, as the first scan read it
      await w.flush();

      expect(seenIn(dir, batches)).toEqual([]);
    });

    it("reports an unfollowed symlink to a file, a folder or nothing as a file with its own size and mtime", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "d"));
      writeFileSync(join(dir, "d", "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root, alwaysStat: true, directories: true }));
      const w = watchers[watchers.length - 1];

      symlinkSync(join(dir, "f.txt"), join(root, "F"));
      symlinkSync(join(dir, "d"), join(root, "D"), "dir");
      symlinkSync(join(dir, "missing"), join(root, "M"));
      await w.flush();

      // Windows lists a link with no size, where Node's lstat gives its target's length: its mtime only there.
      const size = (n: number | undefined) => (process.platform === "win32" ? "-" : n);
      const own = (name: string) => {
        const st = lstatSync(join(root, name));
        return `create ${name} ${size(st.size)} ${st.mtimeMs}`;
      };
      expect(
        batches
          .flatMap((b) =>
            b.events.map(
              (e) => `${e.type} ${toPosix(relative(root, e.path))}${e.isDir ? "/" : ""} ${size(e.size)} ${e.mtimeMs}`,
            ),
          )
          .sort(),
      ).toEqual([own("D"), own("F"), own("M")]);
    });

    it("reports a followed symlinked folder's link made, pointed elsewhere or removed", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "t1"));
      mkdirSync(join(dir, "t2"));
      writeFileSync(join(dir, "t1", "a.txt"), "1");
      writeFileSync(join(dir, "t2", "b.txt"), "22");
      symlinkSync(join(dir, "t1"), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = () =>
        batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();

      rmSync(join(root, "L"));
      symlinkSync(join(dir, "t2"), join(root, "L"));
      await w.flush();
      const retargeted = step();
      symlinkSync(join(dir, "t1"), join(root, "M"));
      await w.flush();
      const linked = step();
      rmSync(join(root, "L"));
      await w.flush();

      expect({ retargeted, linked, unlinked: step() }).toEqual({
        retargeted: ["create L/b.txt", "delete L/a.txt"],
        linked: ["create M/a.txt"],
        unlinked: ["delete L/b.txt"],
      });
    });

    it("reports writes behind a followed symlinked folder live, nested links too, before and after it is pointed elsewhere", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      for (const t of ["t1", "t2", "t3"]) {
        mkdirSync(join(dir, t));
      }
      writeFileSync(join(dir, "t1", "a.txt"), "1");
      writeFileSync(join(dir, "t2", "b.txt"), "22");
      writeFileSync(join(dir, "t3", "c.txt"), "1");
      symlinkSync(join(dir, "t3"), join(dir, "t1", "N"));
      symlinkSync(join(dir, "t1"), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = () =>
        batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      await w.flush(); // FSEvents may report the setup's links late: their rescan would read the writes below
      step();

      writeFileSync(join(dir, "t1", "a.txt"), "11");
      writeFileSync(join(dir, "t3", "c.txt"), "22");
      await w.flush();
      const written = step();
      rmSync(join(root, "L"));
      symlinkSync(join(dir, "t2"), join(root, "L"));
      await w.flush();
      step();
      writeFileSync(join(dir, "t2", "b.txt"), "333");
      await w.flush();

      expect({ written, writtenAfter: step() }).toEqual({
        written: ["update L/N/c.txt", "update L/a.txt"],
        writtenAfter: ["update L/b.txt"],
      });
    });

    it("watches a followed symlinked folder once its missing target appears, and after the target is replaced or recreated", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      symlinkSync(target, join(root, "L"), "dir"); // Windows makes a link to a missing target a file link
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return netIn(root, batches.splice(0));
      };
      await step(); // FSEvents may report the setup's link late

      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "1");
      const appeared = await step();
      writeFileSync(join(target, "a.txt"), "22");
      const written = await step();
      renameSync(target, join(dir, "old"));
      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "333");
      const replaced = await step();
      writeFileSync(join(target, "a.txt"), "4444");
      const writtenAfterReplace = await step();
      rmSync(target, { recursive: true });
      const removed = await step();
      mkdirSync(target);
      writeFileSync(join(target, "b.txt"), "1");
      const recreated = await step();
      writeFileSync(join(target, "b.txt"), "22");

      expect({ appeared, written, replaced, writtenAfterReplace, removed, recreated, last: await step() }).toEqual({
        appeared: ["create L/a.txt"],
        written: ["update L/a.txt"],
        replaced: ["update L/a.txt"],
        writtenAfterReplace: ["update L/a.txt"],
        removed: ["delete L/a.txt"],
        recreated: ["create L/b.txt"],
        last: ["update L/b.txt"],
      });
    });

    it("reports a file under every followed symlink path that reaches it", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(join(root, "s"), { recursive: true });
      mkdirSync(join(root, "c"));
      mkdirSync(join(target, "y"), { recursive: true });
      writeFileSync(join(root, "s", "s.txt"), "1");
      writeFileSync(join(target, "a.txt"), "1");
      writeFileSync(join(target, "y", "f.txt"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      symlinkSync(join(root, "s"), join(root, "K"));
      symlinkSync(join(target, "y"), join(root, "c", "b"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };
      await step(); // FSEvents may report the setup's links late

      writeFileSync(join(target, "a.txt"), "22");
      writeFileSync(join(target, "y", "f.txt"), "22");
      writeFileSync(join(root, "s", "s.txt"), "22");
      const written = await step();
      symlinkSync(target, join(root, "N"));
      const linked = await step();
      rmSync(join(target, "y", "f.txt"));

      expect({ written, linked, removed: await step() }).toEqual({
        written: [
          "update K/s.txt",
          "update L/a.txt",
          "update L/y/f.txt",
          "update M/a.txt",
          "update M/y/f.txt",
          "update c/b/f.txt",
          "update s/s.txt",
        ],
        linked: ["create N/a.txt", "create N/y/f.txt"],
        removed: ["delete L/y/f.txt", "delete M/y/f.txt", "delete N/y/f.txt", "delete c/b/f.txt"],
      });
    });

    it("reports a nested root's followed symlink to the outer root's parent without the outer root under it", async () => {
      const dir = freshDir();
      const outer = join(dir, "a");
      mkdirSync(join(outer, "x"), { recursive: true });
      writeFileSync(join(outer, "y.txt"), "1");
      writeFileSync(join(dir, "s.txt"), "1");
      symlinkSync(dir, join(outer, "x", "L"));
      const batches = await startCollect(opts({ paths: [outer, join(outer, "x")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      writeFileSync(join(outer, "y.txt"), "22");
      writeFileSync(join(dir, "s.txt"), "22");
      await w.flush();

      // a is on the path x/L/a: a cycle, whichever root's walk meets it.
      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(outer, e.path))}`)).sort(),
      ).toEqual(["update x/L/s.txt", "update y.txt"]);
    });

    it("keeps reporting a file through a followed symlink after another symlink to its folder is removed", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };
      await step(); // FSEvents may report the setup's links late

      rmSync(join(root, "L"));
      const unlinked = await step();
      writeFileSync(join(target, "a.txt"), "22");

      expect({ unlinked, written: await step() }).toEqual({
        unlinked: ["delete L/a.txt"],
        written: ["update M/a.txt"],
      });
    });

    it("ignores a file under one followed symlink path only where a glob names that path", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      mkdirSync(target);
      writeFileSync(join(target, "a.log"), "1");
      writeFileSync(join(target, "b.log"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      // Each path's walk skips one of the two files: whichever path lists the folder first, the other still sees it.
      const batches = await startCollect(opts({ paths: root, followSymlinks: true, ignore: ["L/a.*", "M/b.*"] }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's links late
      batches.splice(0);

      writeFileSync(join(target, "a.log"), "22");
      writeFileSync(join(target, "b.log"), "22");
      await w.flush();

      expect(netIn(root, batches)).toEqual(["update L/b.log", "update M/a.log"]);
    });

    it("reports files under a followed symlink to the root's parent by the paths the symlink root's new target leaves", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      for (const t of ["a", "b"]) {
        mkdirSync(join(dir, t, "x"), { recursive: true });
        symlinkSync(dir, join(dir, t, "x", "L"));
      }
      writeFileSync(join(dir, "a", "f.txt"), "1");
      writeFileSync(join(dir, "b", "g.txt"), "1");
      symlinkSync(join(dir, "a"), root);
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
      };
      await step(); // FSEvents may report the setup's links late

      rmSync(root);
      symlinkSync(join(dir, "b"), root);
      const repointed = await step();
      writeFileSync(join(dir, "a", "f.txt"), "22");
      writeFileSync(join(dir, "b", "g.txt"), "22");

      // A folder on a path's own way down is a cycle: before, root is a (x/L/a skipped), after, b (x/L/b skipped).
      expect({ repointed, written: await step() }).toEqual({
        repointed: ["create g.txt", "create x/L/a/f.txt", "delete f.txt", "delete x/L/b/g.txt"],
        written: ["update g.txt", "update x/L/a/f.txt"],
      });
    });

    it("watches a followed symlink to a file through its target's save, removal and recreation", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "f.txt");
      mkdirSync(root);
      writeFileSync(target, "1");
      symlinkSync(target, join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      writeFileSync(join(dir, "f.tmp"), "22");
      renameSync(join(dir, "f.tmp"), target);
      const saved = await step();
      rmSync(target);
      const removed = await step();
      writeFileSync(target, "333");
      const recreated = await step();
      writeFileSync(target, "4444");

      // The batches as delivered name the cause at a load failure: under load the last write was once unreported.
      expect({ saved, removed, recreated, written: await step() }, JSON.stringify(rawOf(batches))).toEqual({
        saved: ["update L"],
        removed: ["delete L"],
        recreated: ["create L"],
        written: ["update L"],
      });
    });

    it.skipIf(!HAS_FIRMLINK)("reports a root spelled through a firmlink in that spelling", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "f.txt"), "1");
      const root = firmlinked(dir);
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step();

      writeFileSync(join(dir, "f.txt"), "22");
      const written = await step();
      writeFileSync(join(dir, "g.txt"), "1");

      expect({ written, created: await step() }).toEqual({ written: ["update f.txt"], created: ["create g.txt"] });
    });

    it("watches each followed symlink to a hard-linked file through its own target", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "e1"));
      mkdirSync(join(dir, "e2"));
      writeFileSync(join(dir, "e1", "a"), "1");
      linkSync(join(dir, "e1", "a"), join(dir, "e2", "b"));
      symlinkSync(join(dir, "e1", "a"), join(root, "L1"));
      symlinkSync(join(dir, "e2", "b"), join(root, "L2"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step(); // FSEvents may report the setup's links late

      writeFileSync(join(dir, "e2", "b.tmp"), "22");
      renameSync(join(dir, "e2", "b.tmp"), join(dir, "e2", "b")); // b is its own file now, a keeps the old one
      const saved = await step();
      writeFileSync(join(dir, "e2", "b"), "333");
      const writtenB = await step();
      writeFileSync(join(dir, "e1", "a"), "4444");

      expect({ saved, writtenB, writtenA: await step() }).toEqual({
        saved: ["update L2"],
        writtenB: ["update L2"],
        writtenA: ["update L1"],
      });
    });

    it.skipIf(!HAS_FIRMLINK)(
      "watches a folder two symlinks reach by both paths when one spells it through a firmlink, in either order",
      async () => {
        const seen: Record<string, string[][]> = {};
        for (const [plain, firm] of [
          ["a", "b"],
          ["b", "a"],
        ]) {
          const dir = freshDir();
          const root = join(dir, "root");
          mkdirSync(root);
          mkdirSync(join(dir, "t"));
          symlinkSync(join(dir, "t"), join(root, plain));
          symlinkSync(firmlinked(join(dir, "t")), join(root, firm));
          const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
          const w = watchers[watchers.length - 1];
          const step = async () => {
            await w.flush();
            return batches
              .splice(0)
              .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
              .sort();
          };
          await step(); // FSEvents may report the setup's links late
          writeFileSync(join(dir, "t", "f.txt"), "1");
          const created = await step();
          writeFileSync(join(dir, "t", "f.txt"), "22");
          seen[`plain ${plain}`] = [created, await step()];
        }
        expect(seen).toEqual({
          "plain a": [
            ["create a/f.txt", "create b/f.txt"],
            ["update a/f.txt", "update b/f.txt"],
          ],
          "plain b": [
            ["create a/f.txt", "create b/f.txt"],
            ["update a/f.txt", "update b/f.txt"],
          ],
        });
      },
    );

    it.skipIf(!HAS_FIRMLINK)("watches a folder a symlink reaches through a firmlink, under the link", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(firmlinked(join(dir, "t")), join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      writeFileSync(join(dir, "t", "f.txt"), "22");
      const written = await step();
      writeFileSync(join(dir, "t", "g.txt"), "1");

      expect({ written, created: await step() }).toEqual({ written: ["update L/f.txt"], created: ["create L/g.txt"] });
    });

    it("reports nothing behind a symlink back to the root made inside it, with followSymlinks", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      writeFileSync(join(root, "r.txt"), "1");
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      mkdirSync(join(root, "d"));
      symlinkSync(root, join(root, "d", "up"));
      await w.flush();
      writeFileSync(join(root, "r.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))).toEqual([
        "update r.txt",
      ]);
    });

    it("reports a write in the root once when a followed symlink in it points at the root's parent folder", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(root);
      writeFileSync(join(root, "r.txt"), "1");
      writeFileSync(join(dir, "s.txt"), "1");
      symlinkSync(dir, join(root, "up"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      await w.flush(); // FSEvents may report the setup's link late
      batches.splice(0);

      writeFileSync(join(root, "r.txt"), "22");
      writeFileSync(join(dir, "s.txt"), "22");
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`)).sort(),
      ).toEqual(["update r.txt", "update up/s.txt"]);
    });

    it("reports a folder replaced by a symlink to a file as its files deleted and the link created, nothing for its target", async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      mkdirSync(join(root, "d"), { recursive: true });
      writeFileSync(join(root, "d", "x.txt"), "1");
      writeFileSync(join(dir, "t.txt"), "1");
      const batches = await startCollect(opts({ paths: root, followSymlinks: false }));
      const w = watchers[watchers.length - 1];

      rmSync(join(root, "d"), { recursive: true });
      symlinkSync(join(dir, "t.txt"), join(root, "d"));
      await w.flush();
      writeFileSync(join(dir, "t.txt"), "22");
      await w.flush();

      expect(seenIn(root, batches).sort()).toEqual(["create d", "delete d/x.txt"]);
    });

    it.each(["folder", "file"])(
      "reports folders replaced at once by a symlink to a %s as created links with their own size, then deleted",
      async (kind) => {
        const dir = freshDir();
        const root = join(dir, "root");
        const target = join(dir, "target");
        if (kind === "folder") {
          mkdirSync(target);
          writeFileSync(join(target, "t.txt"), "1");
        } else {
          writeFileSync(target, "1");
        }
        const names = ["d1", "d2", "d3"];
        for (const name of names) {
          mkdirSync(join(root, name), { recursive: true });
          writeFileSync(join(root, name, "x.txt"), "1");
        }
        const batches = await startCollect(opts({ paths: root, alwaysStat: true }));
        const w = watchers[watchers.length - 1];
        const seen = () =>
          batches
            .splice(0)
            .flatMap((b) => b.events)
            .map(
              (e) =>
                `${e.type} ${toPosix(relative(root, e.path))}${e.type === "create" && !WINDOWS ? ` ${e.size}` : ""}`,
            )
            .sort();

        for (const name of names) {
          rmSync(join(root, name), { recursive: true });
          symlinkSync(target, join(root, name)); // no wait: a rescan of the folder meets the link
        }
        const linkSize = WINDOWS ? "" : ` ${lstatSync(join(root, names[0])).size}`; // the link's own, not the target's
        await w.flush();
        const replaced = seen();
        for (const name of names) {
          rmSync(join(root, name));
        }
        await w.flush();

        expect({ replaced, removed: seen() }).toEqual({
          replaced: names.flatMap((n) => [`create ${n}${linkSize}`, `delete ${n}/x.txt`]).sort(),
          removed: names.map((n) => `delete ${n}`),
        });
      },
    );

    // Regression: FSEvents reports *physical* paths, so a root reached through a
    // symlink (on macOS even /tmp) came back resolved. known_, the ignore prefixes
    // and the files-set filter are all keyed on the caller's spelling, so unmapped
    // paths matched nothing — files mode never fired and every event read as a
    // create of an unknown file. Both backends must echo the caller's spelling.
    describe("symlinked root", () => {
      const linked = (): { link: string; file: string } => {
        const dir = freshDir();
        const real = join(dir, "real");
        const link = join(dir, "link");
        mkdirSync(real, { recursive: true });
        writeFileSync(join(real, "a.txt"), "one");
        symlinkSync(real, link);
        return { link, file: join(link, "a.txt") };
      };

      it("reports paths under the root as spelled, not resolved", async () => {
        const { link, file } = linked();
        const batches = await startCollect(opts({ paths: link }));

        writeFileSync(file, "one-two-three");
        await waitFor(() => batches.length > 0);
        for (const b of batches) {
          for (const p of b.paths) {
            expect(p.startsWith(toPosix(link))).toBe(true);
          }
        }
        expect(has(batches, file, "update")).toBe(true);
      });

      it("still fires files-set mode through the symlink", async () => {
        const { file } = linked();
        const batches = await startCollect(opts({ files: [file] }));

        writeFileSync(file, "one-two-three");
        await waitFor(() => has(batches, file, "update"));
        expect(has(batches, file, "update")).toBe(true);
      });

      it("never reports a root linking to a file as deleted while the link exists", async () => {
        const dir = freshDir();
        const target = join(dir, "target.txt");
        const link = join(dir, "link.txt");
        writeFileSync(target, "one");
        symlinkSync(target, link);
        const batches = await startCollect(opts({ paths: link, followSymlinks: false }));

        writeFileSync(target, "one-two");
        await watchers[watchers.length - 1].flush();

        expect(has(batches, link, "delete")).toBe(false);
      });

      it("reports a file reachable under two roots by both paths", async () => {
        const dir = freshDir();
        const kept = join(dir, "k");
        mkdirSync(join(kept, "sub"), { recursive: true });
        writeFileSync(join(kept, "sub", "f.txt"), "1");
        const alias = join(dir, "alias");
        symlinkSync(join(kept, "sub"), alias);
        const batches = await startCollect(opts({ paths: [kept, alias] }));

        writeFileSync(join(kept, "sub", "f.txt"), "22");
        await watchers[watchers.length - 1].flush();

        expect(netIn(dir, batches)).toEqual(["update alias/f.txt", "update k/sub/f.txt"]);
      });

      it("reports a file under each of two link roots to one folder", async () => {
        const dir = freshDir();
        mkdirSync(join(dir, "real"), { recursive: true });
        writeFileSync(join(dir, "real", "f.txt"), "1");
        symlinkSync(join(dir, "real"), join(dir, "l1"));
        symlinkSync(join(dir, "real"), join(dir, "l2"));
        const batches = await startCollect(opts({ paths: [join(dir, "l1"), join(dir, "l2")] }));

        writeFileSync(join(dir, "real", "f.txt"), "22");
        await watchers[watchers.length - 1].flush();

        expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort()).toEqual(
          ["update l1/f.txt", "update l2/f.txt"],
        );
      });

      it("reports a file only under the roots that hold it when a link root's folder sits beside another root", async () => {
        const dir = freshDir();
        mkdirSync(join(dir, "real", "t"), { recursive: true });
        mkdirSync(join(dir, "real", "u"), { recursive: true });
        writeFileSync(join(dir, "real", "t", "g.txt"), "1");
        writeFileSync(join(dir, "real", "u", "f.txt"), "1");
        symlinkSync(join(dir, "real"), join(dir, "lnk"));
        const batches = await startCollect(opts({ paths: [join(dir, "lnk", "t"), join(dir, "real", "u")] }));

        writeFileSync(join(dir, "real", "t", "g.txt"), "22");
        writeFileSync(join(dir, "real", "u", "f.txt"), "22");
        await watchers[watchers.length - 1].flush();

        expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort()).toEqual(
          ["update lnk/t/g.txt", "update real/u/f.txt"],
        );
      });
    });

    it("detects files created in nested directories", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      const sub = join(dir, "a", "b");
      mkdirSync(sub, { recursive: true });
      const file = join(sub, "deep.txt");
      writeFileSync(file, "x");

      await waitFor(() => has(batches, file, "create"));
      expect(has(batches, file, "create")).toBe(true);
    });

    it("watches a single file passed as a tree-mode root", async () => {
      const dir = freshDir();
      const file = join(dir, "solo.txt");
      writeFileSync(file, "one");

      const batches = await startCollect(opts({ paths: file }));

      writeFileSync(file, "one-two-three-longer"); // size change → guaranteed update
      await waitFor(() => has(batches, file, "update"));
      expect(has(batches, file, "update")).toBe(true);
    });

    it("emits nothing at baseline for pre-existing files", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "pre.txt"), "existing");

      const batches = await startCollect(opts({ paths: dir }));

      await watchers[watchers.length - 1].flush();
      expect(batches.length).toBe(0);
    });

    it("emits absolute forward-slash paths", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      writeFileSync(join(dir, "p.txt"), "1");
      await waitFor(() => batches.length > 0);
      const p = batches[0].events[0].path;
      expect(p.includes("\\")).toBe(false);
      expect(p.endsWith("/p.txt")).toBe(true);
    });
  });

  describe(`Watcher [${label}] — ignore rules`, () => {
    /** Every event so far, `type path` relative to `dir`, sorted. */
    const relEvents = (batches: WatchBatch[], dir: string) =>
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort();

    it("ignores glob-matched paths", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "vendor"), { recursive: true });

      const batches = await startCollect(opts({ paths: dir, ignore: ["**/vendor/**"] }));

      writeFileSync(join(dir, "vendor", "junk.js"), "junk");
      writeFileSync(join(dir, "kept.txt"), "kept");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(dir, "vendor", "junk.js"))).toBe(false);
    });

    it("ignores a name ignoreRules give at any depth", async () => {
      const dir = freshDir();
      const nested = join(dir, "sub", "vendor");
      mkdirSync(nested, { recursive: true });

      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["vendor"] }));

      writeFileSync(join(nested, "junk.js"), "junk");
      writeFileSync(join(dir, "kept.txt"), "kept");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(nested, "junk.js"))).toBe(false);
    });

    it("matches a relative ignore glob under every root covering a path, in either order of nested roots", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "gen"), { recursive: true });
      for (const paths of [
        [sub, dir],
        [dir, sub],
      ]) {
        const { w, batches } = collect(opts({ paths, ignore: ["sub/gen/**"] }));
        await w.start().flush();
        const tag = basename(paths[0]);
        writeFileSync(join(sub, "gen", `out-${tag}.js`), "x");
        writeFileSync(join(sub, `kept-${tag}.txt`), "k");
        await w.flush();
        expect(has(batches, join(sub, `kept-${tag}.txt`), "create")).toBe(true);
        expect(has(batches, join(sub, "gen", `out-${tag}.js`))).toBe(false);
        void w.close();
      }
    });

    it("matches ignore globs relative to each of several unrelated roots, in folders made after start", async () => {
      const dir = freshDir();
      const roots = [join(dir, "ab"), join(dir, "a"), join(dir, "n", "m")]; // "a" prefixes "ab"; "n/m" is deeper
      for (const r of roots) {
        mkdirSync(r, { recursive: true });
      }
      const batches = await startCollect(opts({ paths: roots, ignore: ["gen/*.js"] }));

      for (const r of roots) {
        mkdirSync(join(r, "gen"));
        writeFileSync(join(r, "gen", "out.js"), "x");
        writeFileSync(join(r, "gen", "kept.txt"), "k");
      }
      await watchers[watchers.length - 1].flush();

      for (const r of roots) {
        expect(has(batches, join(r, "gen", "kept.txt"), "create")).toBe(true);
        expect(has(batches, join(r, "gen", "out.js"))).toBe(false);
      }
    });

    it("ignores a relative ignore path under each of nested roots", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(dir, "dist"), { recursive: true });
      mkdirSync(join(sub, "dist"), { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, sub], ignore: ["dist"] }));

      writeFileSync(join(dir, "dist", "a.js"), "x");
      writeFileSync(join(sub, "dist", "b.js"), "x");
      writeFileSync(join(sub, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create sub/kept.txt"]);
    });

    it("never watches again what ignore names under an outer root, whatever ignoreRules negate at an inner one", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "out"), { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, sub], ignore: ["sub/out"], ignoreRules: ["!out"] }));

      writeFileSync(join(sub, "out", "x.txt"), "x");
      writeFileSync(join(sub, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create sub/kept.txt"]);
    });

    it.skipIf(process.platform === "win32")(
      "ignores a relative ignore path ending in a backslash and a space by that name",
      async () => {
        const dir = freshDir();
        const batches = await startCollect(opts({ paths: dir, ignore: ["x\\ "] }));

        writeFileSync(join(dir, "x\\ "), "x");
        writeFileSync(join(dir, "x\\"), "x");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual(["create x\\"]);
      },
    );

    it("watches a nested root's own removal inside a folder an ignore glob matches (directories: true)", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build"], directories: true }));

      rmSync(inner, { recursive: true });
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["delete build/x"]);
    });

    it("reports a nested file root's updates inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      const file = join(dir, "build", "f.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: [dir, file], ignore: ["**/build"] }));

      writeFileSync(file, "22");
      writeFileSync(join(dir, "build", "g.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update build/f.txt"]);
    });

    it("reports the files of a folder moved in as a nested root inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const other = join(dir, "other");
      mkdirSync(other);
      writeFileSync(join(other, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build", "other"] }));
      const w = watchers[watchers.length - 1];

      rmSync(inner, { recursive: true });
      await w.flush();
      renameSync(other, inner);
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["create build/x/f.txt"]);
    });

    it("reports nothing under a root inside an ignored folder when setPaths() adds a root above both", async () => {
      const dir = freshDir();
      const a = join(dir, "a");
      const inner = join(a, "build", "x");
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: [a, inner], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([dir, a, inner]);
      await w.flush();

      expect(relEvents(batches, dir)).toEqual([]);
    });

    it("reads a relative ignore path as a path under the root, its `.`, `..` and trailing `/` resolved", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "gen"));
      const batches = await startCollect(
        opts({ paths: dir, ignore: ["./dist/", "a/../gen", `../${basename(dir)}/x`] }),
      );

      writeFileSync(join(dir, "dist"), "x"); // `dist/` is the path `<root>/dist`, a file as well as a folder
      writeFileSync(join(dir, "gen", "b.js"), "x");
      writeFileSync(join(dir, "x"), "x"); // `..` leaves the root: it names nothing under it
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create x"]);
    });

    it("watches a root listed inside node_modules, and nothing else of node_modules", async () => {
      const dir = freshDir();
      const pkg = join(dir, "node_modules", "pkg");
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(dir, "node_modules", "other"));
      const batches = await startCollect(opts({ paths: [dir, pkg] }));

      writeFileSync(join(pkg, "index.js"), "x");
      writeFileSync(join(dir, "node_modules", "other", "index.js"), "x");
      writeFileSync(join(dir, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create kept.txt", "create node_modules/pkg/index.js"]);
    });

    it("ignores everything inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build", "deep"), { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: ["**/build"] }));

      writeFileSync(join(dir, "build", "out.js"), "x");
      writeFileSync(join(dir, "build", "deep", "out.js"), "x");
      writeFileSync(join(dir, "kept.txt"), "k");
      await watchers[watchers.length - 1].flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "create kept.txt",
      ]);
    });

    it("watches a root setPaths() adds inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(inner, "h.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([dir, inner]);
      await w.flush();
      const added = relEvents(batches, dir); // the call makes build/x's files no longer ignored: created
      batches.length = 0;
      rmSync(join(inner, "f.txt"));
      writeFileSync(join(inner, "h.txt"), "22");
      writeFileSync(join(dir, "build", "out.js"), "x");
      writeFileSync(join(dir, "kept.txt"), "k");
      await w.flush();

      expect([added, relEvents(batches, dir)]).toEqual([
        ["create build/x/f.txt", "create build/x/h.txt"],
        ["create kept.txt", "delete build/x/f.txt", "update build/x/h.txt"],
      ]);
    });

    it.skipIf(process.platform === "win32")(
      "reports a folder an absolute ignore path names under one root through another root linked to it",
      async () => {
        const dir = freshDir();
        const real = join(dir, "real");
        const link = join(dir, "link");
        mkdirSync(join(real, "nm"), { recursive: true });
        symlinkSync(real, link);
        const batches = await startCollect(opts({ paths: [real, link], ignore: [join(real, "nm")] }));

        writeFileSync(join(real, "nm", "f.txt"), "x");
        writeFileSync(join(real, "kept.txt"), "k");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual([
          "create link/kept.txt",
          "create link/nm/f.txt",
          "create real/kept.txt",
        ]);
      },
    );

    it.skipIf(process.platform === "win32")(
      "reports writes through a followed link into a folder a relative ignore path names, by the link's path",
      async () => {
        const dir = freshDir();
        mkdirSync(join(dir, "nm", "pkg"), { recursive: true });
        symlinkSync(join(dir, "nm", "pkg"), join(dir, "lib"));
        const batches = await startCollect(opts({ paths: dir, followSymlinks: true, ignore: ["nm"] }));

        writeFileSync(join(dir, "nm", "pkg", "f.txt"), "x");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual(["create lib/f.txt"]);
      },
    );

    it("reports a file addFiles() lists inside a folder a relative ignore path names", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "nm"));
      writeFileSync(join(dir, "nm", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["nm"] }));
      const w = watchers[watchers.length - 1];

      w.addFiles(join(dir, "nm", "f.txt"));
      await w.flush();
      batches.length = 0;
      writeFileSync(join(dir, "nm", "f.txt"), "22");
      writeFileSync(join(dir, "nm", "g.txt"), "x");
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["update nm/f.txt"]);
    });

    it("watches a root inside a folder an ignore glob matches again when that folder is removed and recreated", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "build"), { recursive: true });
      await w.flush();
      mkdirSync(inner, { recursive: true });
      await w.flush();
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(dir, "kept.txt"), "k");
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["create build/x/f.txt", "create kept.txt"]);
    });

    it("watches every listed file whatever relative ignore entries and rules say, and drops one an absolute ignore path holds", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "k"), { recursive: true });
      mkdirSync(join(dir, "build"), { recursive: true });
      mkdirSync(join(dir, "out"), { recursive: true });
      for (const f of ["k/a.txt", "build/out.js", "out/c.txt"]) {
        writeFileSync(join(dir, f), "1");
      }
      const batches = await startCollect(
        opts({
          files: ["k/a.txt", "build/out.js", "out/c.txt"].map((f) => join(dir, f)),
          ignore: ["**/build", "k/*.txt", "a.txt", join(dir, "out")],
          ignoreRules: ["*.txt", "build/"],
        }),
      );

      for (const f of ["k/a.txt", "build/out.js", "out/c.txt"]) {
        writeFileSync(join(dir, f), "22");
      }
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update build/out.js", "update k/a.txt"]);
    });

    it("reports a files-set member addFiles() lists inside a folder a relative ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"), { recursive: true });
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "build", "out.js"), "1");
      const batches = await startCollect(opts({ files: [join(dir, "a.txt")], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.addFiles(join(dir, "build", "out.js"));
      writeFileSync(join(dir, "a.txt"), "22");
      writeFileSync(join(dir, "build", "out.js"), "22");
      await w.flush();

      expect(netIn(dir, batches)).toEqual(["update a.txt", "update build/out.js"]);
    });

    it.skipIf(WINDOWS)("reports a link that is a root inside a watched folder re-pointed as an update", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "22");
      const link = join(dir, "L");
      symlinkSync(join(dir, "a.txt"), link);
      const batches = await startCollect(opts({ paths: [dir, link] }));
      const w = watchers[watchers.length - 1];

      rmSync(link);
      symlinkSync(join(dir, "b.txt"), link);
      await w.flush();

      expect(relEvents(batches, dir)).toEqual(["update L"]);
    });

    it("reports a listed folder made after start inside an ignored folder as a folder, nothing for an unlisted file in it", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      const sub = join(dir, "build", "sub");
      const batches = await startCollect(opts({ paths: dir, files: [sub], ignore: ["**/build"], directories: true }));
      const w = watchers[watchers.length - 1];

      mkdirSync(sub);
      await w.flush();
      const made = relEvents(batches.splice(0), dir);
      writeFileSync(join(sub, "a.txt"), "1");
      await w.flush();

      expect({ made, file: relEvents(batches, dir) }).toEqual({ made: ["create build/sub"], file: [] });
    });

    it("ignores a pattern without a slash at any depth, in folders there at start and made after", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "old"));
      writeFileSync(join(dir, "old", "a.log"), "1");
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["*.log"] }));

      writeFileSync(join(dir, "old", "a.log"), "22");
      writeFileSync(join(dir, "b.log"), "1");
      mkdirSync(join(dir, "new", "deep"), { recursive: true });
      writeFileSync(join(dir, "new", "deep", "c.log"), "1");
      writeFileSync(join(dir, "new", "deep", "kept.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create new/deep/kept.txt"]);
    });

    it("ignores folders a pattern ending in a slash names, and not a file of that name", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      writeFileSync(join(dir, "build", "old.js"), "1");
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["build/"] }));

      writeFileSync(join(dir, "build", "old.js"), "22");
      mkdirSync(join(dir, "a", "build"), { recursive: true });
      writeFileSync(join(dir, "a", "build", "new.js"), "1");
      mkdirSync(join(dir, "b"));
      writeFileSync(join(dir, "b", "build"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create b/build"]);
    });

    it("watches a nested root linking to a file, named as a folder-only pattern", async () => {
      const dir = freshDir();
      const target = join(freshDir(), "t.txt");
      writeFileSync(target, "1");
      const link = join(dir, "build"); // a link: the outer root's walk does not follow it, the root does
      symlinkSync(target, link);
      const batches = await startCollect(opts({ paths: [dir, link], ignoreRules: ["build/"] }));

      writeFileSync(target, "22");
      await watchers[watchers.length - 1].flush();

      expect(netIn(dir, batches)).toEqual(["update build"]);
    });

    it("anchors a pattern holding a slash at its start or middle to the root", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "src", "gen"), { recursive: true });
      mkdirSync(join(dir, "deep", "src", "gen"), { recursive: true });
      mkdirSync(join(dir, "sub"));
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["/top.txt", "src/gen"] }));

      writeFileSync(join(dir, "top.txt"), "1");
      writeFileSync(join(dir, "sub", "top.txt"), "1");
      writeFileSync(join(dir, "src", "gen", "g.js"), "1");
      writeFileSync(join(dir, "deep", "src", "gen", "h.js"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create deep/src/gen/h.js", "create sub/top.txt"]);
    });

    it("anchors a pattern starting with a slash to the root, never to folders above it", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "src"));
      const top = `/${dir.split(/[\\/]/)[1]}`; // the first folder of the root's own path
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["/*", "!/src/", top, `${top}/**`] }));

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "src", "b.ts"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create src/b.ts"]);
    });

    // Windows forbids `*` and `?` in a name.
    it.skipIf(process.platform === "win32")(
      "ignores the folder an absolute path in ignore names, literally, glob characters in its path included",
      async () => {
        const dir = join(freshDir(), "b[1]*?");
        mkdirSync(join(dir, "x"), { recursive: true });
        mkdirSync(join(dir, "y"));
        const batches = await startCollect(opts({ paths: dir, ignore: [join(dir, "x")] }));

        writeFileSync(join(dir, "x", "a.txt"), "1");
        writeFileSync(join(dir, "y", "b.txt"), "1");
        await watchers[watchers.length - 1].flush();

        expect(relEvents(batches, dir)).toEqual(["create y/b.txt"]);
      },
    );

    it("reads a relative ignore string as a path or glob from the root, as @parcel/watcher does", async () => {
      const dir = freshDir();
      for (const f of ["vendor", "sub/vendor"]) {
        mkdirSync(join(dir, f), { recursive: true });
      }
      const batches = await startCollect(opts({ paths: dir, ignore: ["vendor", "*.log"] }));

      for (const f of ["vendor/a.js", "sub/vendor/b.js", "a.log", "sub/c.log"]) {
        writeFileSync(join(dir, f), "1");
      }
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create sub/c.log", "create sub/vendor/b.js"]);
    });

    it("never watches again what ignore names, whatever ignoreRules negate", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "out"));
      const batches = await startCollect(
        opts({ paths: dir, ignore: ["out", "*.tmp"], ignoreRules: ["!out", "!*.tmp"] }),
      );

      writeFileSync(join(dir, "out", "a.js"), "1");
      writeFileSync(join(dir, "b.tmp"), "1");
      writeFileSync(join(dir, "k.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create k.txt"]);
    });

    it("watches again what a later negated pattern names, unless a folder above it is ignored", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "out", "keep"), { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignoreRules: ["*.log", "!keep.log", "out", "!out/keep"] }));

      writeFileSync(join(dir, "a.log"), "1");
      writeFileSync(join(dir, "keep.log"), "1");
      writeFileSync(join(dir, "out", "keep", "k.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create keep.log"]);
    });

    it("expands braces in a pattern, an escaped brace kept as it is", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ignore: ["*.{js,ts}", "\\{x,y\\}.md"] }));

      writeFileSync(join(dir, "a.js"), "1");
      writeFileSync(join(dir, "b.ts"), "1");
      writeFileSync(join(dir, "c.md"), "1");
      writeFileSync(join(dir, "{x,y}.md"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create c.md"]);
    });

    it("ignores node_modules and .git folders by default, node_modules watched again by a negation, .git never", async () => {
      const dir = freshDir();
      for (const f of ["node_modules/p", "a/node_modules/q", ".git", "a/.git"]) {
        mkdirSync(join(dir, f), { recursive: true });
      }
      const plain = await startCollect(opts({ paths: dir }));
      const negated = await startCollect(opts({ paths: dir, ignoreRules: ["!node_modules", "!.git", "!*/"] }));

      for (const f of ["node_modules/p/i.js", "a/node_modules/q/i.js", ".git/HEAD", "a/.git/HEAD", "kept.txt"]) {
        writeFileSync(join(dir, f), "1");
      }
      await watchers[watchers.length - 2].flush();
      await watchers[watchers.length - 1].flush();

      expect(relEvents(plain, dir)).toEqual(["create kept.txt"]);
      expect(relEvents(negated, dir)).toEqual([
        "create a/node_modules/q/i.js",
        "create kept.txt",
        "create node_modules/p/i.js",
      ]);
    });

    it("watches files-set members inside node_modules and .git (no default with files)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "node_modules", ".cache"), { recursive: true });
      mkdirSync(join(dir, ".git"));
      const members = [join(dir, "node_modules", ".cache", "c.bin"), join(dir, ".git", "HEAD")];
      for (const m of members) {
        writeFileSync(m, "1");
      }
      const batches = await startCollect(opts({ files: members }));

      for (const m of members) {
        writeFileSync(m, "22");
      }
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update .git/HEAD", "update node_modules/.cache/c.bin"]);
    });

    it("watches a files-set member that is a folder a folder-only rule names", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"));
      writeFileSync(join(dir, "a.txt"), "1");
      const batches = await startCollect(
        opts({ files: [join(dir, "build"), join(dir, "a.txt")], directories: true, ignoreRules: ["build/"] }),
      );

      rmSync(join(dir, "build"), { recursive: true });
      writeFileSync(join(dir, "a.txt"), "22");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["delete build", "update a.txt"]);
    });

    it("delivers only the events filter returns true for, telling it each path's isDir", async () => {
      const dir = freshDir();
      writeFileSync(join(dir, "old.txt"), "1");
      const batches = await startCollect({
        ...opts({ paths: dir, directories: true }),
        debounceMs: 60_000,
        maxDebounceMs: 60_000,
        filter: (path, isDir) => !(isDir && basename(path).startsWith("skip")) && !path.endsWith(".secret"),
      });
      const w = watchers[watchers.length - 1];

      mkdirSync(join(dir, "skip1"));
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "hide.secret"), "1");
      rmSync(join(dir, "old.txt"));
      mkdirSync(join(dir, "keep"));
      writeFileSync(join(dir, "skip.txt"), "1");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)} ${e.isDir}`)).sort()).toEqual([
        "create a.txt false",
        "create keep true",
        "create skip.txt false",
        "delete old.txt false",
      ]);
    });

    it("reports a throwing filter to onError and keeps the event it threw on, losing no change", async () => {
      const dir = freshDir();
      const errors: string[] = [];
      const batches = await startCollect({
        ...opts({ paths: dir }),
        debounceMs: 60_000,
        maxDebounceMs: 60_000,
        onError: (e) => void errors.push(e.message),
        filter: (path) => {
          if (path.endsWith("boom.txt")) {
            throw new Error("filter boom");
          }
          return !path.endsWith(".secret");
        },
      });

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "boom.txt"), "1");
      writeFileSync(join(dir, "hide.secret"), "1");
      await watchers[watchers.length - 1].flush();

      const events = batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)}`)).sort();
      expect([errors, events]).toEqual([["filter boom"], ["create a.txt", "create boom.txt"]]);
    });

    it("watches only the files and folders depth levels of folders below a root (directories: true)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      const batches = await startCollect(opts({ paths: dir, depth: 0, directories: true }));

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "sub", "b.txt"), "1");
      mkdirSync(join(dir, "sub", "deep"));
      mkdirSync(join(dir, "new"));
      writeFileSync(join(dir, "new", "c.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create a.txt", "create new"]);
    });

    it("reports only the files within depth of a folder moved into a root", async () => {
      const dir = freshDir();
      const src = join(freshDir(), "src");
      mkdirSync(join(src, "deep"), { recursive: true });
      writeFileSync(join(src, "x.txt"), "1");
      writeFileSync(join(src, "deep", "y.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, depth: 1 }));

      renameSync(src, join(dir, "moved"));
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create moved/x.txt"]);
    });

    it("counts depth from each root, a nested one included", async () => {
      const dir = freshDir();
      const inner = join(dir, "a");
      mkdirSync(join(inner, "c"), { recursive: true });
      mkdirSync(join(dir, "b"));
      const batches = await startCollect(opts({ paths: [dir, inner], depth: 0 }));

      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(inner, "c", "g.txt"), "1");
      writeFileSync(join(dir, "b", "x.txt"), "1");
      writeFileSync(join(dir, "top.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create a/f.txt", "create top.txt"]);
    });

    it("keeps depth for a root holding the temp folder", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "tmp"));
      mkdirSync(join(dir, "x", "y"), { recursive: true });
      const before = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, "tmp"); // where fsevents makes its barrier folder: inside the root
      let batches: WatchBatch[];
      try {
        batches = await startCollect(opts({ paths: dir, depth: 1 }));
      } finally {
        if (before === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = before;
        }
      }

      writeFileSync(join(dir, "x", "a.txt"), "1");
      writeFileSync(join(dir, "x", "y", "b.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["create x/a.txt"]);
    });

    it("reports a files member deeper than depth below a root", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "a", "b"), { recursive: true });
      const member = join(dir, "a", "b", "f.txt");
      writeFileSync(member, "1");
      const batches = await startCollect(opts({ paths: dir, files: [member], depth: 0 }));

      writeFileSync(member, "22");
      writeFileSync(join(dir, "a", "g.txt"), "1");
      await watchers[watchers.length - 1].flush();

      expect(relEvents(batches, dir)).toEqual(["update a/b/f.txt"]);
    });
  });

  describe(`Watcher [${label}] — gitignore`, () => {
    const relEvents = (batches: WatchBatch[], dir: string) =>
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort();
    /** Write each `relative path: content`, folders made as needed (a trailing `/` makes a folder). */
    const files = (dir: string, entries: Record<string, string>) => {
      for (const [rel, text] of Object.entries(entries)) {
        if (rel.endsWith("/")) {
          mkdirSync(join(dir, rel), { recursive: true });
        } else {
          mkdirSync(join(dir, rel, ".."), { recursive: true });
          writeFileSync(join(dir, rel), text);
        }
      }
    };
    const written = async (dir: string, entries: Record<string, string>) => {
      files(dir, entries);
      await watchers[watchers.length - 1].flush();
    };

    it("reads each folder's .gitignore relative to its folder by default", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "dist/\n", "sub/.gitignore": "*.log\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: undefined }));

      await written(dir, { "dist/a.js": "x", "sub/x.log": "x", "top.log": "x", "sub/kept.txt": "k" });

      expect(relEvents(batches, dir)).toEqual(["create sub/kept.txt", "create top.log"]);
    });

    it("applies a .gitignore made after start to the files already in its folder", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "sub/a.txt": "a", "sub/x.log": "x" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      await written(dir, { "sub/a.txt": "a2" }); // its folder's rules read before the .gitignore exists
      batches.length = 0;

      await written(dir, { "sub/.gitignore": "*.log\n" });
      const made = relEvents(batches.splice(0), dir);
      await written(dir, { "sub/x.log": "x2" });

      expect([made, relEvents(batches, dir), watchers[0].isIgnored(join(dir, "sub", "x.log"))]).toEqual([
        ["create sub/.gitignore", "delete sub/x.log"],
        [],
        true,
      ]);
    });

    it("reports what a changed .gitignore stops ignoring as created, and watches it", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "dist/\n*.log\n",
        "dist/a.js": "a",
        "dist/deep/b.js": "b",
        "sub/k.log": "k",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".gitignore": "*.log\n", "sub/.gitignore": "!k.log\n" });
      const kept = relEvents(batches.splice(0), dir);
      await written(dir, { "dist/deep/c.js": "c", "sub/k.log": "k2" });

      expect([kept, relEvents(batches, dir), watchers[0].isIgnored(join(dir, "dist", "a.js"))]).toEqual([
        ["create dist/a.js", "create dist/deep/b.js", "create sub/.gitignore", "create sub/k.log", "update .gitignore"],
        ["create dist/deep/c.js", "update sub/k.log"],
        false,
      ]);
    });

    it("judges a folder a changed .gitignore lets in by that folder's own .gitignore as it is now", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "dist/\n",
        "dist/.gitignore": "a.txt\n",
        "dist/a.txt": "a",
        "dist/b.txt": "b",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      watchers[0].isIgnored(join(dir, "dist", "b.txt")); // reads dist/.gitignore while dist is ignored
      files(dir, { "dist/.gitignore": "b.txt\n" }); // unwatched: dist is ignored

      await written(dir, { ".gitignore": "" });

      expect(relEvents(batches, dir)).toEqual(["create dist/.gitignore", "create dist/a.txt", "update .gitignore"]);
    });

    it("watches a file root named .gitignore as that one file, its changes included", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "*.log\n", "a.txt": "a", "sub/b.txt": "b" });
      const batches = await startCollect(opts({ paths: join(dir, ".gitignore"), gitignore: true }));

      await written(dir, { ".gitignore": "*.tmp\n*.bak\n" }); // another length: a rewrite can share its mtime
      await written(dir, { "a.txt": "a2", "sub/b.txt": "b2" });

      expect(relEvents(batches, dir)).toEqual(["update .gitignore"]);
    });

    it("reports what a changed .gitignore starts ignoring as deleted, then nothing under it", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "dist/a.js": "a", "dist/deep/b.js": "b" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".gitignore": "dist/\n" });
      const hidden = relEvents(batches.splice(0), dir);
      await written(dir, { "dist/c.js": "c", "dist/deep/b.js": "b2" });

      expect([hidden, relEvents(batches, dir)]).toEqual([
        ["create .gitignore", "delete dist/a.js", "delete dist/deep/b.js"],
        [],
      ]);
    });

    it("applies the .gitignore files above a root inside a work tree, and watches a root they ignore", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "*.tmp\n/pkg/gen/\nout/\n", "pkg/": "", "out/": "" });
      const batches = await startCollect(opts({ paths: [join(dir, "pkg"), join(dir, "out")], gitignore: true }));

      await written(dir, { "pkg/a.tmp": "x", "pkg/gen/b.js": "x", "pkg/c.txt": "c", "out/d.txt": "d" });

      expect(relEvents(batches, dir)).toEqual(["create out/d.txt", "create pkg/c.txt"]);
    });

    it("reads .git/info/exclude below every .gitignore, and ignoreRules above them", async () => {
      const dir = freshDir();
      files(dir, { ".git/info/exclude": "secret*\n!keep.log\n", ".gitignore": "*.log\n!secret.md\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true, ignoreRules: ["!keep.log"] }));

      await written(dir, { "secret.txt": "x", "secret.md": "x", "a.log": "x", "keep.log": "k" });

      expect(relEvents(batches, dir)).toEqual(["create keep.log", "create secret.md"]);
    });

    it("leaves node_modules to git's rules inside a work tree, and ignores it outside one or with gitignore off", async () => {
      const repo = freshDir();
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(repo, { ".git/": "", ".gitignore": "*.log\n" });
        const batches = await startCollect(opts({ paths: [repo, plain], gitignore: true }));
        const { w, batches: off } = collect(opts({ paths: repo }));
        await w.start().flush();

        files(plain, { "node_modules/b.js": "x" });
        files(repo, { "node_modules/a.js": "x", "c.log": "x" });
        await Promise.all([watchers[watchers.length - 2].flush(), w.flush()]);

        expect([relEvents(batches, repo), relEvents(off, repo)]).toEqual([
          ["create node_modules/a.js"],
          ["create c.log"],
        ]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("reads the repositories a root outside every work tree holds, and no .gitignore outside them", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(plain, { ".gitignore": "y.txt\n", "repo/.git/": "", "repo/.gitignore": "x.txt\n" });
        const batches = await startCollect(opts({ paths: plain, gitignore: true }));

        await written(plain, { "repo/x.txt": "x", "repo/sub/x.txt": "x", "x.txt": "x", "y.txt": "y" });

        expect(relEvents(batches, plain)).toEqual(["create x.txt", "create y.txt"]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("starts a work tree where a .git is made: git's rules judge the folder from then on", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(plain, { ".gitignore": "*.log\n", "w.log": "1", "node_modules/m.js": "1" });
        const batches = await startCollect(opts({ paths: plain, gitignore: true }));

        await written(plain, { ".git/HEAD": "ref: refs/heads/main\n" });
        const started = relEvents(batches.splice(0), plain);
        await written(plain, { "w.log": "22", ".git/index": "i" });

        const w = watchers[0];
        expect([
          started,
          relEvents(batches, plain),
          w.isIgnored(join(plain, "w.log")),
          w.isIgnored(join(plain, "node_modules", "m.js")),
        ]).toEqual([["create node_modules/m.js", "delete w.log", "update .gitignore"], [], true, false]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("starts a nested work tree where .git is made in a folder of one, the outer rules ending there", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.tmp\n",
        "sub/.gitignore": "*.log\n",
        "sub/x.tmp": "x",
        "bare/q.txt": "q",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      await written(dir, { "sub/a.txt": "a" }); // sub's rules read while it is no work tree
      batches.length = 0;

      await written(dir, { "sub/.git/HEAD": "h", "bare/.git/HEAD": "h" }); // bare: no rules of its own, no .git known
      const started = relEvents(batches.splice(0), dir);
      await written(dir, { "sub/x.tmp": "x2", "sub/y.log": "y" });

      expect([started, relEvents(batches, dir)]).toEqual([
        ["create sub/x.tmp", "update bare/q.txt", "update sub/.gitignore", "update sub/a.txt"],
        ["update sub/x.tmp"],
      ]);
    });

    it("reports each move's own files once: a repository made in a new folder, then a .git made in one folder, then in another", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(plain, { "r.txt": "r", "p/a.txt": "a", "q/b.txt": "b" }); // r.txt: in no work tree, no move reaches it
        const batches = await startCollect(opts({ paths: plain, gitignore: true }));

        await written(plain, { "n/.git/HEAD": "h", "n/c.txt": "c" }); // first seen holding .git: its files' creates
        const found = relEvents(batches.splice(0), plain);
        await written(plain, { "p/.git/HEAD": "h" });
        const first = relEvents(batches.splice(0), plain);
        await written(plain, { "q/.git/HEAD": "h" });

        expect({ found, first, second: relEvents(batches, plain) }).toEqual({
          found: ["create n/c.txt"],
          first: ["update p/a.txt"],
          second: ["update q/b.txt"],
        });
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("reports nothing for a nested repository's files when setPaths() adds its root", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "a/x.txt": "x", "b/inner/.git/HEAD": "h", "b/inner/y.txt": "y" });
      const batches = await startCollect(opts({ paths: join(dir, "a"), gitignore: true }));

      watchers[0].setPaths([join(dir, "a"), join(dir, "b")]);
      await watchers[0].flush();
      await written(dir, { "a/x.txt": "x2" }); // a scan of the same targets after the baseline

      expect(relEvents(batches, dir)).toEqual(["update a/x.txt"]);
    });

    it("reports nothing for a folder's files when its root is re-added after its .git went or was made, and judges them by the rules now", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.log\n",
        "a/x.txt": "x",
        "b/gone/.git/HEAD": "h",
        "b/gone/y.txt": "y",
        "b/made/y.txt": "y",
        "b/made/q.log": "q", // ignored by the outer rules, not by the new repository's
      });
      const batches = await startCollect(opts({ paths: [join(dir, "a"), join(dir, "b")], gitignore: true }));

      watchers[0].setPaths(join(dir, "a"));
      await watchers[0].flush();
      rmSync(join(dir, "b", "gone", ".git"), { recursive: true });
      files(dir, { "b/made/.git/HEAD": "h", "b/made/.git/info/exclude": "y.txt\n" }); // listed after y.txt
      watchers[0].setPaths([join(dir, "a"), join(dir, "b")]);
      await watchers[0].flush();
      // Changed while b was unwatched: a re-added root reports none of its files, as for a write there.
      const readded = relEvents(batches.splice(0), dir);
      // gone's: the outer rules judge them; made's: its own (q.log watched once its .git is read)
      const logs = { "b/gone/z.log": "z", "b/made/q.log": "q2", "b/made/y.txt": "y2", "b/made/z.log": "z" };
      await written(dir, { "a/x.txt": "x2", "b/gone/w.txt": "w", "b/made/w.txt": "w", ...logs });

      expect({ readded, after: relEvents(batches, dir) }).toEqual({
        readded: [],
        after: [
          "create b/gone/w.txt",
          "create b/made/w.txt",
          "create b/made/z.log",
          "update a/x.txt",
          "update b/made/q.log",
        ],
      });
    });

    it("reports a kept root's files updated when setPaths() adds its parent folder whose .git went or was made meanwhile", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        "gone/.git/HEAD": "h",
        "gone/src/x.txt": "x",
        "gone/other.txt": "o",
        "made/src/x.txt": "x",
        "made/other.txt": "o",
        "made/inner/.git/HEAD": "h", // a kept root that is its own work tree: no move reaches it
        "made/inner/y.txt": "y",
      });
      const kept = [join(dir, "gone", "src"), join(dir, "made", "src"), join(dir, "made", "inner")];
      const batches = await startCollect(opts({ paths: kept, gitignore: true }));

      rmSync(join(dir, "gone", ".git"), { recursive: true });
      files(dir, { "made/.git/HEAD": "h" });
      watchers[0].setPaths([join(dir, "gone"), join(dir, "made")]); // before the roots' check reads either
      await watchers[0].flush();

      // other.txt: new to the baseline the added parents take.
      expect(relEvents(batches, dir)).toEqual(["update gone/src/x.txt", "update made/src/x.txt"]);
    });

    it("reports nothing for a nested repository's files when setPaths() adds its root while the watcher starts", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "a/x.txt": "x", "b/inner/.git/HEAD": "h", "b/inner/y.txt": "y" });
      const { w, batches } = collect(opts({ paths: join(dir, "a"), gitignore: true }));
      w.start();
      w.setPaths([join(dir, "a"), join(dir, "b")]); // while its start walks a
      await w.flush();
      await written(dir, { "b/inner/w.txt": "w" });

      expect(relEvents(batches, dir)).toEqual(["create b/inner/w.txt"]);
    });

    it("judges each followed path to a folder by the rules there, a nested repository's by its own", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.log\n",
        "w/keep.txt": "k",
        "t/sub/.git/HEAD": "h",
        "t/sub/a.txt": "a",
        "t/other/a.txt": "a",
      });
      symlinkSync(join(dir, "t"), join(dir, "w", "l1"));
      symlinkSync(join(dir, "t"), join(dir, "w", "l2")); // its walk replays l1's listing of t
      const batches = await startCollect(opts({ paths: join(dir, "w"), gitignore: true, followSymlinks: true }));

      await written(dir, { "t/sub/new.txt": "n", "t/sub/n.log": "n", "t/other/b.log": "b", "t/other/c.txt": "c" });

      expect(relEvents(batches, dir)).toEqual([
        "create w/l1/other/c.txt",
        "create w/l1/sub/n.log", // the outer *.log does not reach the nested repository
        "create w/l1/sub/new.txt",
        "create w/l2/other/c.txt",
        "create w/l2/sub/n.log",
        "create w/l2/sub/new.txt",
      ]);
    });

    it("reports the files of a folder as moved when its new .git was first found by a lookup: isIgnored, or a write judged there", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "asked/q.txt": "q", "asked/r.txt": "r", "edited/q.txt": "q", "edited/r.txt": "r" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      files(dir, { "edited/q.txt": "q2", "edited/.git/HEAD": "h", "asked/.git/HEAD": "h" });
      watchers[0].isIgnored(join(dir, "asked", "q.txt")); // before the backend sees the .git
      await watchers[0].flush();

      expect(netIn(dir, batches)).toEqual([
        "update asked/q.txt",
        "update asked/r.txt",
        "update edited/q.txt",
        "update edited/r.txt",
      ]);
    });

    it("reports nothing at start for a repository whose .git went after a lookup before start()", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "inner/.git/HEAD": "h", "inner/a.txt": "a" });
      const { w, batches } = collect(opts({ paths: dir, gitignore: true }));
      w.isIgnored(join(dir, "inner", "a.txt")); // the cache learns inner's top before any baseline
      rmSync(join(dir, "inner", ".git"), { recursive: true });
      await w.start().flush();
      await written(dir, { "inner/b.txt": "b" });

      expect(relEvents(batches, dir)).toEqual(["create inner/b.txt"]);
    });

    it("reports nothing for a repository made inside an ignored folder", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "vendor/\n", "vendor/pkg/a.js": "a" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "vendor/pkg/.git/HEAD": "h", "vendor/pkg/b.js": "b" });

      expect(relEvents(batches, dir)).toEqual([]);
    });

    it("reports only the listed files of a folder outside its trees when a .git is made there", async () => {
      const dir = freshDir();
      files(dir, { "tree/t.txt": "t", "m/a.txt": "a", "m/b.txt": "b" });
      const batches = await startCollect(
        opts({ paths: join(dir, "tree"), files: [join(dir, "m", "a.txt")], gitignore: true }),
      );

      await written(dir, { "m/.git/HEAD": "h", "m/b.txt": "b2", "m/c.txt": "c" });
      await written(dir, { "m/a.txt": "a2" });

      expect(relEvents(batches, dir)).toEqual(["update m/a.txt"]);
    });

    it("ends and starts again a nested work tree as its .git is removed and made: the outer rules judge it between, and each file it keeps watching is reported moved once, not its folders or a deeper repository's", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "*.tmp\n",
        "inner/.git/HEAD": "h",
        "inner/.gitignore": "*.log\n",
        "inner/a.ts": "a",
        "inner/sub/b.ts": "b",
        "inner/x.tmp": "x",
        "inner/x.log": "x",
        "inner/deep/.git/HEAD": "h",
        "inner/deep/c.ts": "c",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true, directories: true }));

      rmSync(join(dir, "inner", ".git"), { recursive: true });
      await written(dir, { "inner/a.ts": "a2" }); // written in the same batch: one update
      const ended = relEvents(batches.splice(0), dir);
      await written(dir, { "inner/x.tmp": "x2" });
      const between = relEvents(batches.splice(0), dir);
      const ignored = watchers[0].isIgnored(join(dir, "inner", "x.tmp"));
      await written(dir, { "inner/.git/HEAD": "h" });

      const moved = ["update inner/.gitignore", "update inner/a.ts", "update inner/sub/b.ts"];
      expect([ended, between, ignored, relEvents(batches, dir)]).toEqual([
        ["delete inner/x.tmp", ...moved],
        [],
        true,
        ["create inner/x.tmp", ...moved],
      ]);
    });

    it("ends a work tree where a root's .git is removed: its .gitignore is no git file, node_modules ignored", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(plain, { ".git/HEAD": "h", ".gitignore": "*.log\n", "w.log": "1", "node_modules/m.js": "1" });
        const batches = await startCollect(opts({ paths: plain, gitignore: true }));

        rmSync(join(plain, ".git"), { recursive: true });
        await watchers[0].flush();
        const ended = relEvents(batches.splice(0), plain);
        await written(plain, { "node_modules/m.js": "22", "w.log": "22" }); // another length: one NTFS tick's mtime

        expect([ended, relEvents(batches, plain)]).toEqual([
          ["create w.log", "delete node_modules/m.js", "update .gitignore"],
          ["update w.log"],
        ]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("reads a .gitignore with CRLF line ends and a byte order mark as git does", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "﻿a.txt\r\nb.txt\r\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "a.txt": "x", "b.txt": "x", "c.txt": "c" });

      expect(relEvents(batches, dir)).toEqual(["create c.txt"]);
    });

    it("stops a work tree's rules at a nested repository, which reads its own", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "*.txt\n", "inner/.git/": "", "inner/.gitignore": "*.md\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "b.txt": "x", "inner/a.txt": "a", "inner/c.md": "x", "d.md": "d" });

      expect(relEvents(batches, dir)).toEqual(["create d.md", "create inner/a.txt"]);
    });

    it("reads info/exclude from a worktree's common git directory", async () => {
      const dir = freshDir();
      const tree = join(dir, "tree");
      files(dir, { "common/info/exclude": "w.txt\n", "common/worktrees/t/commondir": "../..\n", "tree/": "" });
      writeFileSync(join(tree, ".git"), `gitdir: ${join(dir, "common", "worktrees", "t")}\n`);
      const batches = await startCollect(opts({ paths: tree, gitignore: true }));

      await written(tree, { "w.txt": "x", "v.txt": "v" });

      expect(relEvents(batches, tree)).toEqual(["create v.txt"]);
    });

    it("reports nothing in a folder a .gitignore names, made after start", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "gen/\n" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "gen/a.js": "x", "gen/deep/b.js": "x", "kept.txt": "k" });

      expect(relEvents(batches, dir)).toEqual(["create kept.txt"]);
    });

    it("ignores a folder, not a file, by a .gitignore's folder-only line", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "out/\n", "a/out/": "", "b/": "" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "a/out/x.txt": "x", "b/out": "f" });

      expect(relEvents(batches, dir)).toEqual(["create b/out"]);
    });

    it("applies the global core.excludesFile below info/exclude, a leading ~/ as HOME", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n*.log\n",
        "repo/.git/info/exclude": "!keep.log\n",
      });
      const saved = [process.env.HOME, process.env.GIT_CONFIG_GLOBAL];
      process.env.HOME = join(dir, "home");
      process.env.GIT_CONFIG_GLOBAL = join(dir, "home", "cfg");
      try {
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

        await written(dir, { "repo/a.tmp": "x", "repo/keep.log": "k", "repo/c.txt": "c" });

        expect(relEvents(batches, join(dir, "repo"))).toEqual(["create c.txt", "create keep.log"]);
      } finally {
        [process.env.HOME, process.env.GIT_CONFIG_GLOBAL] = saved;
      }
    });

    it("finds git's config by the env option alone, none of process.env's variables taken", async () => {
      const dir = freshDir();
      files(dir, {
        "home/.gitconfig": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "svc/cfg": `[core]\n\texcludesFile = ${toPosix(join(dir, "svc", "ign"))}\n`,
        "svc/ign": "*.log\n",
        "repo/.git/": "",
      });
      const saved = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = join(dir, "svc", "cfg");
      try {
        const env = { HOME: join(dir, "home") };
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));

        await written(dir, { "repo/a.tmp": "x", "repo/b.log": "x", "repo/c.txt": "x" });

        expect(relEvents(batches, join(dir, "repo"))).toEqual(["create b.log", "create c.txt"]);
      } finally {
        process.env.GIT_CONFIG_GLOBAL = saved;
      }
    });

    it.skipIf(WINDOWS)(
      "reads the system config of the git on PATH (its prefix's etc, Homebrew's for its Cellar), GIT_CONFIG_SYSTEM in its place, none under GIT_CONFIG_NOSYSTEM",
      () => {
        const dir = freshDir();
        const excludes = (name: string) => `[core]\n\texcludesFile = ${toPosix(join(dir, name))}\n`;
        files(dir, {
          "pre/etc/gitconfig": excludes("log.ign"),
          "brew/etc/gitconfig": excludes("tmp.ign"),
          "X.app/Contents/Developer/usr/share/git-core/gitconfig": excludes("tmp.ign"),
          "X.app/Contents/Developer/usr/etc/gitconfig": excludes("bak.ign"), // Apple's git is built for /usr: /etc
          "etc/gitconfig": excludes("log.ign"), // no prefix for wrap/git, outside a bin folder
          "log.ign": "*.log\n",
          "tmp.ign": "*.tmp\n",
          "other.cfg": excludes("bak.ign"),
          "empty.cfg": "",
          "bak.ign": "*.bak\n",
          "repo/.git/": "",
        });
        for (const git of [
          "pre/bin/git",
          "brew/Cellar/git/9.9/bin/git",
          "X.app/Contents/Developer/usr/bin/git",
          "wrap/git",
        ]) {
          mkdirSync(join(dir, git, ".."), { recursive: true });
          writeFileSync(join(dir, git), "");
          chmodSync(join(dir, git), 0o755);
        }
        mkdirSync(join(dir, "brew", "bin"));
        symlinkSync(join(dir, "brew", "Cellar", "git", "9.9", "bin", "git"), join(dir, "brew", "bin", "git"));
        const ignored = (env: Record<string, string>) => {
          const options = opts({ paths: join(dir, "repo"), gitignore: true, env: { GIT_CONFIG_GLOBAL: "", ...env } });
          const w = new Watcher({ ...options, onChange: () => {} });
          watchers.push(w);
          return ["a.bak", "a.log", "a.tmp"].filter((name) => w.isIgnored(join(dir, "repo", name)));
        };
        const pre = join(dir, "pre", "bin");
        const xcode = join(dir, "X.app", "Contents", "Developer", "usr", "bin");

        expect({
          prefix: ignored({ PATH: `${join(dir, "none")}:${pre}` }),
          cellar: ignored({ PATH: join(dir, "brew", "bin") }),
          replaced: ignored({ PATH: pre, GIT_CONFIG_SYSTEM: join(dir, "other.cfg") }),
          off: ignored({ PATH: pre, GIT_CONFIG_NOSYSTEM: "1" }),
          noGit: ignored({ PATH: join(dir, "none") }),
          relative: ignored({ PATH: relative(process.cwd(), pre) }), // a service's folder is no shell's
          wrapper: ignored({ PATH: join(dir, "wrap") }),
          // Apple's file, then /etc/gitconfig (Apple builds its git for /usr): a cell only on a host with none.
          ...(existsSync("/etc/gitconfig") ? {} : { developer: ignored({ PATH: xcode }) }),
          developerEmpty: ignored({ PATH: xcode, GIT_CONFIG_SYSTEM: join(dir, "empty.cfg") }), // Apple's still read
          developerReplaced: ignored({ PATH: xcode, GIT_CONFIG_SYSTEM: join(dir, "other.cfg") }), // read after Apple's
        }).toEqual({
          prefix: ["a.log"],
          cellar: ["a.tmp"],
          replaced: ["a.bak"],
          off: [],
          noGit: [],
          relative: [],
          wrapper: [],
          ...(existsSync("/etc/gitconfig") ? {} : { developer: process.platform === "darwin" ? ["a.tmp"] : ["a.bak"] }),
          developerEmpty: process.platform === "darwin" ? ["a.tmp"] : [],
          developerReplaced: ["a.bak"],
        });
      },
    );

    it("reads the XDG default ignore file, which a repository's relative core.excludesFile replaces", async () => {
      const dir = freshDir();
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      files(dir, {
        "xdg/git/ignore": "*.tmp\n",
        "a/.git/": "",
        "b/.git/config": "[core]\n\texcludesFile = rel.ign\n",
        "b/rel.ign": "*.md\n",
        "b/sub/rel.ign": "*.txt\n",
      });
      const saved = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = join(dir, "xdg");
      try {
        const batches = await startCollect(opts({ paths: [join(dir, "a"), join(dir, "b"), plain], gitignore: true }));

        files(plain, { "p.tmp": "x" });
        await written(dir, { "a/1.tmp": "x", "a/2.md": "x", "b/3.tmp": "x", "b/4.md": "x", "b/sub/5.txt": "x" });

        const [plainPath, dirPath] = [toPosix(plain), toPosix(dir)];
        const events = batches.flatMap((b) =>
          b.events.map(
            (e) =>
              `${e.type} ${e.path.startsWith(plainPath) ? `plain${e.path.slice(plainPath.length)}` : e.path.slice(dirPath.length + 1)}`,
          ),
        );
        expect(events.sort()).toEqual(["create a/2.md", "create b/3.tmp", "create b/sub/5.txt", "create plain/p.tmp"]);
      } finally {
        process.env.XDG_CONFIG_HOME = saved;
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("matches a repository's git rules and ignoreRules ignoring case under its core.ignoreCase", async () => {
      const dir = freshDir();
      files(dir, {
        "ci/.git/config": "[core]\n\tbare = false\n\tignorecase\n",
        "ci/.gitignore": "*.LOG\nreadme.MD\n",
        "cs/.git/": "",
        "cs/.gitignore": "*.LOG\n",
      });
      const batches = await startCollect(
        opts({ paths: [join(dir, "ci"), join(dir, "cs")], gitignore: true, ignoreRules: ["*.TMP"] }),
      );

      await written(dir, { "ci/a.log": "x", "ci/README.md": "x", "ci/b.tmp": "x", "ci/c.txt": "c", "cs/d.log": "d" });

      expect(relEvents(batches, dir)).toEqual(["create ci/c.txt", "create cs/d.log"]);
    });

    it("reads config.worktree under extensions.worktreeConfig", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/config": "[extensions]\n\tworktreeConfig = true\n",
        ".git/config.worktree": "[core]\n\texcludesFile = w.ign\n",
        "w.ign": "*.tmp\n",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "a.tmp": "x", "b.txt": "b" });

      expect(relEvents(batches, dir)).toEqual(["create b.txt"]);
    });

    it("never reads a .gitignore that is a symlink, as git", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "rules.txt": "*.log\n", "sub/": "" });
      symlinkSync("../rules.txt", join(dir, "sub", ".gitignore"));
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "sub/a.log": "x" });

      expect(relEvents(batches, dir)).toEqual(["create sub/a.log"]);
    });

    it("applies a changed .gitignore above a root, and reports nothing when it is rewritten with the same rules", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": "", "pkg/a.log": "1", "pkg/b.txt": "b" });
      const batches = await startCollect(opts({ paths: join(dir, "pkg"), gitignore: true }));

      await written(dir, { ".gitignore": "*.log\n" });
      const hidden = relEvents(batches.splice(0), dir);
      await written(dir, { "pkg/a.log": "22", ".gitignore": "# the same\n*.log\n" });

      expect([hidden, relEvents(batches, dir), watchers[0].isIgnored(join(dir, "pkg", "a.log"))]).toEqual([
        ["delete pkg/a.log"],
        [],
        true,
      ]);
    });

    it("applies a changed .git/info/exclude: what it starts ignoring deleted, what it stops ignoring created", async () => {
      const dir = freshDir();
      files(dir, { ".git/info/exclude": "", "z.log": "1" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".git/info/exclude": "*.log\n" });
      const hidden = relEvents(batches.splice(0), dir);
      await written(dir, { "z.log": "22" });
      const quiet = relEvents(batches.splice(0), dir);
      await written(dir, { ".git/info/exclude": "" });
      const kept = relEvents(batches.splice(0), dir);
      await written(dir, { "z.log": "333" });

      expect([hidden, quiet, kept, relEvents(batches, dir)]).toEqual([
        ["delete z.log"],
        [],
        ["create z.log"],
        ["update z.log"],
      ]);
    });

    it("applies a change to the global core.excludesFile", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "repo/.git/": "",
        "repo/g.tmp": "1",
      });
      const saved = [process.env.HOME, process.env.GIT_CONFIG_GLOBAL];
      process.env.HOME = join(dir, "home");
      process.env.GIT_CONFIG_GLOBAL = join(dir, "home", "cfg");
      try {
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

        await written(dir, { "home/ign": "*.bak\n*.old\n" }); // another length: a rewrite can share its mtime
        const kept = relEvents(batches.splice(0), join(dir, "repo"));
        await written(dir, { "repo/g.tmp": "22" });

        expect([kept, relEvents(batches, join(dir, "repo"))]).toEqual([["create g.tmp"], ["update g.tmp"]]);
      } finally {
        [process.env.HOME, process.env.GIT_CONFIG_GLOBAL] = saved;
      }
    });

    it("applies a change to an excludes file reached through a symlink", async () => {
      const dir = freshDir();
      files(dir, {
        "dotfiles/ign": "*.tmp\n",
        "repo/.git/config": "[core]\n\texcludesFile = ign\n",
        "repo/g.tmp": "1",
      });
      symlinkSync(join(dir, "dotfiles", "ign"), join(dir, "repo", "ign"));
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

      await written(dir, { "dotfiles/ign": "*.bak\n*.old\n" }); // another length: a rewrite can share its mtime

      expect(relEvents(batches, join(dir, "repo"))).toEqual(["create g.tmp"]);
    });

    it("reads core.excludesFile again when the global config names another file", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "home/ign2": "*.bak\n",
        "repo/.git/": "",
        "repo/g.tmp": "1",
        "repo/g.bak": "1",
      });
      const saved = [process.env.HOME, process.env.GIT_CONFIG_GLOBAL];
      process.env.HOME = join(dir, "home");
      process.env.GIT_CONFIG_GLOBAL = join(dir, "home", "cfg");
      try {
        const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true }));

        await written(dir, { "home/cfg": "[core]\n\texcludesFile = ~/ign2\n" });

        expect(relEvents(batches, join(dir, "repo"))).toEqual(["create g.tmp", "delete g.bak"]);
      } finally {
        [process.env.HOME, process.env.GIT_CONFIG_GLOBAL] = saved;
      }
    });

    it("applies the excludes file an includeIf onbranch: names once HEAD moves to that branch", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": '[includeIf "onbranch:dev"]\n\tpath = ~/inc\n',
        "home/inc": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "repo/.git/HEAD": "ref: refs/heads/main\n",
        "repo/g.tmp": "1",
      });
      const env = { HOME: join(dir, "home"), GIT_CONFIG_GLOBAL: join(dir, "home", "cfg") };
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));

      await written(dir, { "repo/.git/HEAD": "ref: refs/heads/dev\n" });

      expect(relEvents(batches, join(dir, "repo"))).toEqual(["delete g.tmp"]);
    });

    it("reads core.excludesFile again when a file the global config includes names another one", async () => {
      const dir = freshDir();
      files(dir, {
        "home/cfg": "[include]\n\tpath = ~/inc\n",
        "home/inc": "[core]\n\texcludesFile = ~/ign\n",
        "home/ign": "*.tmp\n",
        "home/ign2": "*.bak\n",
        "repo/.git/": "",
        "repo/g.tmp": "1",
        "repo/g.bak": "1",
      });
      const env = { HOME: join(dir, "home"), GIT_CONFIG_GLOBAL: join(dir, "home", "cfg") };
      const batches = await startCollect(opts({ paths: join(dir, "repo"), gitignore: true, env }));

      await written(dir, { "home/inc": "[core]\n\texcludesFile = ~/ign2\n" });

      expect(relEvents(batches, join(dir, "repo"))).toEqual(["create g.tmp", "delete g.bak"]);
    });

    it("reads core.excludesFile again when the repository's config names another file", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/config": "[core]\n\texcludesFile = a.ign\n",
        "a.ign": "e.tmp\n",
        "bb.ign": "e.bak\n",
        "e.tmp": "1",
        "e.bak": "1",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".git/config": "[core]\n\texcludesFile = bb.ign\n" });

      expect(relEvents(batches, dir)).toEqual(["create e.tmp", "delete e.bak"]);
    });

    it("starts a work tree where a .git is made in a root's parent folder", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(plain, { "r/.gitignore": "*.log\n", "r/w.log": "1", "r/node_modules/m.js": "1" });
        const batches = await startCollect(opts({ paths: join(plain, "r"), gitignore: true }));

        await written(plain, { ".git/HEAD": "h" });

        expect(relEvents(batches, join(plain, "r"))).toEqual([
          "create node_modules/m.js",
          "delete w.log",
          "update .gitignore",
        ]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("ends a work tree where the .git of a root's parent folder is removed", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
      try {
        files(plain, { ".git/HEAD": "h", "r/.gitignore": "*.log\n", "r/w.log": "1", "r/node_modules/m.js": "1" });
        const batches = await startCollect(opts({ paths: join(plain, "r"), gitignore: true }));

        rmSync(join(plain, ".git"), { recursive: true });
        await watchers[0].flush();

        expect(relEvents(batches, join(plain, "r"))).toEqual([
          "create w.log",
          "delete node_modules/m.js",
          "update .gitignore",
        ]);
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("applies a changed .gitignore between a root and a nested root inside a folder it ignores", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "vendor/\n",
        "vendor/.gitignore": "lib/*.log\n",
        "vendor/lib/x.log": "1",
      });
      const batches = await startCollect(opts({ paths: [dir, join(dir, "vendor", "lib")], gitignore: true }));

      await written(dir, { "vendor/.gitignore": "# none\n" });

      expect(relEvents(batches, dir)).toEqual(["create vendor/lib/x.log"]);
    });

    it("applies a changed .gitignore that ignores itself, reporting nothing for the file", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", ".gitignore": ".gitignore\n*.log\n", "a.log": "1" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { ".gitignore": ".gitignore\n" });
      const kept = relEvents(batches.splice(0), dir);
      await written(dir, { "a.log": "22" });
      const updated = relEvents(batches.splice(0), dir);
      await watchers[0].flush(); // a change one flush late shows here; one never reported shows nowhere

      expect([kept, updated, relEvents(batches, dir)]).toEqual([["create a.log"], ["update a.log"], []]);
    });

    it("applies a changed .gitignore that an outer rule ignores", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "sub/.gitignore\n",
        "sub/.gitignore": "*.txt\n",
        "sub/c.txt": "c",
        "sub/d.md": "d",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "sub/.gitignore": "*.md\n" });

      expect(relEvents(batches, dir)).toEqual(["create sub/c.txt", "delete sub/d.md"]);
    });

    it("reports nothing when a repository inside an ignored folder changes its info/exclude", async () => {
      const dir = freshDir();
      files(dir, {
        ".git/": "",
        ".gitignore": "vendor/\n",
        "vendor/pkg/.git/info/exclude": "",
        "vendor/pkg/a.js": "a",
      });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));
      watchers[0].isIgnored(join(dir, "vendor", "pkg", "a.js")); // reads vendor/pkg's git files while vendor is ignored

      await written(dir, { "vendor/pkg/.git/info/exclude": "*.md\n" });

      expect(relEvents(batches, dir)).toEqual([]);
    });

    it("applies a changed info/exclude of a nested repository to that repository only", async () => {
      const dir = freshDir();
      files(dir, { ".git/": "", "sub/.git/info/exclude": "", "sub/s.log": "1", "t.log": "1" });
      const batches = await startCollect(opts({ paths: dir, gitignore: true }));

      await written(dir, { "sub/.git/info/exclude": "*.log\n" });

      expect(relEvents(batches, dir)).toEqual(["delete sub/s.log"]);
    });
  });

  describe(`Watcher [${label}] — root presence`, () => {
    /** The events since the last call, spliced off as one step's, `type path` relative to `base`, sorted. */
    const stepper = (batches: WatchBatch[], base: string) => (): string[] =>
      netIn(base, batches.splice(0)).map((e) => (e.endsWith("/") ? e.slice(0, -1) : e));

    it.each([
      { directories: true, removing: "p", folder: ["delete p/root"], back: ["create p/root"] },
      { directories: false, removing: "p", folder: [], back: [] },
      { directories: true, removing: "p/root", folder: ["delete p/root"], back: ["create p/root"] },
      { directories: false, removing: "p/root", folder: [], back: [] },
    ])(
      "reports a root removed by removing $removing once, and watches it again once recreated (directories: $directories)",
      async (c) => {
        const base = freshDir();
        const root = join(base, "p", "root");
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: root, directories: c.directories }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        rmSync(join(base, c.removing), { recursive: true });
        await w.flush();
        await w.flush();
        const removed = step();
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, "b.txt"), "1");
        await w.flush();
        await w.flush();
        const recreated = step();
        writeFileSync(join(root, "b.txt"), "22");
        await w.flush();

        // The batches as delivered name the cause at a load failure: under load the last write was once unreported.
        expect({ removed, recreated, written: step() }, JSON.stringify(rawOf(batches))).toEqual({
          removed: [...c.folder, "delete p/root/a.txt"],
          recreated: [...c.back, "create p/root/b.txt"],
          written: ["update p/root/b.txt"],
        });
      },
    );

    it.each([
      {
        directories: true,
        toFile: ["create r", "delete r/", "delete r/a.txt"],
        toFileRoot: ["delete r/", "create r"],
        toFolder: ["create r/", "create r/b.txt", "delete r"],
        toFolderRoot: ["delete r", "create r/"],
      },
      {
        directories: false,
        toFile: ["create r", "delete r/a.txt"],
        toFileRoot: ["create r"],
        toFolder: ["create r/b.txt", "delete r"],
        toFolderRoot: ["delete r"],
      },
    ])(
      "reports a root folder replaced by a file and back once each, the old kind's delete first (directories: $directories)",
      async ({ directories, ...expected }) => {
        const base = freshDir();
        const root = join(base, "r");
        mkdirSync(root);
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: root, directories }));
        const w = watchers[watchers.length - 1];
        const aboutRoot = (events: string[]) => events.filter((e) => / r\/?$/.test(e));

        rmSync(root, { recursive: true });
        writeFileSync(root, "file");
        await w.flush();
        const toFile = seenIn(base, batches.splice(0));
        rmSync(root);
        mkdirSync(root);
        writeFileSync(join(root, "b.txt"), "1");
        await w.flush();
        const toFolder = seenIn(base, batches.splice(0));
        await w.flush();

        expect({
          toFile: [...toFile].sort(),
          toFileRoot: aboutRoot(toFile),
          toFolder: [...toFolder].sort(),
          toFolderRoot: aboutRoot(toFolder),
          after: seenIn(base, batches),
        }).toEqual({ ...expected, after: [] });
      },
    );

    it.each([
      {
        name: "made nested",
        before: ["a/b"],
        after: ["a", "a/b"],
        change: (b: string) => rmSync(b, { recursive: true }),
        expected: ["delete a/b/", "delete a/b/x.txt"],
      },
      {
        name: "made top",
        before: ["a", "a/b"],
        after: ["a/b"],
        change: (b: string) => {
          rmSync(b, { recursive: true });
          writeFileSync(b, "f");
        },
        expected: ["create a/b", "delete a/b/", "delete a/b/x.txt"],
      },
    ])("reports a root folder's change made just before setPaths() leaves it $name once", async (c) => {
      const base = freshDir();
      const b = join(base, "a", "b");
      mkdirSync(b, { recursive: true });
      writeFileSync(join(b, "x.txt"), "1");
      const batches = await startCollect(opts({ paths: c.before.map((p) => join(base, p)), directories: true }));
      const w = watchers[watchers.length - 1];

      c.change(b);
      w.setPaths(c.after.map((p) => join(base, p)));
      await w.flush();
      await w.flush();

      expect(seenIn(base, batches).sort()).toEqual(c.expected);
    });

    it.each(
      [
        {
          name: "its folder moved, a link left at its path",
          root: "P",
          setup: (base: string) => mkdirSync(join(base, "P")),
          move: (base: string) => {
            renameSync(join(base, "P"), join(base, "P2"));
            symlinkSync(join(base, "P2"), join(base, "P"));
          },
        },
        {
          name: "a link root's target renamed and the link re-pointed",
          swapsLink: true,
          root: "P",
          setup: (base: string) => {
            mkdirSync(join(base, "T"));
            symlinkSync(join(base, "T"), join(base, "P"));
          },
          move: (base: string) => {
            renameSync(join(base, "T"), join(base, "T2"));
            symlinkSync(join(base, "T2"), join(base, "P.tmp"));
            renameSync(join(base, "P.tmp"), join(base, "P"));
          },
        },
        {
          name: "a link above it re-pointed to the moved folder",
          swapsLink: true,
          root: "A/P",
          setup: (base: string) => {
            mkdirSync(join(base, "X", "P"), { recursive: true });
            symlinkSync(join(base, "X"), join(base, "A"));
          },
          move: (base: string) => {
            renameSync(join(base, "X"), join(base, "Y"));
            symlinkSync(join(base, "Y"), join(base, "A.tmp"));
            renameSync(join(base, "A.tmp"), join(base, "A"));
          },
        },
      ]
        .filter((c) => !(c.swapsLink && WINDOWS))
        .flatMap((c) => [
          { ...c, mode: "paths" },
          { ...c, mode: "files" },
        ]),
    )(
      "keeps reporting the writes in a $mode watcher whose folder's real path moved while its path reaches it: $name",
      async (c) => {
        const base = freshDir();
        c.setup(base);
        const root = join(base, c.root);
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(
          opts(c.mode === "files" ? { files: [join(root, "a.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        c.move(base);
        await w.flush();
        await w.flush();
        const moved = seenIn(root, batches.splice(0));
        writeFileSync(join(root, "a.txt"), "22");
        writeFileSync(join(root, "new.txt"), "1");
        await w.flush();
        const written = netIn(root, batches.splice(0));
        await w.flush(); // a write one flush late shows here; one never reported shows nowhere

        // The move leaves the root's path dangling for a moment: a scan on its own thread landing there sees a.txt
        // gone, then back (one batch merges the pair into an update). The move's own events never report it.
        expect(SCANS_BESIDE_JS ? [[], ["delete a.txt", "create a.txt"], ["update a.txt"]] : [[]]).toContainEqual(moved);
        expect({ written, late: seenIn(root, batches) }).toEqual({
          written: c.mode === "files" ? ["update a.txt"] : ["create new.txt", "update a.txt"],
          late: [],
        });
      },
    );

    // The files row and the removal row pass with a renamed root left to the root check too (the presence rewalk and
    // check reach them): they pin the same outcome on that route.
    it.each(
      [
        { name: "over its empty folder", mode: "paths", overEmpty: true },
        { name: "over its empty folder, links followed", mode: "paths", overEmpty: true, followSymlinks: true },
        { name: "over its empty folder", mode: "files", overEmpty: true },
        { name: "once its removal was reported", mode: "paths", overEmpty: false },
      ].filter((c) => !(c.overEmpty && WINDOWS)),
    )(
      "reports the files of a folder renamed onto a $mode watcher's root $name, and their later writes as updates",
      async (c) => {
        const base = freshDir();
        const root = join(base, "P");
        mkdirSync(root);
        if (!c.overEmpty) {
          writeFileSync(join(root, "a.txt"), "1");
        }
        mkdirSync(join(base, "N"));
        writeFileSync(join(base, "N", "b.txt"), "1");
        const batches = await startCollect(
          opts(
            c.mode === "files"
              ? { files: [join(root, "b.txt")] }
              : { paths: [root], followSymlinks: c.followSymlinks === true },
          ),
        );
        const w = watchers[watchers.length - 1];

        if (!c.overEmpty) {
          rmSync(root, { recursive: true });
          await w.flush();
        }
        const removed = seenIn(root, batches.splice(0));
        renameSync(join(base, "N"), root);
        await w.flush();
        const renamed = seenIn(root, batches.splice(0));
        writeFileSync(join(root, "b.txt"), "22");
        await w.flush();

        expect({ removed, renamed, written: seenIn(root, batches) }).toEqual({
          removed: c.overEmpty ? [] : ["delete a.txt"],
          renamed: ["create b.txt"],
          written: ["update b.txt"],
        });
      },
    );

    it.skipIf(WINDOWS).each(["paths", "files"])(
      "reports nothing from the rename's own events for a %s watcher's root whose folder is renamed and its path linked to it a moment later",
      async (mode) => {
        const base = freshDir();
        mkdirSync(join(base, "T"));
        symlinkSync(join(base, "T"), join(base, "P"));
        const root = join(base, "P");
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(
          opts(mode === "files" ? { files: [join(root, "a.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        renameSync(join(base, "T"), join(base, "T2"));
        await aMomentLater(); // the rename's own events handled while the path dangles
        symlinkSync(join(base, "T2"), join(base, "P.tmp"));
        renameSync(join(base, "P.tmp"), join(base, "P"));
        await w.flush();
        const moved = seenIn(root, batches.splice(0));
        writeFileSync(join(root, "a.txt"), "22");
        await w.flush();

        // A scan on its own thread sees the dangling path: a.txt gone, then back (merged into an update in one batch).
        expect(SCANS_BESIDE_JS ? [[], ["delete a.txt", "create a.txt"], ["update a.txt"]] : [[]]).toContainEqual(moved);
        expect(seenIn(root, batches)).toEqual(["update a.txt"]);
      },
    );

    it.skipIf(WINDOWS).each(["paths", "files"])(
      "keeps a %s watcher's file whose times are set unchanged while its link root is made again a moment later",
      async (mode) => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(target);
        writeFileSync(join(target, "a.txt"), "1");
        utimesSync(join(target, "a.txt"), 1e9, 1e9); // whole seconds: set again below, exactly
        symlinkSync(target, root);
        const batches = await startCollect(
          opts(mode === "files" ? { files: [join(root, "a.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        utimesSync(join(target, "a.txt"), 1e9, 1e9);
        rmSync(root);
        await aMomentLater(); // the touch's event handled while the root dangles
        symlinkSync(target, root);
        await w.flush();
        const relinked = netIn(root, batches.splice(0));
        writeFileSync(join(root, "a.txt"), "22");
        await w.flush();

        // A scan on its own thread sees the dangling root: a.txt gone, then back. Both steps and the batches as
        // delivered print at a failure: under load the collected batches once held a.txt's delete, not its create.
        const outcome = { relinked, written: seenIn(root, batches) };
        expect(
          (SCANS_BESIDE_JS ? [[], ["create a.txt", "delete a.txt"], ["update a.txt"]] : [[]]).map((r) => ({
            relinked: r,
            written: ["update a.txt"],
          })),
          JSON.stringify(rawOf(batches)),
        ).toContainEqual(outcome);
      },
    );

    it.skipIf(WINDOWS).each(["paths", "files"])(
      "reports a file of a %s watcher deleted while its link root dangles, once the root is made again unchanged",
      async (mode) => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(target);
        writeFileSync(join(target, "a.txt"), "1");
        writeFileSync(join(target, "b.txt"), "2");
        symlinkSync(target, root);
        const batches = await startCollect(
          opts(mode === "files" ? { files: [join(root, "a.txt"), join(root, "b.txt")] } : { paths: [root] }),
        );
        const w = watchers[watchers.length - 1];

        rmSync(join(target, "a.txt"));
        rmSync(root);
        await aMomentLater(); // the removal's event handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches)).toEqual(["delete a.txt"]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports a file changed in a nested root moved away and back as an update, the unchanged ones not at all",
      async () => {
        const base = freshDir();
        const root = join(base, "P");
        const nested = join(root, "c");
        const away = join(base, "X");
        mkdirSync(nested, { recursive: true });
        writeFileSync(join(nested, "x.txt"), "1");
        writeFileSync(join(nested, "y.txt"), "2");
        const batches = await startCollect(opts({ paths: [root, nested] }));
        const w = watchers[watchers.length - 1];

        renameSync(nested, away);
        await aMomentLater(); // the move's events handled while the nested root is away
        writeFileSync(join(away, "x.txt"), "11");
        renameSync(away, nested);
        await w.flush();

        expect(netIn(root, batches)).toEqual(["update c/x.txt"]);
      },
    );

    it.skipIf(WINDOWS).each([false, true])(
      "reports a folder renamed inside a link root while the root dangles, once the root is made again unchanged (followSymlinks: %s)",
      async (followSymlinks) => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(join(target, "d"), { recursive: true });
        writeFileSync(join(target, "d", "x.txt"), "1");
        symlinkSync(target, root);
        const batches = await startCollect(opts({ paths: [root], followSymlinks }));
        const w = watchers[watchers.length - 1];

        renameSync(join(target, "d"), join(target, "e"));
        rmSync(root);
        await aMomentLater(); // the rename's events handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches).sort()).toEqual(["create e/x.txt", "delete d/x.txt"]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports the files of a folder moved into a link root's target while the root dangles, once the root is made again unchanged",
      async () => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(target);
        mkdirSync(join(base, "O", "f"), { recursive: true });
        writeFileSync(join(base, "O", "f", "a.txt"), "1");
        symlinkSync(target, root);
        const batches = await startCollect(opts({ paths: [root] }));
        const w = watchers[watchers.length - 1];

        rmSync(root);
        renameSync(join(base, "O", "f"), join(target, "f"));
        await aMomentLater(); // the move's events handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches)).toEqual(["create f/a.txt"]);
      },
    );

    it.skipIf(WINDOWS)(
      "reports a file made in a link root's target while the root dangles, once the root is made again unchanged",
      async () => {
        const base = freshDir();
        const target = join(base, "T");
        const root = join(base, "P");
        mkdirSync(join(target, "d"), { recursive: true });
        symlinkSync(target, root);
        const batches = await startCollect(opts({ paths: [root] }));
        const w = watchers[watchers.length - 1];

        rmSync(root);
        writeFileSync(join(target, "n.txt"), "1");
        writeFileSync(join(target, "d", "m.txt"), "2");
        await aMomentLater(); // the writes' events handled while the root dangles
        symlinkSync(target, root);
        await w.flush();

        expect(netIn(root, batches).sort()).toEqual(["create d/m.txt", "create n.txt"]);
      },
    );

    it("reports a change to a file watched by its path once it is no longer also a listed file", async () => {
      const dir = freshDir();
      const file = join(dir, "a.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: [file], files: [file] }));
      const w = watchers[watchers.length - 1];

      w.removeFiles(file);
      await w.flush();
      writeFileSync(file, "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update a.txt"]);
    });

    it.each(
      [
        {
          name: "moved, a link left at its path",
          setup: (base: string) => mkdirSync(join(base, "P")),
          move: (base: string) => {
            renameSync(join(base, "P"), join(base, "P2"));
            symlinkSync(join(base, "P2"), join(base, "P"));
          },
        },
        {
          name: "a link root's target renamed, the link re-pointed",
          swapsLink: true,
          setup: (base: string) => {
            mkdirSync(join(base, "T"));
            symlinkSync(join(base, "T"), join(base, "P"));
          },
          move: (base: string) => {
            renameSync(join(base, "T"), join(base, "T2"));
            symlinkSync(join(base, "T2"), join(base, "P.tmp"));
            renameSync(join(base, "P.tmp"), join(base, "P"));
          },
        },
      ].filter((c) => !(c.swapsLink && WINDOWS)),
    )(
      "delivers the writes in a root whose own folder was renamed, its path still reaching it, without a flush(): $name",
      async (c) => {
        const base = freshDir();
        c.setup(base);
        const root = join(base, "P");
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: [root], alwaysStat: true }));
        const a = toPosix(join(root, "a.txt"));

        c.move(base);
        writeFileSync(join(root, "a.txt"), "22");
        await waitFor(() => batches.some((b) => b.events.some((e) => e.path === a && e.size === 2)));
        writeFileSync(join(root, "new.txt"), "1");
        await waitFor(() => has(batches, join(root, "new.txt"), "create"));

        // The move leaves the root's path dangling for a moment: a scan on its own thread landing there sees a.txt
        // gone, then back (as it was, or already rewritten). The move's own events never report it.
        expect(
          SCANS_BESIDE_JS
            ? [
                ["create new.txt", "update a.txt"],
                ["create a.txt", "create new.txt", "delete a.txt"],
              ]
            : [["create new.txt", "update a.txt"]],
        ).toContainEqual(netIn(root, batches));
      },
    );

    it.skipIf(WINDOWS).each([
      { name: "a root inside another root", paths: ["outer", "outer/L"], followSymlinks: false },
      { name: "followed in a root", paths: ["outer"], followSymlinks: true },
    ])(
      "reports a symlink to a folder, $name, touched, re-pointed or made again by its files alone (directories: true)",
      async (c) => {
        const base = freshDir();
        const outer = join(base, "outer");
        const link = join(outer, "L");
        for (const t of ["t1", "t2"]) {
          mkdirSync(join(base, t));
          writeFileSync(join(base, t, `${t}.txt`), "1");
        }
        mkdirSync(outer);
        symlinkSync(join(base, "t1"), link);
        const batches = await startCollect(
          opts({ paths: c.paths.map((p) => join(base, p)), followSymlinks: c.followSymlinks, directories: true }),
        );
        const w = watchers[watchers.length - 1];

        lutimesSync(link, new Date(), new Date());
        await w.flush();
        const touched = netIn(base, batches.splice(0));
        symlinkSync(join(base, "t2"), `${link}.tmp`);
        renameSync(`${link}.tmp`, link);
        await w.flush();
        await w.flush();
        const repointed = netIn(base, batches.splice(0));
        rmSync(link);
        symlinkSync(join(base, "t1"), link);
        await w.flush();
        await w.flush();

        // A backend reading beside JS may see the link gone between rmSync and symlinkSync: its delete, then its
        // create.
        const relinked = ["create outer/L/t1.txt", "delete outer/L/t2.txt"];
        expect({ touched, repointed }).toEqual({
          touched: [],
          repointed: ["create outer/L/t2.txt", "delete outer/L/t1.txt"],
        });
        expect(
          EVENTS_ON_LOOP ? [relinked] : [relinked, ["create outer/L/", ...relinked, "delete outer/L/"].sort()],
        ).toContainEqual(netIn(base, batches));
      },
    );

    it.skipIf(WINDOWS).each([
      {
        name: "a file",
        target: "f.txt",
        away: ["create outer/L", "delete outer/L/t1.txt"],
        back: ["create outer/L/t1.txt", "delete outer/L"],
      },
      { name: "nothing", target: "missing", away: ["delete outer/L/t1.txt"], back: ["create outer/L/t1.txt"] },
    ])("reports a followed symlink to a folder re-pointed to $name and back by its files", async (c) => {
      const base = freshDir();
      const outer = join(base, "outer");
      const link = join(outer, "L");
      mkdirSync(join(base, "t1"));
      writeFileSync(join(base, "t1", "t1.txt"), "1");
      writeFileSync(join(base, "f.txt"), "1");
      mkdirSync(outer);
      symlinkSync(join(base, "t1"), link);
      const batches = await startCollect(opts({ paths: [outer], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const repoint = async (target: string) => {
        symlinkSync(join(base, target), `${link}.tmp`);
        renameSync(`${link}.tmp`, link);
        await w.flush();
        await w.flush();
        return netIn(base, batches.splice(0));
      };

      expect({ away: await repoint(c.target), back: await repoint("t1") }).toEqual({ away: c.away, back: c.back });
    });

    it.skipIf(WINDOWS)(
      "reports a folder renamed over an empty folder by its files, and keeps watching it",
      async () => {
        const outer = freshDir();
        mkdirSync(join(outer, "a"));
        writeFileSync(join(outer, "a", "x.txt"), "1");
        mkdirSync(join(outer, "e"));
        const batches = await startCollect(opts({ paths: [outer] }));
        const w = watchers[watchers.length - 1];

        renameSync(join(outer, "a"), join(outer, "e"));
        await w.flush();
        await w.flush();
        const moved = seenIn(outer, batches.splice(0)).sort();
        writeFileSync(join(outer, "e", "y.txt"), "1");
        await w.flush();

        expect({ moved, written: seenIn(outer, batches) }).toEqual({
          moved: ["create e/x.txt", "delete a/x.txt"],
          written: ["create e/y.txt"],
        });
      },
    );

    it("reports a file created in a root and then listed as a root itself as created", async () => {
      const base = freshDir();
      const a = join(base, "a");
      mkdirSync(a);
      const batches = await startCollect(opts({ paths: a }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(a, "f.txt"), "1");
      w.setPaths([a, join(a, "f.txt")]);
      await w.flush();

      expect(seenIn(base, batches)).toEqual(["create a/f.txt"]);
    });

    it("watches a symlink root removed and recreated pointing elsewhere, under its own path", async () => {
      const base = freshDir();
      const t1 = join(base, "t1");
      const t2 = join(base, "t2");
      const root = join(base, "root");
      mkdirSync(t1);
      mkdirSync(t2);
      writeFileSync(join(t1, "a.txt"), "1");
      writeFileSync(join(t2, "b.txt"), "1");
      symlinkSync(t1, root);
      const batches = await startCollect(opts({ paths: root, directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(root);
      await w.flush();
      const removed = step();
      symlinkSync(t2, root);
      await w.flush();
      const recreated = step();
      writeFileSync(join(t2, "b.txt"), "22");
      await w.flush();

      expect({ removed, recreated, written: step() }).toEqual({
        removed: ["delete root", "delete root/a.txt"],
        recreated: ["create root", "create root/b.txt"],
        written: ["update root/b.txt"],
      });
    });

    it("watches a root moved away and recreated before the next flush, reporting only its files", async () => {
      const base = freshDir();
      const root = join(base, "root");
      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(root, join(base, "away"));
      mkdirSync(root);
      writeFileSync(join(root, "c.txt"), "1");
      await w.flush();
      const replaced = step();
      writeFileSync(join(root, "c.txt"), "22");
      await w.flush();

      expect({ replaced, written: step() }).toEqual({
        replaced: ["create root/c.txt", "delete root/a.txt"],
        written: ["update root/c.txt"],
      });
    });

    it("watches a root and the roots inside it again once the outer one is moved away and recreated, the other roots kept", async () => {
      const base = freshDir();
      const outer = join(base, "outer");
      const inner = join(outer, "in"); // reached by outer's walk
      const own = join(outer, "skip", "own"); // under a folder outer's walk ignores: a walk of its own
      const other = join(base, "other");
      const make = () => {
        mkdirSync(inner, { recursive: true });
        mkdirSync(own, { recursive: true });
      };
      make();
      mkdirSync(other);
      writeFileSync(join(outer, "a.txt"), "1");
      writeFileSync(join(inner, "i.txt"), "1");
      writeFileSync(join(own, "s.txt"), "1");
      writeFileSync(join(other, "o.txt"), "1");
      const batches = await startCollect(opts({ paths: [outer, inner, own, other], ignore: ["skip"] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(outer, join(base, "away"));
      make();
      writeFileSync(join(inner, "j.txt"), "1");
      writeFileSync(join(own, "t.txt"), "1");
      await w.flush();
      const replaced = step();
      writeFileSync(join(inner, "j.txt"), "22");
      writeFileSync(join(own, "t.txt"), "22");
      writeFileSync(join(outer, "b.txt"), "1");
      writeFileSync(join(other, "o.txt"), "22");
      writeFileSync(join(base, "away", "in", "i.txt"), "22");
      writeFileSync(join(base, "away", "skip", "own", "s.txt"), "22");
      await w.flush();

      expect({ replaced, written: step() }).toEqual({
        replaced: [
          "create outer/in/j.txt",
          "create outer/skip/own/t.txt",
          "delete outer/a.txt",
          "delete outer/in/i.txt",
          "delete outer/skip/own/s.txt",
        ],
        written: ["create outer/b.txt", "update other/o.txt", "update outer/in/j.txt", "update outer/skip/own/t.txt"],
      });
    });

    it("watches a root again once its parent is moved away and recreated with it", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(join(base, "p"), join(base, "p-old"));
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "g.txt"), "1");
      await w.flush();
      const replaced = step();
      writeFileSync(join(root, "g.txt"), "22");
      writeFileSync(join(root, "n.txt"), "1");
      await w.flush();

      expect({ replaced, written: step() }).toEqual({
        replaced: ["create p/root/g.txt", "delete p/root/f.txt"],
        written: ["create p/root/n.txt", "update p/root/g.txt"],
      });
    });

    it("watches a root again once its parent is moved away after a change inside it was delivered", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "f.txt"), "1");
      const batches = await startCollect(opts({ paths: root }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      writeFileSync(join(root, "f.txt"), "22");
      await w.flush();
      const written = step();
      renameSync(join(base, "p"), join(base, "p-old"));
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "g.txt"), "1");
      await w.flush();

      expect({ written, replaced: step() }).toEqual({
        written: ["update p/root/f.txt"],
        replaced: ["create p/root/g.txt", "delete p/root/f.txt"],
      });
    });

    it("keeps watching a link root inside another root's folder when the folder is replaced", async () => {
      const base = freshDir();
      const target = join(base, "t");
      const a = join(base, "a");
      mkdirSync(target);
      writeFileSync(join(target, "f.txt"), "1");
      mkdirSync(join(a, "x"), { recursive: true });
      symlinkSync(target, join(a, "x", "link"));
      const batches = await startCollect(opts({ paths: [a, join(a, "x", "link")] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      mkdirSync(join(base, "x2"));
      symlinkSync(target, join(base, "x2", "link"));
      renameSync(join(a, "x"), join(base, "old"));
      renameSync(join(base, "x2"), join(a, "x"));
      await w.flush();
      const renamedOver = step();
      rmSync(join(a, "x"), { recursive: true });
      mkdirSync(join(a, "x"));
      symlinkSync(target, join(a, "x", "link"));
      await w.flush();
      const recreated = step();
      writeFileSync(join(target, "f.txt"), "22");
      await w.flush();

      expect({ renamedOver, recreated, written: step() }).toEqual({
        renamedOver: [],
        recreated: [],
        written: ["update a/x/link/f.txt"],
      });
    });

    it.each([
      {
        name: "its folder replaced",
        remove: (a: string) => {
          rmSync(join(a, "x"), { recursive: true });
          mkdirSync(join(a, "x"));
        },
      },
      { name: "the link removed", remove: (a: string) => rmSync(join(a, "x", "link")) },
    ])(
      "keeps watching a link root inside another root's folder, $name and the link made again a moment later",
      async (c) => {
        const base = freshDir();
        const target = join(base, "t");
        const a = join(base, "a");
        mkdirSync(target);
        writeFileSync(join(target, "f.txt"), "1");
        mkdirSync(join(a, "x"), { recursive: true });
        symlinkSync(target, join(a, "x", "link"));
        const batches = await startCollect(opts({ paths: [a, join(a, "x", "link")] }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        c.remove(a);
        await aMomentLater(); // the removal's events handled while the link root is missing
        symlinkSync(target, join(a, "x", "link"));
        await w.flush();
        const recreated = step();
        writeFileSync(join(target, "f.txt"), "22");
        await w.flush();

        // A scan on its own thread sees the missing root: f.txt gone, then back.
        const missed = [[], ["create a/x/link/f.txt", "delete a/x/link/f.txt"], ["update a/x/link/f.txt"]];
        expect(SCANS_BESIDE_JS ? missed : [[]]).toContainEqual(recreated);
        expect(step()).toEqual(["update a/x/link/f.txt"]);
      },
    );

    it("watches a link root inside another root's folder again once the removed folder is recreated", async () => {
      const base = freshDir();
      const target = join(base, "t");
      const a = join(base, "a");
      mkdirSync(target);
      writeFileSync(join(target, "f.txt"), "1");
      mkdirSync(join(a, "x"), { recursive: true });
      symlinkSync(target, join(a, "x", "link"));
      const batches = await startCollect(opts({ paths: [a, join(a, "x", "link")] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(join(a, "x"), { recursive: true });
      await waitFor(() => has(batches, join(a, "x", "link", "f.txt"), "delete")); // with no flush()
      step();
      mkdirSync(join(a, "x"));
      symlinkSync(target, join(a, "x", "link"));
      await w.flush();
      const recreated = step();
      writeFileSync(join(target, "f.txt"), "22");
      await w.flush();

      expect({ recreated: recreated.includes("create a/x/link/f.txt"), written: step() }).toEqual({
        recreated: true,
        written: ["update a/x/link/f.txt"],
      });
    });

    it("watches a symlink root once it points elsewhere, reporting what changed", async () => {
      const base = freshDir();
      const t1 = join(base, "t1");
      const t2 = join(base, "t2");
      const link = join(base, "link");
      mkdirSync(t1);
      mkdirSync(t2);
      writeFileSync(join(t1, "a.txt"), "1");
      writeFileSync(join(t1, "b.txt"), "1");
      writeFileSync(join(t2, "b.txt"), "22");
      writeFileSync(join(t2, "c.txt"), "1");
      symlinkSync(t1, link);
      const batches = await startCollect(opts({ paths: link }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(link);
      symlinkSync(t2, link);
      await w.flush();
      const retargeted = step();
      writeFileSync(join(t2, "d.txt"), "1");
      await w.flush();

      expect({ retargeted, written: step() }).toEqual({
        retargeted: ["create link/c.txt", "delete link/a.txt", "update link/b.txt"],
        written: ["create link/d.txt"],
      });
    });

    it.each(["dir", "junction"] as const)(
      "delivers a %s link root's new target without a flush() once it points elsewhere",
      async (type) => {
        const base = freshDir();
        const link = join(base, "link");
        mkdirSync(join(base, "t1"));
        mkdirSync(join(base, "t2"));
        writeFileSync(join(base, "t1", "a.txt"), "1");
        writeFileSync(join(base, "t2", "b.txt"), "1");
        symlinkSync(join(base, "t1"), link, type);
        const batches = await startCollect(opts({ paths: link }));

        rmSync(link);
        symlinkSync(join(base, "t2"), link, type);
        await waitFor(() => has(batches, join(link, "b.txt"), "create"));
        const retargeted = seenIn(base, batches.splice(0)).sort();
        writeFileSync(join(base, "t2", "b.txt"), "22");
        await waitFor(() => has(batches, join(link, "b.txt"), "update"));

        expect({ retargeted, written: seenIn(base, batches) }).toEqual({
          retargeted: ["create link/b.txt", "delete link/a.txt"],
          written: ["update link/b.txt"],
        });
      },
    );

    it("watches a symlink root to a file as the file it points at", async () => {
      const base = freshDir();
      const link = join(base, "link");
      writeFileSync(join(base, "f1.txt"), "1");
      writeFileSync(join(base, "f2.txt"), "22");
      symlinkSync(join(base, "f1.txt"), link);
      const batches = await startCollect(opts({ paths: link }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(link);
      symlinkSync(join(base, "f2.txt"), link);
      await w.flush();
      const retargeted = step();
      writeFileSync(join(base, "f2.txt"), "333");
      await w.flush();
      const written = step();
      rmSync(join(base, "f2.txt"));
      await w.flush();
      const dangling = step();
      writeFileSync(join(base, "f2.txt"), "4444");
      await w.flush();
      const resolved = step();
      rmSync(link);
      await w.flush();

      expect({ retargeted, written, dangling, resolved, removed: step() }).toEqual({
        retargeted: ["update link"],
        written: ["update link"],
        dangling: ["delete link"],
        resolved: ["create link"],
        removed: ["delete link"],
      });
    });

    it("watches a root missing at start once it is created", async () => {
      const base = freshDir();
      const root = join(base, "root");
      const batches = await startCollect(opts({ paths: root, directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      await w.flush();
      const created = step();
      writeFileSync(join(root, "a.txt"), "22");
      await w.flush();

      expect({ created, written: step() }).toEqual({
        created: ["create root", "create root/a.txt"],
        written: ["update root/a.txt"],
      });
    });

    it("reports a removed root by itself, without a flush()", async () => {
      const base = freshDir();
      const root = join(base, "p", "root");
      mkdirSync(root, { recursive: true });
      const batches = await startCollect(opts({ paths: root, directories: true }));

      rmSync(join(base, "p"), { recursive: true }); // the root folder's own delete is all there is
      await waitFor(() => has(batches, root, "delete")).catch(() => {}); // within the presence check's 500 ms

      expect(has(batches, root, "delete")).toBe(true);
    });

    it("reports a root setPaths() added once it is removed", async () => {
      const base = freshDir();
      const first = join(base, "first");
      const added = join(base, "added");
      mkdirSync(first);
      mkdirSync(added);
      const batches = await startCollect(opts({ paths: first, directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      w.setPaths([first, added]);
      await w.flush();
      step();
      rmSync(added, { recursive: true });
      await w.flush();

      expect(step()).toEqual(["delete added"]);
    });

    it("watches a root setPaths() adds while it is missing, once it is created", async () => {
      const base = freshDir();
      const root = join(base, "later");
      const batches = await startCollect(opts({ paths: join(base, "first"), directories: true }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      w.setPaths([root]);
      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      await w.flush();

      expect(step()).toEqual(["create later", "create later/a.txt"]);
    });

    it("reports an atomic save of a single-file root as an update, and keeps watching it", async () => {
      const base = freshDir();
      const file = join(base, "a.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: file }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      writeFileSync(join(base, "a.txt.tmp"), "22");
      renameSync(join(base, "a.txt.tmp"), file);
      await w.flush();
      const saved = step();
      writeFileSync(file, "333");
      await w.flush();

      expect({ saved, written: step() }).toEqual({ saved: ["update a.txt"], written: ["update a.txt"] });
    });

    it("keeps watching a single-file root whose parent's parent is moved away and back", async () => {
      const base = freshDir();
      const file = join(base, "p", "d", "f.txt");
      mkdirSync(join(base, "p", "d"), { recursive: true });
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: file }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      renameSync(join(base, "p"), join(base, "away"));
      renameSync(join(base, "away"), join(base, "p"));
      await w.flush();
      const movedBack = step();
      writeFileSync(file, "22");
      await w.flush();

      expect({ movedBack, written: step() }).toEqual({ movedBack: [], written: ["update p/d/f.txt"] });
    });

    it("watches a member again once its removed folder is recreated (files mode)", async () => {
      const base = freshDir();
      const member = join(base, "f", "m.txt");
      mkdirSync(join(base, "f"));
      writeFileSync(member, "1");
      const batches = await startCollect(opts({ files: [member] }));
      const w = watchers[watchers.length - 1];
      const step = stepper(batches, base);

      rmSync(join(base, "f"), { recursive: true });
      await w.flush();
      const removed = step();
      mkdirSync(join(base, "f"));
      writeFileSync(member, "1");
      await w.flush();
      const recreated = step();
      writeFileSync(member, "22");
      await w.flush();

      expect({ removed, recreated, written: step() }).toEqual({
        removed: ["delete f/m.txt"],
        recreated: ["create f/m.txt"],
        written: ["update f/m.txt"],
      });
    });
  });

  describe(`Watcher [${label}] — files-set signal mode`, () => {
    it("fires for a member inside a member folder", async () => {
      const dir = freshDir();
      const folder = join(dir, "b");
      const inner = join(folder, "c.txt");
      mkdirSync(folder);
      writeFileSync(inner, "1");
      const batches = await startCollect(opts({ files: [folder, inner] }));

      writeFileSync(inner, "22");
      await watchers[watchers.length - 1].flush();

      expect(has(batches, inner, "update")).toBe(true);
    });

    it("keeps watching members behind a link when the folder holding the link is replaced", async () => {
      const dir = freshDir();
      const target = join(dir, "t");
      mkdirSync(join(target, "d"), { recursive: true });
      writeFileSync(join(target, "f.txt"), "1");
      mkdirSync(join(dir, "x"));
      symlinkSync(target, join(dir, "x", "link"));
      writeFileSync(join(dir, "m.txt"), "1");
      const member = join(dir, "x", "link", "f.txt");
      const memberFolder = join(dir, "x", "link", "d");
      const batches = await startCollect(
        opts({ files: [join(dir, "m.txt"), member, memberFolder], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      mkdirSync(join(dir, "x2"));
      symlinkSync(target, join(dir, "x2", "link"));
      renameSync(join(dir, "x"), join(dir, "old"));
      renameSync(join(dir, "x2"), join(dir, "x"));
      await w.flush();
      const replaced = step();
      writeFileSync(join(target, "f.txt"), "22");
      rmSync(join(target, "d"), { recursive: true });
      await w.flush();

      expect({ replaced, changed: step().sort() }).toEqual({
        replaced: [],
        changed: [`delete ${toPosix(memberFolder)}`, `update ${toPosix(member)}`],
      });
    });

    it.each([false, true])(
      "watches a listed member that is a symlink to a file elsewhere, as a symlink root is (directories: %s)",
      async (directories) => {
        const dir = freshDir();
        const member = join(dir, "m", "link");
        const target = join(dir, "t");
        mkdirSync(join(dir, "m"));
        mkdirSync(target);
        writeFileSync(join(target, "f.txt"), "1");
        writeFileSync(join(target, "g.txt"), "1");
        symlinkSync(join(target, "f.txt"), member);
        const batches = await startCollect(opts({ files: [member], directories }));
        const w = watchers[watchers.length - 1];
        const step = async () => {
          await w.flush();
          return netIn(dir, batches.splice(0));
        };
        await step(); // FSEvents may report the setup's link late

        writeFileSync(join(target, "f.txt"), "22");
        const written = await step();
        writeFileSync(join(target, "f.tmp"), "333");
        renameSync(join(target, "f.tmp"), join(target, "f.txt"));
        const saved = await step();
        rmSync(member);
        symlinkSync(join(target, "g.txt"), member);
        const repointed = await step();
        writeFileSync(join(target, "g.txt"), "4444");
        const writtenAfter = await step();
        rmSync(join(target, "g.txt"));
        const removed = await step();
        writeFileSync(join(target, "g.txt"), "1");

        expect({ written, saved, repointed, writtenAfter, removed, recreated: await step() }).toEqual({
          written: ["update m/link"],
          saved: ["update m/link"],
          repointed: ["update m/link"],
          writtenAfter: ["update m/link"],
          removed: ["delete m/link"],
          recreated: ["create m/link"],
        });
      },
    );

    it("reports nothing for a listed member symlink touched itself, its target unchanged (directories: true)", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      const marker = join(dir, "m", "marker.txt");
      mkdirSync(join(dir, "m"));
      writeFileSync(join(dir, "t.txt"), "1");
      writeFileSync(marker, "1");
      symlinkSync(join(dir, "t.txt"), member);
      const batches = await startCollect(opts({ files: [member, marker], directories: true }));

      lutimesSync(member, new Date(2000, 0, 1), new Date(2000, 0, 1)); // the link's own times, not its target's
      writeFileSync(marker, "22"); // the live events up to it: a flush() would re-read the members first
      await waitFor(() => has(batches, marker, "update"));

      expect(seenIn(dir, batches)).toEqual(["update m/marker.txt"]);
    });

    it("reports writes behind a member symlink to a file elsewhere once addFiles() lists it", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      mkdirSync(join(dir, "m"));
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "m", "a.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), member);
      const batches = await startCollect(opts({ files: [join(dir, "m", "a.txt")] }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.addFiles(member);
      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m/link",
      ]);
    });

    it("reports writes behind a member symlink to a file in a subfolder of another member's folder", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      mkdirSync(join(dir, "m"));
      mkdirSync(join(dir, "r", "sub"), { recursive: true });
      writeFileSync(join(dir, "r", "x.txt"), "1");
      writeFileSync(join(dir, "r", "sub", "t.txt"), "1");
      symlinkSync(join(dir, "r", "sub", "t.txt"), member);
      const batches = await startCollect(opts({ files: [member, join(dir, "r", "x.txt")] }));
      await watchers[watchers.length - 1].flush();
      batches.splice(0);

      writeFileSync(join(dir, "stage"), "22"); // whole, then renamed in: never seen empty
      renameSync(join(dir, "stage"), join(dir, "r", "sub", "t.txt"));
      await waitFor(() => batches.length > 0);

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m/link",
      ]);
    });

    it("reports a write behind a member symlink to another member under both after addFiles() lists a file in a new folder", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      for (const sub of ["a", "m", "t"]) {
        mkdirSync(join(dir, sub));
      }
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "a", "x.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), member);
      const batches = await startCollect(opts({ files: [join(dir, "t", "f.txt"), member] }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.addFiles(join(dir, "a", "x.txt")); // its folder comes first among the listed files' folders
      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`)).sort()).toEqual(
        ["update m/link", "update t/f.txt"],
      );
    });

    it("reports a member folder linked to another member folder only when it goes (followSymlinks)", async () => {
      const dir = freshDir();
      const r = join(dir, "x", "r");
      mkdirSync(join(r, "a"), { recursive: true });
      symlinkSync(join(r, "a"), join(r, "b"));
      writeFileSync(join(dir, "x", "m.txt"), "1");
      const batches = await startCollect(
        opts({
          files: [join(dir, "x", "m.txt"), join(r, "a"), join(r, "b")],
          directories: true,
          followSymlinks: true,
        }),
      );
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      renameSync(join(dir, "x"), join(dir, "away"));
      renameSync(join(dir, "away"), join(dir, "x"));
      await w.flush();
      const moved = step();
      rmSync(join(r, "b"));
      await w.flush();

      // The batches as delivered name the cause at a load failure: under load an update of m.txt was once reported.
      expect({ moved, removed: step() }, JSON.stringify(rawOf(batches))).toEqual({
        moved: [],
        removed: [`delete ${toPosix(join(r, "b"))}`],
      });
    });

    it("reports nothing for members in nested member folders moved away and back", async () => {
      const dir = freshDir();
      const x = join(dir, "x");
      const file = join(x, "a", "b", "c.txt");
      mkdirSync(join(x, "a", "b"), { recursive: true });
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ files: [join(x, "a"), join(x, "a", "b"), file] }));
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      renameSync(x, join(dir, "away"));
      renameSync(join(dir, "away"), x);
      await w.flush();
      const moved = step();
      writeFileSync(file, "22");
      await w.flush();

      expect({ moved, written: step() }).toEqual({ moved: [], written: [`update ${toPosix(file)}`] });
    });

    it("reports writes behind a member symlink to a file elsewhere after its folder is moved away and back", async () => {
      const dir = freshDir();
      const x = join(dir, "x");
      const link = join(x, "link");
      mkdirSync(x);
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), link);
      const batches = await startCollect(opts({ files: [link] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      renameSync(x, join(dir, "away"));
      const away = await step();
      renameSync(join(dir, "away"), x);
      const back = await step();
      writeFileSync(join(dir, "t", "f.txt"), "22");

      expect({ away, back, written: await step() }).toEqual({
        away: ["delete x/link"],
        back: ["create x/link"],
        written: ["update x/link"],
      });
    });

    it("reports writes behind a member symlink to a file elsewhere after a folder above it is moved away and back", async () => {
      const dir = freshDir();
      const link = join(dir, "r", "sub", "x", "link");
      mkdirSync(join(dir, "r", "sub", "x"), { recursive: true });
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f.txt"), "1");
      writeFileSync(join(dir, "r", "f.txt"), "1");
      symlinkSync(join(dir, "t", "f.txt"), link);
      const batches = await startCollect(opts({ files: [join(dir, "r", "f.txt"), link] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));
      };
      await step(); // FSEvents may report the setup's link late

      renameSync(join(dir, "r", "sub"), join(dir, "r", "away"));
      renameSync(join(dir, "r", "away"), join(dir, "r", "sub"));
      const moved = await step();
      writeFileSync(join(dir, "t", "f.txt"), "22");

      expect({ moved, written: await step() }).toEqual({ moved: [], written: ["update r/sub/x/link"] });
    });

    it("reports a member folder removed as a folder delete, with directories: true", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [folder, join(dir, "f.txt")], directories: true }));

      rmSync(folder, { recursive: true });
      await watchers[watchers.length - 1].flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)} ${e.isDir}`)),
      ).toEqual(["delete d true"]);
    });

    it("reports a member folder replaced by a file and back as a delete and a create of each kind (directories: true)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "m"));
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [join(dir, "m"), join(dir, "f.txt")], directories: true }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "m"), { recursive: true });
      writeFileSync(join(dir, "m"), "file");
      await w.flush();
      const toFile = seenIn(dir, batches.splice(0));
      rmSync(join(dir, "m"));
      mkdirSync(join(dir, "m"));
      await w.flush();

      expect({ toFile, toFolder: seenIn(dir, batches) }).toEqual({
        toFile: ["delete m/", "create m"],
        toFolder: ["delete m", "create m/"],
      });
    });

    it("reports a member folder and the member addFiles() listed inside it deleted when the folder goes (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [folder, join(dir, "f.txt")], directories: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.addFiles(join(folder, "x.txt"));
      writeFileSync(join(folder, "x.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update d/x.txt false"],
        removed: ["delete d true", "delete d/x.txt false"],
      });
    });

    it.each([
      ["addFiles() lists it", false],
      ["removeFiles() then addFiles() list it again", true],
    ])("reports a folder holding members deleted when it goes, once %s (directories: true)", async (_, listed) => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const members = [join(folder, "x.txt"), join(dir, "f.txt")];
      const batches = await startCollect(opts({ files: listed ? [folder, ...members] : members, directories: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      if (listed) {
        w.removeFiles(folder);
      }
      w.addFiles(folder);
      rmSync(folder, { recursive: true });
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)).sort(),
      ).toEqual(["delete d true", "delete d/x.txt false"]);
    });

    it("reports a member symlink to a folder deleted once setFiles() lists it in place of the member behind it (directories: true)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "x.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      const batches = await startCollect(opts({ files: [join(link, "x.txt")], directories: true }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.setFiles([link]);
      rmSync(link);
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)),
      ).toEqual(["delete L true"]);
    });

    it("keeps watching a member inside a folder removeFiles() drops from the set (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(opts({ files: [folder, join(dir, "f.txt")], directories: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.addFiles(join(folder, "x.txt"));
      w.removeFiles(folder);
      writeFileSync(join(dir, "other.txt"), "1");
      await step();
      writeFileSync(join(folder, "x.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update d/x.txt false"],
        removed: ["delete d/x.txt false"],
      });
    });

    it("reports only a member folder deleted once removeFiles() drops the last member inside it (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(
        opts({ files: [folder, join(folder, "x.txt"), join(dir, "f.txt")], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.removeFiles(join(folder, "x.txt"));
      writeFileSync(join(folder, "x.txt"), "22");
      writeFileSync(join(dir, "f.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update f.txt false"],
        removed: ["delete d true"],
      });
    });

    it("reports a member symlink to a folder deleted once removeFiles() drops the last member behind it (directories: true)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "x.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(
        opts({ files: [link, join(link, "x.txt"), join(dir, "f.txt")], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.removeFiles(join(link, "x.txt"));
      rmSync(link);
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)),
      ).toEqual(["delete L true"]);
    });

    it("reports nothing for a dangling member link removeFiles() dropped once its target appears (followSymlinks)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      symlinkSync(join(dir, "t.txt"), link);
      writeFileSync(join(dir, "m.txt"), "1");
      const batches = await startCollect(opts({ files: [link, join(dir, "m.txt")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      w.removeFiles(link);
      writeFileSync(join(dir, "t.txt"), "1");
      await w.flush();
      writeFileSync(join(dir, "m.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m.txt",
      ]);
    });

    it("reports only the members that differ when their folders are replaced by a copy, symlink members included", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "f1"), "1");
      writeFileSync(join(dir, "t", "f2"), "22");
      const build = (at: string, a: string, linkSame: string, linkMoved: string) => {
        mkdirSync(join(at, "sub"), { recursive: true });
        writeFileSync(join(at, "a.txt"), a);
        symlinkSync(join(dir, "t", linkSame), join(at, "L"));
        symlinkSync(join(dir, "t", linkMoved), join(at, "sub", "M"));
      };
      build(join(dir, "r"), "1", "f1", "f1");
      build(join(dir, "copy"), "22", "f1", "f2");
      const files = ["a.txt", "L", "sub/M"].map((m) => join(dir, "r", m));
      const batches = await startCollect(opts({ files }));
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      renameSync(join(dir, "r"), join(dir, "old"));
      renameSync(join(dir, "copy"), join(dir, "r"));
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(join(dir, "r"), e.path))}`))
          .sort();
      };
      const replaced = await step();
      writeFileSync(join(dir, "t", "f1"), "333");
      const f1Written = await step();
      writeFileSync(join(dir, "t", "f2"), "4444");

      expect({ replaced, f1Written, f2Written: await step() }).toEqual({
        replaced: ["update a.txt", "update sub/M"],
        f1Written: ["update L"],
        f2Written: ["update sub/M"],
      });
    });

    it("only fires for members of the set", async () => {
      const dir = freshDir();
      const member = join(dir, "member.txt");
      const other = join(dir, "other.txt");
      writeFileSync(member, "m");
      writeFileSync(other, "o");

      const batches = await startCollect(opts({ files: [member] }));

      writeFileSync(other, "other-changed-longer");
      writeFileSync(member, "member-changed-longer");

      await waitFor(() => has(batches, member, "update"));
      expect(has(batches, other)).toBe(false);
    });

    it("reflects setFiles() in place without re-subscribe", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a] }));

      const w = watchers[watchers.length - 1];
      w.setFiles([b]);

      writeFileSync(a, "a-changed-longer");
      writeFileSync(b, "b-changed-longer");

      await waitFor(() => has(batches, b, "update"));
      expect(has(batches, a)).toBe(false);
      expect(w.files).toEqual([toPosix(b)]);
    });

    it("addFiles() extends the watched set", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a] }));
      const w = watchers[watchers.length - 1];

      w.addFiles(b);
      writeFileSync(b, "b-changed-longer");

      await waitFor(() => has(batches, b, "update"));
      expect(has(batches, b, "update")).toBe(true);
    });

    it("watches a member again once the emptied set lists it again", async () => {
      const dir = freshDir();
      const m = join(dir, "m.txt");
      writeFileSync(m, "1");
      const batches = await startCollect(opts({ files: [m] }));
      const w = watchers[watchers.length - 1];

      w.setFiles([]);
      await w.flush();
      w.setFiles([m]);
      writeFileSync(m, "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update m.txt"]);
    });

    // A member's folder is watched shallowly, so a member folder above `a/b` does not cover `deep.txt` on a backend
    // whose subscription is not recursive (inotify, kqueue, Windows).
    it("watches members at every depth and in sibling folders, not just the shallowest folder", async () => {
      const dir = freshDir();
      const files = ["top.txt", "a/b/deep.txt", "c/x.txt", "d/y.txt"].map((f) => join(dir, f));
      for (const f of files) {
        mkdirSync(join(f, ".."), { recursive: true });
        writeFileSync(f, "1");
      }
      const batches = await startCollect(opts({ files }));

      for (const f of files) {
        writeFileSync(f, "22");
      }
      await watchers[watchers.length - 1].flush();

      expect(seenIn(dir, batches).sort()).toEqual([
        "update a/b/deep.txt",
        "update c/x.txt",
        "update d/y.txt",
        "update top.txt",
      ]);
    });

    it("does not watch a non-member sibling of a nested member", async () => {
      const dir = freshDir();
      const nested = join(dir, "a", "b");
      mkdirSync(nested, { recursive: true });
      const deep = join(nested, "deep.txt");
      const sibling = join(nested, "sibling.txt");
      writeFileSync(deep, "d");
      writeFileSync(sibling, "s");

      const batches = await startCollect(opts({ files: [deep] }));

      writeFileSync(sibling, "sibling-changed-longer");
      writeFileSync(deep, "deep-changed-longer");

      await waitFor(() => has(batches, deep, "update"));
      expect(has(batches, sibling)).toBe(false);
    });

    it("does not report the files of a folder moved in beside a member", async () => {
      const dir = freshDir();
      const holder = join(dir, "a");
      const staged = join(dir, "staged");
      mkdirSync(holder, { recursive: true });
      mkdirSync(staged, { recursive: true });
      const member = join(holder, "m.txt");
      writeFileSync(member, "m");
      writeFileSync(join(staged, "x.txt"), "x");

      const batches = await startCollect(opts({ files: [member] }));

      renameSync(staged, join(holder, "moved"));
      writeFileSync(member, "m-changed-longer");

      await waitFor(() => has(batches, member, "update"));
      expect(batches.flatMap((b) => b.events.map((e) => e.path))).toEqual([toPosix(member)]);
    });
  });

  describe(`Watcher [${label}] — paths and files together`, () => {
    /** `dir/t` a tree root holding kept.txt, also.txt, x.log and node_modules/p/i.js; `dir/o` m.txt and other.txt. */
    function layout(): string {
      const dir = freshDir();
      mkdirSync(join(dir, "t", "node_modules", "p"), { recursive: true });
      mkdirSync(join(dir, "o"));
      for (const f of ["t/kept.txt", "t/also.txt", "t/x.log", "t/node_modules/p/i.js", "o/m.txt", "o/other.txt"]) {
        writeFileSync(join(dir, f), "1");
      }
      return dir;
    }

    it("watches the trees by their rules and every listed file whatever they say, each change once, in one batch", async () => {
      const dir = layout();
      const files = ["t/also.txt", "t/node_modules/p/i.js", "o/m.txt"].map((f) => join(dir, f));
      mkdirSync(join(dir, "drop"));
      writeFileSync(join(dir, "drop", "z.txt"), "1");
      const paths = [join(dir, "t"), join(dir, "drop")];
      const batches = await startCollect(opts({ paths, files, ignore: [join(dir, "drop")], ignoreRules: ["*.log"] }));
      const w = watchers[watchers.length - 1];

      w.pause();
      for (const f of ["t/kept.txt", "t/also.txt", "t/x.log", "t/node_modules/p/i.js", "o/m.txt", "o/other.txt"]) {
        writeFileSync(join(dir, f), "22");
      }
      writeFileSync(join(dir, "drop", "z.txt"), "22");
      await w.flush();

      expect({ batches: batches.length, seen: seenIn(dir, batches).sort() }).toEqual({
        batches: 1,
        seen: ["update o/m.txt", "update t/also.txt", "update t/kept.txt", "update t/node_modules/p/i.js"],
      });
    });

    it("moves a path between a tree and the listed files as a target change: kept, added and removed", async () => {
      const dir = layout();
      const pkg = join(dir, "t", "node_modules", "p", "i.js");
      const also = join(dir, "t", "also.txt");
      const log = join(dir, "t", "x.log");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], ignoreRules: ["*.log"] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        listedRuled: await step(() => {
          w.addFiles(log);
          writeFileSync(log, "22");
        }),
        unlistedRuled: await step(() => {
          w.removeFiles(log);
          writeFileSync(log, "333");
        }),
        listedIgnored: await step(() => {
          w.addFiles(pkg);
          writeFileSync(pkg, "22");
        }),
        writtenThenListed: await step(() => {
          writeFileSync(also, "22");
          w.addFiles(also);
        }),
        unlistedStillTree: await step(() => {
          w.removeFiles(also);
          writeFileSync(also, "333");
        }),
        relisted: await step(() => {
          w.addFiles(also);
        }),
        unlisted: await step(() => {
          w.removeFiles(pkg);
          writeFileSync(pkg, "333");
        }),
        treeDropped: await step(() => {
          w.setPaths([]);
          writeFileSync(also, "4444");
          writeFileSync(join(dir, "t", "kept.txt"), "22");
        }),
        treeBack: await step(() => {
          rmSync(join(dir, "t", "kept.txt"));
          w.setPaths([join(dir, "t")]);
          writeFileSync(join(dir, "t", "kept.txt"), "1");
        }),
      }).toEqual({
        listedRuled: ["update t/x.log"],
        unlistedRuled: [],
        listedIgnored: ["update t/node_modules/p/i.js"],
        writtenThenListed: ["update t/also.txt"],
        unlistedStillTree: ["update t/also.txt"],
        relisted: [],
        unlisted: [],
        treeDropped: ["update t/also.txt"],
        treeBack: ["create t/kept.txt"],
      });
    });

    it("lists and unlists a file the tree reaches only through a link it does not follow", async () => {
      const dir = layout();
      symlinkSync(join(dir, "o"), join(dir, "t", "ln"));
      const behind = join(dir, "t", "ln", "m.txt");
      const batches = await startCollect(opts({ paths: [join(dir, "t")] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return netIn(dir, batches.splice(0));
      };

      expect({
        listed: await step(() => {
          w.addFiles(behind);
          writeFileSync(behind, "22");
        }),
        unlisted: await step(() => {
          w.removeFiles(behind);
          writeFileSync(behind, "333");
        }),
      }).toEqual({ listed: ["update t/ln/m.txt"], unlisted: [] });
    });

    it("keeps following a tree's link and a listed link through each other's refresh (followSymlinks)", async () => {
      const dir = layout();
      mkdirSync(join(dir, "far"));
      writeFileSync(join(dir, "far", "f.txt"), "1");
      symlinkSync(join(dir, "far"), join(dir, "t", "lnk"));
      const listed = join(dir, "t", "node_modules", "p", "l.txt");
      symlinkSync(join(dir, "o", "other.txt"), listed);
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [listed], followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const writeBoth = async (n: string): Promise<string[]> => {
        writeFileSync(join(dir, "far", "f.txt"), n);
        writeFileSync(join(dir, "o", "other.txt"), n);
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      const first = await writeBoth("22");
      mkdirSync(join(dir, "t", "sub")); // a structural change: the tree's links read again
      await w.flush();
      batches.splice(0);
      const afterTreeRescan = await writeBoth("333");
      w.addFiles(join(dir, "o", "m.txt")); // the listed links read again
      await w.flush();
      batches.splice(0);
      const afterListing = await writeBoth("4444");

      const both = ["update t/lnk/f.txt", "update t/node_modules/p/l.txt"];
      expect({ first, afterTreeRescan, afterListing }).toEqual({
        first: both,
        afterTreeRescan: both,
        afterListing: both,
      });
    });

    it("reports a folder moved into a tree beside a listed file's folder as its files created", async () => {
      const dir = layout();
      mkdirSync(join(dir, "away"));
      writeFileSync(join(dir, "away", "x.txt"), "1");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(dir, "o", "m.txt")] }));
      const w = watchers[watchers.length - 1];

      renameSync(join(dir, "away"), join(dir, "t", "moved"));
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["create t/moved/x.txt"]);
    });

    it("reports nothing for a listed file when its tree root widens to the folder above", async () => {
      const dir = layout();
      mkdirSync(join(dir, "t", "sub"));
      const a = join(dir, "t", "sub", "a.txt");
      writeFileSync(a, "1");
      const batches = await startCollect(opts({ paths: [join(dir, "t", "sub")], files: [a] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([join(dir, "t")]);
      await w.flush();
      writeFileSync(join(dir, "t", "also.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update t/also.txt"]);
    });

    it("follows a tree's link once its root is the folder of a listed file (followSymlinks)", async () => {
      const dir = layout();
      mkdirSync(join(dir, "far"));
      writeFileSync(join(dir, "far", "f.txt"), "1");
      symlinkSync(join(dir, "far"), join(dir, "o", "ln"));
      const batches = await startCollect(opts({ files: [join(dir, "o", "m.txt")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      w.setPaths([join(dir, "o")]);
      await w.flush();
      writeFileSync(join(dir, "far", "f.txt"), "22");
      writeFileSync(join(dir, "o", "other.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual(["update o/ln/f.txt", "update o/other.txt"]);
    });

    it("follows a tree's links to a listed file's folder and to a folder in it, into their subfolders (followSymlinks)", async () => {
      const dir = layout();
      mkdirSync(join(dir, "o", "sub"));
      writeFileSync(join(dir, "o", "sub", "x.txt"), "1");
      symlinkSync(join(dir, "o"), join(dir, "t", "ln"));
      symlinkSync(join(dir, "o", "sub"), join(dir, "t", "ln2"));
      const batches = await startCollect(
        opts({ paths: [join(dir, "t")], files: [join(dir, "o", "m.txt")], followSymlinks: true }),
      );
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "o", "sub", "x.txt"), "22");
      writeFileSync(join(dir, "o", "other.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual([
        "update t/ln/other.txt",
        "update t/ln/sub/x.txt",
        "update t/ln2/x.txt",
      ]);
    });

    it("reports nothing for a listed file a tree root comes over and leaves, unchanged", async () => {
      const dir = layout();
      const files = [join(dir, "t", "also.txt"), join(dir, "t", "node_modules", "p", "i.js")];
      const batches = await startCollect(opts({ files }));
      const w = watchers[watchers.length - 1];

      w.setPaths([join(dir, "t")]);
      await w.flush();
      w.setPaths([]);
      await w.flush();
      w.setPaths([join(dir, "t")]);
      await w.flush();

      expect(seenIn(dir, batches)).toEqual([]);
    });

    it("follows a listed symlink inside a tree root that does not follow links", async () => {
      const dir = layout();
      const link = join(dir, "t", "link");
      symlinkSync(join(dir, "o", "other.txt"), link);
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [link] }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "o", "other.txt"), "22");
      writeFileSync(join(dir, "t", "kept.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual(["update t/kept.txt", "update t/link"]);
    });

    it("reports a listed file and a listed link made in a tree after start, whatever its rules, the link followed", async () => {
      const dir = layout();
      const [log, link] = [join(dir, "t", "new.log"), join(dir, "t", "link")];
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [log, link], ignoreRules: ["*.log"] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        made: await step(() => {
          writeFileSync(log, "1");
          symlinkSync(join(dir, "o", "other.txt"), link);
        }),
        written: await step(() => {
          writeFileSync(log, "22");
          writeFileSync(join(dir, "o", "other.txt"), "22");
        }),
      }).toEqual({ made: ["create t/link", "create t/new.log"], written: ["update t/link", "update t/new.log"] });
    });

    it("reports folders in the trees but none in a listed file's folder (directories: true)", async () => {
      const dir = layout();
      const sub = join(dir, "t", "sub");
      const batches = await startCollect(
        opts({ paths: [join(dir, "t")], files: [join(dir, "o", "m.txt")], directories: true }),
      );
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        made: await step(() => {
          mkdirSync(sub);
          writeFileSync(join(sub, "a.txt"), "1");
          mkdirSync(join(dir, "o", "d"));
        }),
        removed: await step(() => {
          rmSync(sub, { recursive: true });
          rmSync(join(dir, "o", "d"), { recursive: true });
        }),
      }).toEqual({
        made: ["create t/sub/", "create t/sub/a.txt"],
        removed: ["delete t/sub/", "delete t/sub/a.txt"],
      });
    });

    it("reports a listed file outside the trees through its folder's removal and return", async () => {
      const dir = layout();
      const m = join(dir, "o", "m.txt");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [m] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        removed: await step(() => rmSync(join(dir, "o"), { recursive: true })),
        recreated: await step(() => {
          mkdirSync(join(dir, "o"));
          writeFileSync(m, "1");
        }),
        written: await step(() => {
          writeFileSync(m, "22");
          writeFileSync(join(dir, "t", "kept.txt"), "22");
        }),
      }).toEqual({
        removed: ["delete o/m.txt"],
        recreated: ["create o/m.txt"],
        written: ["update o/m.txt", "update t/kept.txt"],
      });
    });

    it("reports only the listed file of a folder the rules ignore when that folder is removed and made again", async () => {
      const dir = layout();
      const pkg = join(dir, "t", "node_modules", "p");
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(pkg, "i.js")] }));
      const w = watchers[watchers.length - 1];
      const step = async (act: () => void): Promise<string[]> => {
        act();
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };

      expect({
        removed: await step(() => rmSync(pkg, { recursive: true })),
        recreated: await step(() => {
          mkdirSync(pkg);
          writeFileSync(join(pkg, "i.js"), "1");
          writeFileSync(join(pkg, "j.js"), "1");
        }),
      }).toEqual({ removed: ["delete t/node_modules/p/i.js"], recreated: ["create t/node_modules/p/i.js"] });
    });

    it("reports only the listed file of a dropped tree, with no private temp folder for barriers (fsevents: a full rescan per flush)", async () => {
      const dir = layout();
      const before = process.env.TMPDIR;
      process.env.TMPDIR = join(dir, "o", "m.txt"); // a file: no barrier folder can be made, so each flush() rescans
      let batches: WatchBatch[];
      try {
        batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(dir, "t", "also.txt")] }));
      } finally {
        if (before === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = before;
        }
      }
      const w = watchers[watchers.length - 1];

      w.setPaths([]);
      await w.flush();
      writeFileSync(join(dir, "t", "also.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update t/also.txt"]);
    });

    it("reports nothing for unlisted files made in a listed file's folder, in ignored ground, behind a link the tree does not follow or outside the trees", async () => {
      const dir = layout();
      mkdirSync(join(dir, "q"));
      writeFileSync(join(dir, "q", "m.txt"), "1");
      writeFileSync(join(dir, "q", "other.txt"), "1");
      symlinkSync(join(dir, "q"), join(dir, "t", "ln"));
      const files = [
        join(dir, "t", "node_modules", "p", "i.js"),
        join(dir, "o", "m.txt"),
        join(dir, "t", "ln", "m.txt"),
      ];
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "t", "node_modules", "p", "j.js"), "1");
      mkdirSync(join(dir, "o", "sub"));
      writeFileSync(join(dir, "o", "sub", "z.txt"), "1");
      writeFileSync(join(dir, "o", "new.txt"), "1");
      writeFileSync(join(dir, "q", "other.txt"), "22");
      writeFileSync(join(dir, "q", "new.txt"), "1");
      writeFileSync(join(dir, "t", "kept.txt"), "22");
      await w.flush();

      expect(seenIn(dir, batches)).toEqual(["update t/kept.txt"]);
    });

    it("reports a link not followed that is a listed file's folder as the tree's file: re-pointed, touched, removed", async () => {
      const dir = layout();
      for (const [q, text] of [
        ["q", "1"],
        ["q2", "22"],
      ]) {
        mkdirSync(join(dir, q));
        writeFileSync(join(dir, q, "m.txt"), text);
      }
      const ln = join(dir, "t", "ln");
      symlinkSync(join(dir, "q"), ln);
      const batches = await startCollect(opts({ paths: [join(dir, "t")], files: [join(ln, "m.txt")] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return seenIn(dir, batches.splice(0)).sort();
      };
      await step(); // FSEvents may report the setup's link late

      lutimesSync(ln, new Date(2001, 0, 1), new Date(2001, 0, 1));
      await step(); // FSEvents may carry the link's create in this touch's event
      lutimesSync(ln, new Date(2002, 0, 1), new Date(2002, 0, 1)); // may carry it too: both must report alike
      const touched = await step();
      rmSync(ln);
      symlinkSync(join(dir, "q2"), ln);
      const repointed = await step();
      rmSync(ln);

      expect({ touched, repointed, removed: await step() }).toEqual({
        touched: w.backend === "kqueue" ? [] : ["update t/ln"], // kqueue's one node at the path follows the link
        repointed: ["update t/ln", "update t/ln/m.txt"],
        removed: ["delete t/ln", "delete t/ln/m.txt"],
      });
    });

    it("watches a file given as a path in a listed file's folder, and nothing else there", async () => {
      const dir = layout();
      const [other, m] = [join(dir, "o", "other.txt"), join(dir, "o", "m.txt")];
      const batches = await startCollect(opts({ paths: [join(dir, "t"), other], files: [m] }));
      const w = watchers[watchers.length - 1];

      writeFileSync(other, "22");
      writeFileSync(m, "22");
      writeFileSync(join(dir, "o", "new.txt"), "1");
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual(["update o/m.txt", "update o/other.txt"]);
    });

    it("reports a listed file the rules leave out as the tree's own files when a folder above it is removed and made again", async () => {
      const dir = layout();
      const deep = join(dir, "t", "sub", "deep");
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "x.log"), "1");
      writeFileSync(join(deep, "kept.txt"), "1");
      const batches = await startCollect(
        opts({ paths: [join(dir, "t")], files: [join(deep, "x.log")], ignoreRules: ["*.log"] }),
      );
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "t", "sub"), { recursive: true });
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "x.log"), "22");
      writeFileSync(join(deep, "kept.txt"), "22");
      await w.flush();

      const seen = seenIn(dir, batches);
      const types = (rel: string): string[] => seen.filter((e) => e.endsWith(` ${rel}`)).map((e) => e.split(" ")[0]);
      expect(types("t/sub/deep/kept.txt")).not.toEqual([]);
      expect(types("t/sub/deep/x.log")).toEqual(types("t/sub/deep/kept.txt"));
    });

    it("isIgnored() leaves a listed file in whatever the trees' rules say", () => {
      const dir = layout();
      const pkg = join(dir, "t", "node_modules", "p", "i.js");
      const w = new Watcher(opts({ paths: [join(dir, "t")], files: [pkg] }));
      watchers.push(w);

      expect({
        listed: w.isIgnored(pkg),
        sibling: w.isIgnored(join(dir, "t", "node_modules", "p", "j.js")),
        kept: w.isIgnored(join(dir, "t", "kept.txt")),
      }).toEqual({ listed: false, sibling: true, kept: false });
    });
  });

  describe(`Watcher [${label}] — lifecycle`, () => {
    it("close() is idempotent", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      await w.start().flush();
      void w.close();
      void w.close();
      expect(w.closed).toBe(true);
      expect(w.watching).toBe(false);
    });

    it("has removed fsevents' barrier folder once close() resolves, closed once or twice, disposed, or while starting", async () => {
      const tmp = join(freshDir(), "tmp");
      mkdirSync(tmp);
      const ours = () =>
        existsSync(join(tmp, "fast-fs-hash-barrier"))
          ? readdirSync(join(tmp, "fast-fs-hash-barrier")).filter((n) => n.startsWith(`${process.pid}-`)).length
          : 0;
      const before = process.env.TMPDIR;
      process.env.TMPDIR = tmp; // where fsevents makes its barrier folder
      try {
        const started = new Watcher(opts({ paths: freshDir() }));
        await started.start().flush();
        const held = ours();
        void started.close();
        await started.close(); // a second call waits as the first
        const afterClose = ours();

        const disposed = new Watcher(opts({ paths: freshDir() }));
        await disposed.start().flush();
        await disposed[Symbol.asyncDispose]();
        const afterDispose = ours();

        const dir = freshDir();
        for (let i = 0; i < 200; ++i) {
          writeFileSync(join(dir, `f${i}.txt`), "x");
        }
        const starting = new Watcher(opts({ paths: dir }));
        starting.start();
        await starting.close(); // while its baseline is being taken
        const afterCloseWhileStarting = ours();

        await new Watcher(opts({ paths: freshDir() })).close(); // never started

        expect({ held, afterClose, afterDispose, afterCloseWhileStarting }).toEqual({
          held: started.backend === "fsevents" ? 1 : 0,
          afterClose: 0,
          afterDispose: 0,
          afterCloseWhileStarting: 0,
        });
      } finally {
        if (before === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = before;
        }
      }
    });

    // Call the dispose symbols directly — the `using`/`await using` *syntax* is
    // a runtime SyntaxError on Node 22 (only works when transpiled), but the
    // Symbol.dispose/asyncDispose methods are what the feature actually exposes.
    it("disposes via Symbol.asyncDispose", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      await w.start().flush();
      expect(w.watching).toBe(true);
      await w[Symbol.asyncDispose]();
      expect(w.closed).toBe(true);
    });

    it("disposes via Symbol.dispose (sync best-effort)", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      await w.start().flush();
      w[Symbol.dispose]();
      expect(w.closed).toBe(true);
    });

    it("ref()/unref() are chainable and safe before and after start", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir, ref: true }));
      watchers.push(w);
      expect(w.unref()).toBe(w); // before start: state only
      await w.start().flush();
      expect(w.ref()).toBe(w); // after start: reaches the live backend handle
      expect(w.unref()).toBe(w);
      // Still delivering after toggling ref state.
      const seen: WatchBatch[] = [];
      w.on("change", (b) => seen.push(b));
      writeFileSync(join(dir, "r.txt"), "1");
      await waitFor(() => seen.length > 0);
      expect(seen.length).toBeGreaterThan(0);
    });

    // Keepalive is only observable in a process nothing else holds open, so these
    // fork a child. FSEvents/Win32 own no uv handle, so a backend-local ref would
    // silently do nothing there — hence asserting on every backend.
    it("ref: true keeps the process alive", async () => {
      expect(await childExitsOnItsOwn({ ref: true })).toBe(false);
    });

    it("unref() lets the process exit", async () => {
      expect(await childExitsOnItsOwn({ ref: true, unrefAfterStart: true })).toBe(true);
    });

    it("does not keep the process alive by default", async () => {
      expect(await childExitsOnItsOwn({})).toBe(true);
    });
  });

  describe(`Watcher [${label}] — debounce & coalescing`, () => {
    const SLOW = { debounceMs: 40, maxDebounceMs: 250, pollIntervalMs: 15 } as const;

    it("coalesces a burst of many files into few batches", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));

      const files: string[] = [];
      for (let i = 0; i < 8; i++) {
        const f = join(dir, `f${i}.txt`);
        files.push(f);
        writeFileSync(f, "x");
      }

      await waitFor(() => files.every((f) => has(batches, f, "create")));
      // All 8 delivered, but as a small number of debounced batches — not one each.
      expect(batches.length).toBeLessThanOrEqual(3);
    });

    it("loses no change of a burst while another watcher starts and closes beside it", async () => {
      const dir = freshDir();
      const other = freshDir();
      const batches = await startCollect(opts({ paths: dir }));
      const files = Array.from({ length: 300 }, (_, i) => join(dir, `burst-${i}.txt`));
      for (let i = 0; i < files.length; ++i) {
        writeFileSync(files[i] as string, "x");
        if (i % 100 === 50) {
          const beside = new Watcher(opts({ paths: other })).start();
          watchers.push(beside); // closed by the teardown too, should flush() reject
          await beside.flush();
          void beside.close();
        }
      }
      await waitFor(() => files.every((f) => has(batches, f, "create"))).catch(() => undefined);
      expect(files.filter((f) => !has(batches, f, "create"))).toEqual([]); // the lost ones, by name
    });

    it("coalesces repeated writes to one file within the debounce window", async () => {
      const dir = freshDir();
      const file = join(dir, "hot.txt");
      writeFileSync(file, "0");
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));
      const w = watchers[watchers.length - 1];

      // Spread writes across the window (< debounceMs apart) so the timer re-arms.
      let windows = 1; // a gap load stretches to debounceMs or more may close one
      let last = performance.now();
      for (let i = 1; i <= 4; i++) {
        writeFileSync(file, "x".repeat(i + 3));
        const now = performance.now();
        windows += i > 1 && now - last >= SLOW.debounceMs ? 1 : 0;
        last = now;
        await sleep(8);
      }

      await waitFor(() => has(batches, file, "update"));
      await w.flush();
      // One event per batch. A loop backend's windows are those JS measured: one update per window, one more across a
      // scan; a backend reading beside JS may deliver past a window what JS wrote within it.
      const counts = batches.map((b) => b.events.filter((e) => e.path === toPosix(file)).length);
      expect(Math.max(...counts)).toBe(1);
      expect(EVENTS_ON_LOOP ? counts.reduce((n, c) => n + c, 0) : 0).toBeLessThanOrEqual(windows + 1);
    });

    it("each batch has at most one event per path", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));
      writeFileSync(join(dir, "z.txt"), "a");
      await waitFor(() => batches.length > 0);
      await watchers[watchers.length - 1].flush();
      for (const b of batches) {
        expect(new Set(b.paths).size).toBe(b.paths.length);
      }
    });
  });

  describe(`Watcher [${label}] — dynamic roots & listeners`, () => {
    it("removeFiles() drops a member from the set", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a, b] }));
      const w = watchers[watchers.length - 1];

      w.removeFiles(b);
      writeFileSync(b, "b-changed-longer");
      writeFileSync(a, "a-changed-longer");

      await waitFor(() => has(batches, a, "update"));
      expect(has(batches, b)).toBe(false);
    });

    it("setPaths() swaps the watched root", async () => {
      const dir1 = freshDir();
      const dir2 = freshDir();
      const batches = await startCollect(opts({ paths: dir1 }));
      const w = watchers[watchers.length - 1];

      w.setPaths(dir2);

      const inDir2 = join(dir2, "new.txt");
      writeFileSync(inDir2, "hi");
      writeFileSync(join(dir1, "old.txt"), "nope");

      await waitFor(() => has(batches, inDir2, "create"));
      expect(has(batches, join(dir1, "old.txt"))).toBe(false);
    });

    it("delivers to multiple change listeners", async () => {
      const dir = freshDir();
      const first: WatchBatch[] = [];
      const second: WatchBatch[] = [];
      const w = new Watcher(opts({ paths: dir, onChange: (b) => first.push(b) }));
      watchers.push(w);
      w.on("change", (b) => second.push(b));
      await w.start().flush();

      writeFileSync(join(dir, "m.txt"), "1");
      await waitFor(() => first.length > 0 && second.length > 0);
      expect(first.length).toBeGreaterThan(0);
      expect(second.length).toBeGreaterThan(0);
    });
  });

  describe(`Watcher [${label}] — coalescing semantics`, () => {
    const SLOW = { debounceMs: 40, maxDebounceMs: 250, pollIntervalMs: 15 } as const;

    it("create then delete within a burst cancels out (no net event)", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));

      const transient = join(dir, "transient.txt");
      const control = join(dir, "control.txt");
      writeFileSync(transient, "x");
      rmSync(transient); // gone before the debounce flushes
      writeFileSync(control, "y");

      await waitFor(() => has(batches, control, "create"));
      await watchers[watchers.length - 1].flush();
      // A backend reading beside JS may see the file before its removal, the delete in a later batch load splits.
      expect(seenIn(dir, batches)).toEqual(["create control.txt"]);
    });

    it("delete then recreate within a burst becomes an update", async () => {
      const dir = freshDir();
      const file = join(dir, "f.txt");
      writeFileSync(file, "one");
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));

      rmSync(file);
      writeFileSync(file, "two-longer-different"); // recreated before flush

      await waitFor(() => has(batches, file, "update"));
      expect(has(batches, file, "delete")).toBe(false);
      expect(has(batches, file, "create")).toBe(false);
    });
  });

  describe(`Watcher [${label}] — leading edge`, () => {
    it("leading:true delivers the first change well before the debounce window", async () => {
      const dir = freshDir();
      // A window no wait here outlasts: only the leading flush can deliver within it, whatever the machine's load.
      const batches = await startCollect(
        opts({ paths: dir, leading: true, debounceMs: 60_000, maxDebounceMs: 60_000, pollIntervalMs: 15 }),
      );

      const file = join(dir, "lead.txt");
      writeFileSync(file, "1");

      await waitFor(() => has(batches, file, "create"));
    });
  });

  describe(`Watcher [${label}] — ignore (prefix & combined)`, () => {
    it("ignores a folder an absolute path in ignore names, and its subtree", async () => {
      const dir = freshDir();
      const ignored = join(dir, "ignored");
      mkdirSync(ignored, { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: [ignored] }));

      writeFileSync(join(ignored, "a.txt"), "a");
      writeFileSync(join(dir, "kept.txt"), "k");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(ignored, "a.txt"))).toBe(false);
    });

    it("reports nothing for a root listed inside a folder an absolute ignore path names, even when it is removed and recreated", async () => {
      const dir = freshDir();
      const inner = join(dir, "ign", "x");
      const kept = join(dir, "kept");
      mkdirSync(inner, { recursive: true });
      mkdirSync(kept);
      const batches = await startCollect(opts({ paths: [inner, kept], ignore: [join(dir, "ign")], directories: true }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "ign"), { recursive: true });
      await w.flush();
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(kept, "k.txt"), "k");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "create kept/k.txt",
      ]);
    });

    it("applies an absolute path and globs in ignore together", async () => {
      const dir = freshDir();
      const pdir = join(dir, "pfx");
      mkdirSync(pdir, { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: [pdir, "**/*.tmp", "*.log"] }));

      writeFileSync(join(pdir, "x.txt"), "x"); // the absolute path
      writeFileSync(join(dir, "y.tmp"), "y");
      writeFileSync(join(dir, "z.log"), "z");
      writeFileSync(join(dir, "keep.txt"), "k"); // kept

      await waitFor(() => has(batches, join(dir, "keep.txt"), "create"));
      await watchers[watchers.length - 1].flush();
      expect(has(batches, join(pdir, "x.txt"))).toBe(false);
      expect(has(batches, join(dir, "y.tmp"))).toBe(false);
      expect(has(batches, join(dir, "z.log"))).toBe(false);
    });
  });

  describe(`Watcher [${label}] — lifecycle guards & errors`, () => {
    it("start() after close() throws", () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      w.start();
      void w.close();
      expect(() => w.start()).toThrow(/closed/);
    });

    it("start() twice returns the same watcher", () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      expect(w.start()).toBe(w);
      expect(w.start()).toBe(w);
    });

    it("start() with an already-aborted signal throws and closes", () => {
      const dir = freshDir();
      const ac = new AbortController();
      ac.abort();
      const w = new Watcher(opts({ paths: dir, signal: ac.signal }));
      watchers.push(w);
      expect(() => w.start()).toThrow(/abort/i);
      expect(w.closed).toBe(true);
    });

    it("aborting the signal after start closes the watcher", async () => {
      const dir = freshDir();
      const ac = new AbortController();
      const w = new Watcher(opts({ paths: dir, signal: ac.signal }));
      watchers.push(w);
      await w.start().flush();
      ac.abort();
      await waitFor(() => w.closed);
      expect(w.closed).toBe(true);
    });

    it("routes a throwing change listener to onError", async () => {
      const dir = freshDir();
      const errors: Error[] = [];
      const w = new Watcher(
        opts({
          paths: dir,
          onChange: () => {
            throw new Error("listener boom");
          },
          onError: (e) => errors.push(e),
        }),
      );
      watchers.push(w);
      await w.start().flush();

      writeFileSync(join(dir, "boom.txt"), "1");
      await waitFor(() => errors.length > 0);
      expect(errors[0].message).toBe("listener boom");
    });

    it("files getter is empty without files; paths reflects the root", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start().flush();
      expect({ files: w.files, paths: w.paths }).toEqual({ files: [], paths: [toPosix(dir)] });
    });

    it("reports the backend it runs", () => {
      const w = new Watcher(opts({ paths: freshDir() }));
      watchers.push(w);
      expect(w.backend).toBe(backend === "default" ? DEFAULT_BACKEND : backend);
    });

    it("never reports an atomic save as a delete, and keeps watching the file", async () => {
      const dir = freshDir();
      const file = join(dir, "a.txt");
      writeFileSync(file, "1");
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];

      writeFileSync(join(dir, "a.txt.tmp"), "22");
      renameSync(join(dir, "a.txt.tmp"), file); // an editor's save: the file's inode is replaced
      await w.flush();
      const afterSave = has(batches, file, "delete");
      writeFileSync(file, "333");
      await w.flush();

      expect({ afterSave, updated: has(batches, file, "update") }).toEqual({ afterSave: false, updated: true });
    });

    it("reports a file replaced by a rename as updated, and one renamed to a new path as created", async () => {
      const dir = freshDir();
      const outside = freshDir();
      for (const name of ["a.txt", "same.txt"]) {
        writeFileSync(join(dir, name), "1");
        utimesSync(join(dir, name), 1e9, 1e9); // written long before, as a checkout's: Windows has no inode to compare
      }
      const batches = await startCollect(opts({ paths: dir }));

      for (const [from, to, text] of [
        ["a.new", "a.txt", "22"], // a checkout or an editor's save: a new file renamed over the old
        ["same.new", "same.txt", "1"], // the same size and bytes: still another file
        ["b.new", "b.txt", "22"],
      ]) {
        writeFileSync(join(outside, from), text);
        renameSync(join(outside, from), join(dir, to));
      }
      await watchers[0].flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)}`)).sort()).toEqual([
        "create b.txt",
        "update a.txt",
        "update same.txt",
      ]);
    });

    it("watches a subfolder renamed within the root (followSymlinks)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "a.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      renameSync(join(dir, "sub"), join(dir, "moved"));
      await w.flush();
      batches.splice(0);
      writeFileSync(join(dir, "moved", "a.txt"), "22");
      await w.flush();

      expect(has(batches, join(dir, "moved", "a.txt"), "update")).toBe(true);
    });

    it("keeps the process alive until an awaited close() resolves, closed while starting or scanning", () => {
      const dir = freshDir();
      for (let i = 0; i < 2000; ++i) {
        writeFileSync(join(dir, `f${i}.txt`), "1");
      }
      const args = { mode: "watch-close-await", dir, backend };
      const r = spawnSync(process.execPath, [CHILD_SCRIPT, JSON.stringify(args)], {
        encoding: "utf8",
        timeout: 20_000,
      });

      expect({ status: r.status, lines: r.stdout.trim().split("\n") }).toEqual({
        status: 0,
        lines: ["closed while starting", "closed while watching"],
      });
    });

    it("watches a tree once through a symlink cycle (followSymlinks)", () => {
      const dir = freshDir();
      writeFileSync(join(dir, "f.txt"), "1");
      symlinkSync(".", join(dir, "a"));
      symlinkSync(".", join(dir, "b"));
      const args = { mode: "watch-limit", dir, backend, first: ["f.txt"], second: "new.txt", followSymlinks: true };
      // A child, as a walk that never ends would block this thread past any test timeout.
      const r = spawnSync(process.execPath, [CHILD_SCRIPT, JSON.stringify(args)], {
        encoding: "utf8",
        timeout: 20_000,
      });

      expect((JSON.parse(r.stdout) as { events: string[][] }).events).toEqual([["update f.txt"], ["create new.txt"]]);
    });

    it("reports no error for a root that does not exist", async () => {
      const codes: string[] = [];
      const w = new Watcher(opts({ paths: join(freshDir(), "missing"), onError: (e) => codes.push(errorCode(e)) }));
      watchers.push(w);
      await w.start().flush();
      await w.flush();
      expect(codes).toEqual([]);
    });

    // Root ignores permissions, so the folder would be readable.
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "reports a folder it may not read as EBACKEND, never as a watch limit",
      async () => {
        const dir = freshDir();
        const locked = join(dir, "locked");
        mkdirSync(locked);
        writeFileSync(join(dir, "a.txt"), "1");
        chmodSync(locked, 0o000);
        try {
          const codes: string[] = [];
          const w = new Watcher(opts({ paths: dir, onError: (e) => codes.push(errorCode(e)) }));
          watchers.push(w);
          await w.start().flush();
          await w.flush();
          // Only the backends holding a handle per folder fail on it; the others list nothing in it either way.
          const perFolder = w.backend === "inotify" || w.backend === "kqueue";
          expect(codes).toEqual(perFolder ? ["EBACKEND"] : []);
        } finally {
          chmodSync(locked, 0o755);
        }
      },
    );
  });

  describe(`Watcher [${label}] — modern API (watch/once/iteration)`, () => {
    it("watch() constructs and starts in one call", async () => {
      const dir = freshDir();
      const batches: WatchBatch[] = [];
      const w = watch(opts({ paths: dir, onChange: (b) => batches.push(b) }));
      watchers.push(w);
      expect(w.watching).toBe(true);
      await w.flush();

      writeFileSync(join(dir, "w.txt"), "1");
      await waitFor(() => batches.length > 0);
      expect(has(batches, join(dir, "w.txt"), "create")).toBe(true);
    });

    it("once('change') resolves with the next batch", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start().flush();

      const next = w.once("change");
      writeFileSync(join(dir, "o.txt"), "1");
      const batch = await next;
      expect(batch.events.some((e) => e.type === "create")).toBe(true);
    });

    it("once() rejects if the watcher closes first", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start().flush();

      const next = w.once("change");
      void w.close();
      await expect(next).rejects.toThrow(/closed/i);
    });

    it("async-iterates change batches", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start().flush();

      const collected: WatchBatch[] = [];
      const loop = (async () => {
        for await (const batch of w) {
          collected.push(batch);
          break; // one batch is enough for this test
        }
      })();

      writeFileSync(join(dir, "it.txt"), "1");
      await loop;
      expect(collected.length).toBe(1);
    });

    it("async iteration ends cleanly when the watcher closes", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start().flush();

      let ended = false;
      const loop = (async () => {
        for await (const _b of w) {
          // drain until close
        }
        ended = true;
      })();

      void w.close();
      await loop;
      expect(ended).toBe(true);
    });
  });

  describe(`Watcher [${label}] — directory events`, () => {
    const allEvents = (batches: WatchBatch[]) => batches.flatMap((b) => b.events);

    it("file events carry isDir:false and no dir events by default", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));

      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "f.txt"), "1");

      await waitFor(() => has(batches, join(dir, "sub", "f.txt"), "create"));
      const fileEv = allEvents(batches).find((e) => e.path === toPosix(join(dir, "sub", "f.txt")));
      expect(fileEv?.isDir).toBe(false);
      expect(allEvents(batches).some((e) => e.path === toPosix(join(dir, "sub")))).toBe(false);
    });

    it("emits directory create/delete with isDir:true when directories:true", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, directories: true }));

      const sub = join(dir, "newdir");
      mkdirSync(sub);
      await waitFor(() => has(batches, sub, "create"));
      const createEv = allEvents(batches).find((e) => e.path === toPosix(sub) && e.type === "create");
      expect(createEv?.isDir).toBe(true);
      batches.splice(0);

      rmSync(sub, { recursive: true });
      await waitFor(() => has(batches, sub, "delete"));
      const deleteEv = allEvents(batches).find((e) => e.path === toPosix(sub) && e.type === "delete");
      expect(deleteEv?.isDir).toBe(true);
    });

    it("reports a folder renamed as the old folder's and files' delete and the new ones' create", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "a.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, directories: true }));
      const w = watchers[watchers.length - 1];

      renameSync(join(dir, "src"), join(dir, "dst"));
      await w.flush();

      expect(seenIn(dir, batches).sort()).toEqual([
        "create dst/",
        "create dst/a.txt",
        "delete src/",
        "delete src/a.txt",
      ]);
    });

    it.each([true, false])(
      "reports a folder replaced by a file as the folder's delete and the file's create (directories: %s)",
      async (directories) => {
        const dir = freshDir();
        mkdirSync(join(dir, "m"));
        writeFileSync(join(dir, "m", "a.txt"), "1");
        const batches = await startCollect(opts({ paths: dir, directories }));
        const w = watchers[watchers.length - 1];

        writeFileSync(join(dir, "s.txt"), "1"); // the folder holding m changes first
        rmSync(join(dir, "m"), { recursive: true });
        writeFileSync(join(dir, "m"), "file");
        await w.flush();
        const replaced = seenIn(dir, batches.splice(0));
        writeFileSync(join(dir, "m"), "file2");
        await w.flush();

        expect({
          replaced: [...replaced].sort(),
          aboutM: replaced.filter((e) => / m\/?$/.test(e)),
          written: seenIn(dir, batches),
        }).toEqual({
          replaced: directories
            ? ["create m", "create s.txt", "delete m/", "delete m/a.txt"]
            : ["create m", "create s.txt", "delete m/a.txt"],
          aboutM: directories ? ["delete m/", "create m"] : ["create m"],
          written: ["update m"],
        });
      },
    );

    it.each([true, false])(
      "reports a file replaced by a folder as the file's delete and the folder's create (directories: %s)",
      async (directories) => {
        const dir = freshDir();
        writeFileSync(join(dir, "m"), "file");
        const batches = await startCollect(opts({ paths: dir, directories }));
        const w = watchers[watchers.length - 1];

        writeFileSync(join(dir, "s.txt"), "1"); // the folder holding m changes first
        rmSync(join(dir, "m"));
        mkdirSync(join(dir, "m"));
        writeFileSync(join(dir, "m", "a.txt"), "1");
        await w.flush();
        const replaced = seenIn(dir, batches.splice(0));
        writeFileSync(join(dir, "m", "a.txt"), "22");
        await w.flush();

        expect({
          replaced: [...replaced].sort(),
          aboutM: replaced.filter((e) => / m\/?$/.test(e)),
          written: seenIn(dir, batches),
        }).toEqual({
          replaced: directories
            ? ["create m/", "create m/a.txt", "create s.txt", "delete m"]
            : ["create m/a.txt", "create s.txt", "delete m"],
          aboutM: directories ? ["delete m", "create m/"] : ["delete m"],
          written: ["update m/a.txt"],
        });
      },
    );

    it("reports only the files of a folder removed and recreated at once, nothing for the folder (directories: true)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "m"));
      writeFileSync(join(dir, "m", "a.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, directories: true }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "m"), { recursive: true });
      mkdirSync(join(dir, "m"));
      writeFileSync(join(dir, "m", "b.txt"), "1");
      await w.flush();

      // A backend reading beside JS may see the folder gone between the steps: its delete, then its create.
      expect(
        EVENTS_ON_LOOP
          ? [["create m/b.txt", "delete m/a.txt"]]
          : [
              ["create m/b.txt", "delete m/a.txt"],
              ["create m/", "create m/b.txt", "delete m/", "delete m/a.txt"],
            ],
      ).toContainEqual(netIn(dir, batches));
    });
  });

  describe(`Watcher [${label}] — async delivery & errors`, () => {
    it("serializes an async onChange — batches never overlap", async () => {
      const dir = freshDir();
      let inFlight = 0;
      let maxConcurrent = 0;
      let calls = 0;
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((r) => (releaseFirst = r));
      const w = new Watcher(
        opts({
          paths: dir,
          onChange: async () => {
            ++calls;
            ++inFlight;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            if (calls === 1) {
              writeFileSync(join(dir, "second.txt"), "x"); // its batch arrives while this one is held open
              await firstHeld;
            }
            --inFlight;
          },
        }),
      );
      watchers.push(w);
      await w.start().flush();
      const signal = await startCollect(opts({ paths: dir })); // unheld: its delivery says the OS reported it

      writeFileSync(join(dir, "first.txt"), "x");
      await waitFor(() => calls === 1);
      await waitFor(() => has(signal, join(dir, "second.txt"))); // so held behind the listener
      releaseFirst();
      await w.flush();

      expect({ calls, maxConcurrent }).toEqual({ calls: 2, maxConcurrent: 1 });
    });

    it("routes a rejecting async onChange to onError", async () => {
      const dir = freshDir();
      const errors: Error[] = [];
      const w = new Watcher(
        opts({
          paths: dir,
          onChange: async () => {
            throw new Error("async boom");
          },
          onError: (e) => errors.push(e),
        }),
      );
      watchers.push(w);
      await w.start().flush();

      writeFileSync(join(dir, "x.txt"), "1");
      await waitFor(() => errors.length > 0);
      expect(errors[0].message).toBe("async boom");
    });

    it("keeps delivering when one of several listeners throws", async () => {
      const dir = freshDir();
      const good: WatchBatch[] = [];
      const errors: Error[] = [];
      const w = new Watcher(opts({ paths: dir, onError: (e) => errors.push(e) }));
      watchers.push(w);
      w.on("change", () => {
        throw new Error("listener A");
      });
      w.on("change", (b) => good.push(b));
      await w.start().flush();

      writeFileSync(join(dir, "y.txt"), "1");
      await waitFor(() => good.length > 0 && errors.length > 0);
      expect(errors[0].message).toBe("listener A");
      expect(good.length).toBeGreaterThan(0);
    });

    it("an async onChange rejection with no error listener never crashes the process", async () => {
      const dir = freshDir();
      const uncaught: unknown[] = [];
      const onUncaught = (e: unknown): void => {
        uncaught.push(e);
      };
      process.on("uncaughtException", onUncaught);
      try {
        let called = false;
        const w = new Watcher(
          opts({
            paths: dir,
            onChange: async () => {
              called = true;
              throw new Error("boom, nobody listening");
            },
            // deliberately NO onError
          }),
        );
        watchers.push(w);
        await w.start().flush();
        writeFileSync(join(dir, "x.txt"), "1");
        await waitFor(() => called);
        await w.flush(); // the rejected listener has settled
        await new Promise((r) => setImmediate(r));
        expect(uncaught).toEqual([]); // unobserved async error dropped, not thrown
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    });

    it("forwards a throwing change listener as its original error, not a WatchError", async () => {
      const dir = freshDir();
      const errors: Error[] = [];
      const boom = new TypeError("listener kind");
      const w = new Watcher(opts({ paths: dir, onError: (e) => errors.push(e) }));
      watchers.push(w);
      w.on("change", () => {
        throw boom;
      });
      await w.start().flush();

      writeFileSync(join(dir, "z.txt"), "1");
      await waitFor(() => errors.length > 0);
      expect(errors[0]).toBe(boom); // not wrapped
      expect(errors[0]).not.toBeInstanceOf(WatchError);
    });
  });

  describe(`Watcher [${label}] — pause / resume`, () => {
    it("buffers while paused and flushes one coalesced batch on resume", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];
      const signal = await startCollect(opts({ paths: dir })); // unpaused: what this delivers, w would have

      w.pause();
      expect(w.paused).toBe(true);
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "1");
      await waitFor(() => has(signal, join(dir, "a.txt")) && has(signal, join(dir, "b.txt")));
      expect(batches.length).toBe(0);

      w.resume();
      expect(w.paused).toBe(false);
      await waitFor(() => has(batches, join(dir, "a.txt"), "create") && has(batches, join(dir, "b.txt"), "create"));
      expect(batches.length).toBe(1); // everything buffered arrives as a single batch
    });

    it("keeps buffering after a flush() while paused, until resume()", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];
      const signal = await startCollect(opts({ paths: dir })); // unpaused: what this delivers, w would have

      w.pause();
      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();
      writeFileSync(join(dir, "b.txt"), "1");
      await waitFor(() => has(signal, join(dir, "b.txt"))); // b's debounce ran out: held by the pause
      const listed = () => batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)}`));
      const whilePaused = listed();
      w.resume();
      await w.flush();

      expect({ whilePaused, afterResume: listed() }).toEqual({
        whilePaused: ["create a.txt"],
        afterResume: ["create a.txt", "create b.txt"],
      });
    });
  });
}

describe("regression fixes", () => {
  it("does not deliver a batch buffered during an async onChange after close()", async () => {
    const dir = freshDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const w = new Watcher({
      ...FAST,
      paths: dir,
      onChange: async () => {
        calls++;
        await gate; // hold the first delivery open so the next change buffers
      },
    });
    watchers.push(w);
    await w.start().flush();
    const signal = await startCollect({ ...FAST, paths: dir }); // unheld: its delivery says the OS reported it

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => calls === 1); // first onChange is now in flight, awaiting the gate
    writeFileSync(join(dir, "b.txt"), "1"); // buffered while delivering
    await waitFor(() => has(signal, join(dir, "b.txt")));

    void w.close(); // close while the async onChange is still pending
    release(); // let it settle — the buffered batch must not be delivered
    await new Promise((r) => setImmediate(r)); // what its settling would deliver runs before this
    expect(calls).toBe(1);
  });

  it("closing many poll watchers with scans in flight tears down cleanly (no UAF)", async () => {
    // Regression: backend handles (pollTimer_/scanDoneAsync_) carry `.data ==
    // backend`, but were closed with the Watcher close cb → type-confusion
    // use-after-free that corrupted the backend and crashed scan_done_cb_.
    const dirs = Array.from({ length: 20 }, () => freshDir());
    const ws = dirs.map((d) => {
      const w = new Watcher({ backend: "poll", pollIntervalMs: 1, debounceMs: 1, paths: d });
      watchers.push(w);
      return w.start();
    });
    for (const d of dirs) {
      writeFileSync(join(d, "x.txt"), "1"); // provoke scans
    }
    await sleep(5); // scans now in flight on the pool
    for (const w of ws) {
      void w.close(); // deferred close races the in-flight scan → backend handle teardown
    }
    await sleep(50);
    for (const w of ws) {
      expect(w.closed).toBe(true);
    }
  });

  it("leading:true + close() inside the first onChange does not abort (timer-after-close)", async () => {
    // Regression: the leading flush delivers synchronously inside armDebounce_;
    // a JS onChange that close()s the watcher uv_close'd the debounce timer, then
    // armDebounce_ resumed and called uv_timer_start on it → libuv abort.
    const dir = freshDir();
    let closed = false;
    const w = new Watcher({
      ...FAST,
      paths: dir,
      leading: true,
      onChange: () => {
        void w.close();
        closed = true;
      },
    });
    watchers.push(w);
    await w.start().flush();
    const signal = await startCollect({ ...FAST, paths: dir }); // its delivery: the debounce w had would have run

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => closed);
    // A second change must not resurrect the closed watcher or crash.
    writeFileSync(join(dir, "b.txt"), "2");
    await waitFor(() => has(signal, join(dir, "b.txt")));
    expect(w.closed).toBe(true);
  });

  it("late-rejecting async onChange after close() does not throw uncaught", async () => {
    const dir = freshDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let called = false;
    const w = new Watcher({
      ...FAST,
      paths: dir,
      onChange: async () => {
        called = true;
        await gate;
        throw new Error("late rejection"); // rejects after close(), no onError listener
      },
    });
    watchers.push(w);
    await w.start().flush();

    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown): void => {
      uncaught.push(e);
    };
    process.on("uncaughtException", onUncaught);
    try {
      writeFileSync(join(dir, "a.txt"), "1");
      await waitFor(() => called); // onChange is now awaiting the gate
      void w.close();
      release();
      await new Promise((r) => setImmediate(r)); // the rejection has settled
      expect(uncaught).toEqual([]); // the post-close rejection was swallowed
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("never routes an async onChange's rejection after close() to onError", async () => {
    const dir = freshDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let called = false;
    const errors: Error[] = [];
    const w = new Watcher({
      ...FAST,
      paths: dir,
      onChange: async () => {
        called = true;
        await gate;
        throw new Error("late rejection");
      },
      onError: (e) => errors.push(e),
    });
    watchers.push(w);
    await w.start().flush();

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => called);
    void w.close();
    release();
    await new Promise((r) => setImmediate(r)); // the rejection has settled

    expect(errors).toEqual([]);
  });

  it("swallows a rejection of an async error listener", async () => {
    const dir = freshDir();
    let handled = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const w = new Watcher({
        ...FAST,
        paths: dir,
        onError: async () => {
          handled = true;
          throw new Error("error listener boom");
        },
      });
      watchers.push(w);
      w.on("change", () => {
        throw new Error("change listener boom");
      });
      await w.start().flush();

      writeFileSync(join(dir, "a.txt"), "1");
      await waitFor(() => handled);
      await new Promise((r) => setImmediate(r)); // an unhandled rejection is reported before this

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe.runIf(process.platform === "darwin")('Watcher backend "kqueue" on macOS', () => {
  it("gives a closed watcher's open files back at close(), so one started at once on them stays on kqueue", () => {
    const dir = freshDir();
    for (let i = 0; i < 20; ++i) {
      writeFileSync(join(dir, `f${i}.txt`), "1");
    }
    // 64 files a process, half of them for every kqueue watcher: one watcher's 21 fit, two at once do not.
    const args = JSON.stringify({ mode: "watch-close-then-start", dir, backend: "kqueue" });
    const r = spawnSync("sh", ["-c", `ulimit -n 64 && exec "$0" "$1" "$2"`, process.execPath, CHILD_SCRIPT, args], {
      encoding: "utf8",
      timeout: 20_000,
    });

    expect(JSON.parse(r.stdout)).toEqual({ backend: "kqueue", codes: [] });
  });

  it.skipIf(process.getuid?.() === 0)(
    "reports ELIMIT when the tree needs more open files than the process may hold, after a folder it may not read",
    () => {
      const first = freshDir();
      const locked = join(first, "locked");
      mkdirSync(locked);
      const dir = freshDir();
      for (let i = 0; i < 200; ++i) {
        writeFileSync(join(dir, `f${i}.txt`), "1");
      }
      const run = (backend: string): string[] => {
        const args = JSON.stringify({ mode: "watch-error-codes", paths: [first, dir], backend });
        const r = spawnSync("sh", ["-c", `ulimit -n 64 && exec "$0" "$1" "$2"`, process.execPath, CHILD_SCRIPT, args], {
          encoding: "utf8",
        });
        return JSON.parse(r.stdout) as string[];
      };

      chmodSync(locked, 0o000);
      try {
        expect({ kqueue: run("kqueue"), poll: run("poll") }).toEqual({ kqueue: ["EBACKEND", "ELIMIT"], poll: [] });
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it("reports at the swap to polling a file within its timestamp tick that a write keeping its stat may have changed", () => {
    const dir = freshDir();
    const rewrite = Array.from({ length: 20 }, (_, i) => `a${i}.txt`);
    const args = JSON.stringify({ mode: "watch-limit-racy", dir, rewrite, past: 100 });
    const r = spawnSync("sh", ["-c", `ulimit -n 64 && exec "$0" "$1" "$2"`, process.execPath, CHILD_SCRIPT, args], {
      encoding: "utf8",
      timeout: 20_000,
    });

    // open.txt: its content cannot be told unchanged; closed.txt: its tick ended before the swap, so a write since is
    // a new mtime. Each premise first: the start read closed.txt within its tick, the poll read the rest within theirs.
    const out = JSON.parse(r.stdout);
    expect(out.inTick, "each read within its mtime's tick").toEqual({ closed: true, open: true });
    expect(out).toEqual({
      inTick: { closed: true, open: true },
      codes: ["ELIMIT"],
      backend: "poll",
      updated: [...rewrite, "open.txt"].sort(),
    });
  });

  it("swaps to polling with a rule change of a gitTracked watcher unread, then applies it, still reporting a tracked file it ignores", () => {
    const dir = freshDir();
    const args = JSON.stringify({ mode: "watch-limit-tracked", dir, past: 100 });
    const r = spawnSync("sh", ["-c", `ulimit -n 64 && exec "$0" "$1" "$2"`, process.execPath, CHILD_SCRIPT, args], {
      encoding: "utf8",
      timeout: 20_000,
    });

    expect({ status: r.status, ...JSON.parse(r.stdout || "{}") }).toEqual({
      status: 0, // no crash: the handover makes no core call while the core holds no backend
      codes: ["ELIMIT"],
      backend: "poll",
      xy: ["update x.txt"], // y.txt: untracked, ignored by the rule changed before the swap
    });
  });

  it("polls the whole tree once it needs more open files than the process may hold, giving them back", () => {
    const dir = freshDir();
    const names = Array.from({ length: 200 }, (_, i) => `f${i}.txt`);
    for (const name of names) {
      writeFileSync(join(dir, name), "1");
    }
    const small = freshDir();
    writeFileSync(join(small, "a.txt"), "1");
    // Every file written right after start(): those past the limit too, before the watcher swaps to polling.
    const args = JSON.stringify({
      mode: "watch-limit",
      dir,
      backend: "kqueue",
      first: names,
      second: "new.txt",
      small,
      countFds: true,
    });
    const r = spawnSync("sh", ["-c", `ulimit -n 64 && exec "$0" "$1" "$2"`, process.execPath, CHILD_SCRIPT, args], {
      encoding: "utf8",
      timeout: 20_000, // a flush that never resolves fails here, not at the suite's timeout
    });
    const { codes, backend, events, freeFds, again } = JSON.parse(r.stdout) as {
      codes: string[];
      backend: string;
      events: [string[], string[]];
      freeFds: [number, number];
      again: { codes: string[]; backend: string };
    };

    expect({ codes, backend, events: events.map((e) => e.sort()), again }).toEqual({
      codes: ["ELIMIT"],
      backend: "poll",
      events: [names.map((n) => `update ${n}`).sort(), ["create new.txt"]],
      again: { codes: [], backend: "kqueue" }, // a later watcher in the process gets the descriptors back
    });
    expect(freeFds[1]).toBeGreaterThanOrEqual(freeFds[0]);
  });
});

describe("watcher API surface", () => {
  it('resolves backend "default" and a name this OS cannot run to the platform\'s own', () => {
    const resolved = (["default", UNSUPPORTED_BACKEND, "poll", undefined] as const).map((backend) => {
      const w = new Watcher({ paths: TMP_DIR, ...(backend ? { backend } : {}) });
      watchers.push(w);
      return w.backend;
    });

    expect(resolved).toEqual([DEFAULT_BACKEND, DEFAULT_BACKEND, "poll", DEFAULT_BACKEND]);
  });

  describe.skipIf(DEFAULT_BACKEND === "poll")("FAST_FS_HASH_WATCH_BACKEND", () => {
    const saved = process.env.FAST_FS_HASH_WATCH_BACKEND;
    afterEach(() => {
      if (saved === undefined) {
        delete process.env.FAST_FS_HASH_WATCH_BACKEND;
      } else {
        process.env.FAST_FS_HASH_WATCH_BACKEND = saved;
      }
    });

    function made(backend?: WatchBackend): Watcher {
      const w = new Watcher({ paths: freshDir(), ...(backend ? { backend } : {}) });
      watchers.push(w);
      return w;
    }

    it("picks the backend of each watcher made while it is set, over the backend option, its case ignored", async () => {
      delete process.env.FAST_FS_HASH_WATCH_BACKEND;
      const before = made();
      process.env.FAST_FS_HASH_WATCH_BACKEND = "POLL";
      const started = made();
      await started.start().flush();
      const overDefault = made("default").backend;
      const overOwn = made(DEFAULT_BACKEND).backend;
      process.env.FAST_FS_HASH_WATCH_BACKEND = "default";
      const defaultOverPoll = made("poll").backend;
      process.env.FAST_FS_HASH_WATCH_BACKEND = DEFAULT_BACKEND;
      const ownOverPoll = made("poll").backend;

      expect({
        before: before.backend,
        started: started.backend,
        overDefault,
        overOwn,
        defaultOverPoll,
        ownOverPoll,
      }).toEqual({
        before: DEFAULT_BACKEND,
        started: "poll",
        overDefault: "poll",
        overOwn: "poll",
        defaultOverPoll: DEFAULT_BACKEND,
        ownOverPoll: DEFAULT_BACKEND,
      });
    });

    it("is ignored when it names no backend this OS runs", () => {
      const rows = [
        { value: "", option: "poll" },
        { value: "pol", option: "poll" },
        { value: UNSUPPORTED_BACKEND, option: "poll" },
        { value: " poll", option: undefined },
        { value: "poll ", option: undefined },
      ] as const;
      const resolved = rows.map((row) => {
        process.env.FAST_FS_HASH_WATCH_BACKEND = row.value;
        return made(row.option).backend;
      });

      expect(resolved).toEqual(["poll", "poll", "poll", DEFAULT_BACKEND, DEFAULT_BACKEND]);
    });
  });

  it.skipIf(DEFAULT_BACKEND === "poll")(
    "delivers a write through the platform's own backend, not by polling",
    async () => {
      const dir = freshDir();
      const batches = await startCollect({ paths: dir, debounceMs: 0, pollIntervalMs: 60_000, gitignore: false });
      const staging = freshDir();

      // Renamed in whole: a file seen between its creation and its write would be delivered as created, then updated.
      writeFileSync(join(staging, "a.txt"), "1");
      renameSync(join(staging, "a.txt"), join(dir, "a.txt"));
      // A poll every minute: the platform's backend delivers within the wait, polling would not.
      await waitFor(() => has(batches, join(dir, "a.txt"), "create"));

      expect({ events: seenIn(dir, batches), backend: watchers[watchers.length - 1].backend }).toEqual({
        events: ["create a.txt"],
        backend: DEFAULT_BACKEND,
      });
    },
  );

  it("stacks nested pause() calls, each lifted by one resume() and all by resume(true)", () => {
    const w = new Watcher({ paths: TMP_DIR });
    watchers.push(w);

    w.resume(); // nothing to lift
    w.pause();
    w.pause();
    w.resume();
    const afterOne = w.paused;
    w.resume();
    const afterTwo = w.paused;
    w.pause();
    w.pause();
    w.resume(true);

    expect({ afterOne, afterTwo, forced: w.paused }).toEqual({ afterOne: true, afterTwo: false, forced: false });
  });

  it("lets any watcher change its paths and its files, each getter reporting its own list", () => {
    const x = join(TMP_DIR, "x.txt");
    const y = join(TMP_DIR, "y.txt");
    const sub = join(TMP_DIR, "sub");
    const lists = (options: WatchOptions, change: (w: Watcher) => unknown) => {
      const w = new Watcher({ backend: "poll", ...options });
      watchers.push(w);
      change(w);
      return { paths: w.paths, files: w.files };
    };

    expect({
      treeGetsFiles: lists({ paths: TMP_DIR }, (w) => w.setFiles([x]).addFiles(y).removeFiles(x)),
      filesGetPaths: lists({ files: [x] }, (w) => w.setPaths(TMP_DIR).add(sub).remove(TMP_DIR)),
      bare: lists({}, () => {}),
      both: lists({ paths: TMP_DIR, files: [x] }, () => {}),
    }).toEqual({
      treeGetsFiles: { paths: [toComparablePath(TMP_DIR)], files: [toComparablePath(y)] },
      filesGetPaths: { paths: [toComparablePath(sub)], files: [toComparablePath(x)] },
      bare: { paths: [], files: [] },
      both: { paths: [toComparablePath(TMP_DIR)], files: [toComparablePath(x)] },
    });
  });

  it("WatchError carries a code and is an Error subclass", () => {
    const e = new WatchError("nope", "ELIMIT");
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(WatchError);
    expect(e.name).toBe("WatchError");
    expect(e.code).toBe("ELIMIT");
    expect(new WatchError("x").code).toBe("EBACKEND"); // default code
  });

  it("maxQueue bounds a blocked async-iterator and flags overflow", async () => {
    // Poll backend + generous spacing so each write is its own batch (FSEvents
    // would coalesce them), making the drop-past-maxQueue path deterministic.
    const dir = freshDir();
    const w = new Watcher({
      backend: "poll",
      pollIntervalMs: 15,
      debounceMs: 5,
      maxDebounceMs: 50,
      paths: dir,
      maxQueue: 1,
    });
    watchers.push(w);
    await w.start().flush();

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const collected: WatchBatch[] = [];
    let gated = false;
    const iterate = (async () => {
      for await (const b of w) {
        collected.push(b);
        if (!gated) {
          gated = true;
          await gate; // block after the first batch so the rest pile up in the bounded queue
        }
      }
    })();

    writeFileSync(join(dir, "f0.txt"), "0");
    await waitFor(() => collected.length === 1); // first batch consumed, consumer now gated

    for (let i = 1; i <= 6; i++) {
      writeFileSync(join(dir, `f${i}.txt`), String(i));
      await sleep(60); // >> poll+debounce → distinct batches; maxQueue:1 drops all but the last
    }
    release();
    await waitFor(() => collected.some((b) => b.overflow));
    void w.close();
    await iterate;

    expect(collected.some((b) => b.overflow)).toBe(true); // a drop surfaced as overflow
    expect(collected.length).toBeLessThanOrEqual(3); // first + <= maxQueue drained after the gate
  });
});
