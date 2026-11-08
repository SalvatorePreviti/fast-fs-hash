import { fork, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lutimesSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { WatchError, Watcher, watch } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpRoot } from "../_tmp-root";
import { DEFAULT_BACKEND, UNSUPPORTED_BACKEND, WATCH_BACKENDS } from "./_backends";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch");

/** Whether the test folder's volume ignores a name's case (macOS and Windows by default; not Linux, FreeBSD). */
const CASE_INSENSITIVE = (() => {
  mkdirSync(TMP_DIR, { recursive: true });
  const probe = join(TMP_DIR, "case-probe");
  writeFileSync(probe, "");
  return existsSync(join(TMP_DIR, "CASE-PROBE"));
})();

// Poll fast in tests so scans + debounce settle well within the timeout.
const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100 } as const;

let dirSeq = 0;
const watchers: Watcher[] = [];

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(watchers.splice(0).map((w) => w.close()));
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

/** Start a watcher (tracked for teardown) and collect its batches. */
async function startCollect(options: WatchOptions): Promise<WatchBatch[]> {
  const batches: WatchBatch[] = [];
  const w = new Watcher({ ...options, onChange: (b) => batches.push(b) });
  watchers.push(w);
  await w.start();
  return batches;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timeout waiting for condition");
    }
    await sleep(10);
  }
}

function has(batches: WatchBatch[], path: string, type?: string): boolean {
  const want = toPosix(path);
  return batches.some((b) => b.events.some((e) => e.path === want && (type === undefined || e.type === type)));
}

/** Every event delivered, in arrival order, as `type path` relative to `dir`, a folder's path ending in `/`. */
function seenIn(dir: string, batches: WatchBatch[]): string[] {
  return batches.flatMap((b) =>
    b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}${e.isDir ? "/" : ""}`)
  );
}

/** A WatchError's code; any other error (a listener's throw) by its message. */
function errorCode(e: Error): string {
  return e instanceof WatchError ? e.code : e.message;
}

const CHILD_SCRIPT = join(__dirname, "..", "_child-process-helper.mjs");

for (const backend of WATCH_BACKENDS) {
  const label = backend;
  const opts = (extra?: Partial<WatchOptions>): WatchOptions => ({ backend, ...FAST, ...extra });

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
      "reports a rename that only changes $name's case as the old name's delete and the new name's create",
      async (c) => {
        const dir = freshDir();
        if (c.file) {
          mkdirSync(join(dir, c.from));
          writeFileSync(join(dir, c.from, c.file), "1");
        } else {
          writeFileSync(join(dir, c.from), "1");
        }
        const batches = await startCollect(opts({ paths: dir }));
        const w = watchers[watchers.length - 1];

        renameSync(join(dir, c.from), join(dir, c.to));
        await w.flush();

        expect(seenIn(dir, batches).sort()).toEqual(c.expected);
      }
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
      const batches = await startCollect(opts({ paths: join(dir, c.from) }));

      renameSync(join(dir, c.from), join(dir, c.to));
      writeFileSync(join(dir, c.file), "22");
      await waitFor(() => seenIn(dir, batches).includes(c.seen));
      writeFileSync(join(dir, c.file), "333");
      await waitFor(() => seenIn(dir, batches).length === 2);

      expect(seenIn(dir, batches)).toEqual([c.seen, c.seen]);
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
        writeFileSync(join(dir, "foo.txt"), "333");
        await w.flush();

        expect(seenIn(dir, batches)).toEqual(["update Foo.txt", "update Foo.txt"]);
      }
    );

    it("watches a folder moved in over a folder of the same name", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "f.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["stage"] }));
      const w = watchers[watchers.length - 1];
      const seen = () => batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path)}`));

      mkdirSync(join(dir, "stage")); // the root's own change comes first, then the folder's removal
      writeFileSync(join(dir, "stage", "n.txt"), "1");
      rmSync(join(dir, "sub"), { recursive: true });
      renameSync(join(dir, "stage"), join(dir, "sub"));
      await w.flush();
      const moved = seen().sort();
      writeFileSync(join(dir, "sub", "n.txt"), "22");
      await w.flush();

      expect({ moved, after: seen().slice(moved.length) }).toEqual({
        moved: ["create sub/n.txt", "delete sub/f.txt"],
        after: ["update sub/n.txt"],
      });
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

    // Reference semantics for followSymlinks:false — POSIX gets this from lstat's
    // S_ISREG test. The Win32 scan only skipped reparse *directories*, so symlinked
    // files were watched there and nowhere else; both branches now skip them.
    it("does not report symlinked files when followSymlinks is false", async () => {
      const dir = freshDir();
      const target = join(dir, "target.txt");
      const link = join(dir, "link.txt");
      writeFileSync(target, "one");
      symlinkSync(target, link);

      const batches = await startCollect(opts({ paths: dir, followSymlinks: false }));

      writeFileSync(target, "one-two-three");
      await waitFor(() => has(batches, target, "update"));
      expect(has(batches, link)).toBe(false);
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
      symlinkSync(target, join(root, "L"));
      const batches = await startCollect(opts({ paths: root, followSymlinks: true }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`))
          .sort();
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
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(outer, e.path))}`)).sort()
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

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`)).sort()
      ).toEqual(["update L/b.log", "update M/a.log"]);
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

      expect({ saved, removed, recreated, written: await step() }).toEqual({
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
      }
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
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`)).sort()
      ).toEqual(["update r.txt", "update up/s.txt"]);
    });

    it("reports a folder replaced by a symlink to a file as its files deleted, nothing for the link", async () => {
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

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(root, e.path)}`))).toEqual([
        `delete ${join("d", "x.txt")}`,
      ]);
    });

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

        expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`)).sort()).toEqual(
          ["update alias/f.txt", "update k/sub/f.txt"]
        );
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
          ["update l1/f.txt", "update l2/f.txt"]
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
          ["update lnk/t/g.txt", "update real/u/f.txt"]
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
    it("ignores glob-matched paths", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "node_modules"), { recursive: true });

      const batches = await startCollect(opts({ paths: dir, ignore: ["**/node_modules/**"] }));

      writeFileSync(join(dir, "node_modules", "junk.js"), "junk");
      writeFileSync(join(dir, "kept.txt"), "kept");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(dir, "node_modules", "junk.js"))).toBe(false);
    });

    it("ignores a bare name anywhere in the tree", async () => {
      const dir = freshDir();
      const nested = join(dir, "sub", "node_modules");
      mkdirSync(nested, { recursive: true });

      const batches = await startCollect(opts({ paths: dir, ignore: ["node_modules"] }));

      writeFileSync(join(nested, "junk.js"), "junk");
      writeFileSync(join(dir, "kept.txt"), "kept");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(nested, "junk.js"))).toBe(false);
    });

    it("matches ignore globs against the outermost root covering a path, in either order of nested roots", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "gen"), { recursive: true });
      for (const paths of [
        [sub, dir],
        [dir, sub],
      ]) {
        const batches: WatchBatch[] = [];
        const w = new Watcher({ ...opts({ paths, ignore: ["sub/gen/**"] }), onChange: (b) => batches.push(b) });
        watchers.push(w);
        await w.start();
        const tag = basename(paths[0]);
        writeFileSync(join(sub, "gen", `out-${tag}.js`), "x");
        writeFileSync(join(sub, `kept-${tag}.txt`), "k");
        await w.flush();
        expect(has(batches, join(sub, `kept-${tag}.txt`), "create")).toBe(true);
        expect(has(batches, join(sub, "gen", `out-${tag}.js`))).toBe(false);
        await w.close();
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

    it("reports nothing under a root setPaths() adds inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(inner, "f.txt"), "1");
      writeFileSync(join(inner, "h.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.setPaths([dir, inner]);
      rmSync(join(inner, "f.txt"));
      writeFileSync(join(inner, "h.txt"), "22");
      writeFileSync(join(dir, "kept.txt"), "k");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "create kept.txt",
      ]);
    });

    it("reports nothing for a root inside a folder an ignore glob matches when that folder is removed and recreated", async () => {
      const dir = freshDir();
      const inner = join(dir, "build", "x");
      mkdirSync(inner, { recursive: true });
      const batches = await startCollect(opts({ paths: [dir, inner], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      rmSync(join(dir, "build"), { recursive: true });
      await w.flush();
      mkdirSync(inner, { recursive: true });
      writeFileSync(join(dir, "kept.txt"), "k");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "create kept.txt",
      ]);
    });

    it("matches a files-set member's ignore globs against its absolute path, whatever else is listed", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "k"), { recursive: true });
      mkdirSync(join(dir, "build"), { recursive: true });
      writeFileSync(join(dir, "k", "a.txt"), "1");
      writeFileSync(join(dir, "build", "out.js"), "1");
      // "*.txt" matches no absolute path, only a name relative to its folder.
      const batches = await startCollect(
        opts({ files: [join(dir, "k", "a.txt"), join(dir, "build", "out.js")], ignore: ["**/build", "*.txt"] })
      );

      writeFileSync(join(dir, "k", "a.txt"), "22");
      writeFileSync(join(dir, "build", "out.js"), "22");
      await watchers[watchers.length - 1].flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "update k/a.txt",
      ]);
    });

    it("reports nothing for a files-set member add() lists inside a folder an ignore glob matches", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "build"), { recursive: true });
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "build", "out.js"), "1");
      const batches = await startCollect(opts({ files: [join(dir, "a.txt")], ignore: ["**/build"] }));
      const w = watchers[watchers.length - 1];

      w.add(join(dir, "build", "out.js"));
      writeFileSync(join(dir, "a.txt"), "22");
      writeFileSync(join(dir, "build", "out.js"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "update a.txt",
      ]);
    });

    it("ignores RegExp-matched paths (filtered in JS)", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ignore: [/\.log$/] }));

      writeFileSync(join(dir, "debug.log"), "log");
      writeFileSync(join(dir, "keep.txt"), "keep");

      await waitFor(() => has(batches, join(dir, "keep.txt"), "create"));
      expect(has(batches, join(dir, "debug.log"))).toBe(false);
    });
  });

  describe(`Watcher [${label}] — root presence`, () => {
    /** Each flush()'s events since the last call, `type path` relative to `base`, sorted. */
    const stepper = (batches: WatchBatch[], base: string) => {
      let seen = 0;
      return (): string[] => {
        const out = batches
          .slice(seen)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(base, e.path))}`));
        seen = batches.length;
        return out.sort();
      };
    };

    it.each([
      { directories: true, folder: ["delete p/root"], back: ["create p/root"] },
      { directories: false, folder: [], back: [] },
    ])(
      "reports a root removed with its parent, and watches it again once recreated (directories: $directories)",
      async (c) => {
        const base = freshDir();
        const root = join(base, "p", "root");
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: root, directories: c.directories }));
        const w = watchers[watchers.length - 1];
        const step = stepper(batches, base);

        rmSync(join(base, "p"), { recursive: true });
        await w.flush();
        const removed = step();
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, "b.txt"), "1");
        await w.flush();
        const recreated = step();
        writeFileSync(join(root, "b.txt"), "22");
        await w.flush();

        expect({ removed, recreated, written: step() }).toEqual({
          removed: [...c.folder, "delete p/root/a.txt"],
          recreated: [...c.back, "create p/root/b.txt"],
          written: ["update p/root/b.txt"],
        });
      }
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
        const toFile = seenIn(base, batches);
        rmSync(root);
        mkdirSync(root);
        writeFileSync(join(root, "b.txt"), "1");
        await w.flush();
        const toFolder = seenIn(base, batches).slice(toFile.length);
        await w.flush();

        expect({
          toFile: [...toFile].sort(),
          toFileRoot: aboutRoot(toFile),
          toFolder: [...toFolder].sort(),
          toFolderRoot: aboutRoot(toFolder),
          after: seenIn(base, batches).slice(toFile.length + toFolder.length),
        }).toEqual({ ...expected, after: [] });
      }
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

    it.skipIf(process.platform === "win32").each(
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
      ].flatMap((c) => [
        { ...c, mode: "paths" },
        { ...c, mode: "files" },
      ])
    )(
      "keeps reporting the writes in a $mode watcher whose folder's real path moved while its path reaches it: $name",
      async (c) => {
        const base = freshDir();
        c.setup(base);
        const root = join(base, c.root);
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(
          opts(c.mode === "files" ? { files: [join(root, "a.txt")] } : { paths: [root] })
        );
        const w = watchers[watchers.length - 1];

        c.move(base);
        await w.flush();
        await w.flush();
        const moved = seenIn(root, batches.splice(0));
        writeFileSync(join(root, "a.txt"), "22");
        writeFileSync(join(root, "new.txt"), "1");
        await w.flush();

        expect({ moved, written: seenIn(root, batches).sort() }).toEqual({
          moved: [],
          written: c.mode === "files" ? ["update a.txt"] : ["create new.txt", "update a.txt"],
        });
      }
    );

    it.skipIf(process.platform === "win32").each([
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
    ])(
      "delivers the writes in a root whose own folder was renamed, its path still reaching it, without a flush(): $name",
      async (c) => {
        const base = freshDir();
        c.setup(base);
        const root = join(base, "P");
        writeFileSync(join(root, "a.txt"), "1");
        const batches = await startCollect(opts({ paths: [root] }));

        c.move(base);
        writeFileSync(join(root, "a.txt"), "22");
        await waitFor(() => has(batches, join(root, "a.txt"), "update"));
        writeFileSync(join(root, "new.txt"), "1");
        await waitFor(() => has(batches, join(root, "new.txt"), "create"));

        expect(seenIn(root, batches)).toEqual(["update a.txt", "create new.txt"]);
      }
    );

    it.skipIf(process.platform === "win32").each([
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
          opts({ paths: c.paths.map((p) => join(base, p)), followSymlinks: c.followSymlinks, directories: true })
        );
        const w = watchers[watchers.length - 1];

        lutimesSync(link, new Date(), new Date());
        await w.flush();
        const touched = seenIn(base, batches);
        symlinkSync(join(base, "t2"), `${link}.tmp`);
        renameSync(`${link}.tmp`, link);
        await w.flush();
        await w.flush();
        const repointed = seenIn(base, batches).slice(touched.length);
        rmSync(link);
        symlinkSync(join(base, "t1"), link);
        await w.flush();
        await w.flush();

        expect({
          touched,
          repointed: repointed.sort(),
          relinked: seenIn(base, batches)
            .slice(touched.length + repointed.length)
            .sort(),
        }).toEqual({
          touched: [],
          repointed: ["create outer/L/t2.txt", "delete outer/L/t1.txt"],
          relinked: ["create outer/L/t1.txt", "delete outer/L/t2.txt"],
        });
      }
    );

    it.skipIf(process.platform === "win32").each([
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
        return seenIn(base, batches.splice(0)).sort();
      };

      expect({ away: await repoint(c.target), back: await repoint("t1") }).toEqual({ away: c.away, back: c.back });
    });

    it.skipIf(process.platform === "win32")(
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
      }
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
      await waitFor(() => has(batches, join(a, "x", "link", "f.txt"), "delete")); // the backend saw it, flush() not asked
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

    // Windows reads a symlink root's own attributes, never its target's (plan: a file id per root).
    it.skipIf(process.platform === "win32")("watches a symlink root to a file as the file it points at", async () => {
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
        opts({ files: [join(dir, "m.txt"), member, memberFolder], directories: true })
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

    it("watches a listed member that is a symlink to a file elsewhere, as a symlink root is", async () => {
      const dir = freshDir();
      const member = join(dir, "m", "link");
      const target = join(dir, "t");
      mkdirSync(join(dir, "m"));
      mkdirSync(target);
      writeFileSync(join(target, "f.txt"), "1");
      writeFileSync(join(target, "g.txt"), "1");
      symlinkSync(join(target, "f.txt"), member);
      const batches = await startCollect(opts({ files: [member] }));
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`));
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
    });

    it("reports writes behind a member symlink to a file elsewhere once add() lists it", async () => {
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

      w.add(member);
      writeFileSync(join(dir, "t", "f.txt"), "22");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`))).toEqual([
        "update m/link",
      ]);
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
        })
      );
      const w = watchers[watchers.length - 1];
      const step = () => batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${e.path}`));

      renameSync(join(dir, "x"), join(dir, "away"));
      renameSync(join(dir, "away"), join(dir, "x"));
      await w.flush();
      const moved = step();
      rmSync(join(r, "b"));
      await w.flush();

      expect({ moved, removed: step() }).toEqual({ moved: [], removed: [`delete ${toPosix(join(r, "b"))}`] });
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
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)} ${e.isDir}`))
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
      const toFile = seenIn(dir, batches);
      rmSync(join(dir, "m"));
      mkdirSync(join(dir, "m"));
      await w.flush();

      expect({ toFile, toFolder: seenIn(dir, batches).slice(toFile.length) }).toEqual({
        toFile: ["delete m/", "create m"],
        toFolder: ["delete m", "create m/"],
      });
    });

    it("reports a member folder and the member add() listed inside it deleted when the folder goes (directories: true)", async () => {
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

      w.add(join(folder, "x.txt"));
      writeFileSync(join(folder, "x.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update d/x.txt false"],
        removed: ["delete d true", "delete d/x.txt false"],
      });
    });

    it.each([
      ["add() lists it", false],
      ["remove() then add() list it again", true],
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
        w.remove(folder);
      }
      w.add(folder);
      rmSync(folder, { recursive: true });
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`)).sort()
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
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
      ).toEqual(["delete L true"]);
    });

    it("keeps watching a member inside a folder remove() drops from the set (directories: true)", async () => {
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

      w.add(join(folder, "x.txt"));
      w.remove(folder);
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

    it("reports only a member folder deleted once remove() drops the last member inside it (directories: true)", async () => {
      const dir = freshDir();
      const folder = join(dir, "d");
      mkdirSync(folder);
      writeFileSync(join(folder, "x.txt"), "1");
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(
        opts({ files: [folder, join(folder, "x.txt"), join(dir, "f.txt")], directories: true })
      );
      const w = watchers[watchers.length - 1];
      const step = async () => {
        await w.flush();
        return batches
          .splice(0)
          .flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
          .sort();
      };

      w.remove(join(folder, "x.txt"));
      writeFileSync(join(folder, "x.txt"), "22");
      writeFileSync(join(dir, "f.txt"), "22");
      const written = await step();
      rmSync(folder, { recursive: true });

      expect({ written, removed: await step() }).toEqual({
        written: ["update f.txt false"],
        removed: ["delete d true"],
      });
    });

    it("reports a member symlink to a folder deleted once remove() drops the last member behind it (directories: true)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      mkdirSync(join(dir, "t"));
      writeFileSync(join(dir, "t", "x.txt"), "1");
      symlinkSync(join(dir, "t"), link);
      writeFileSync(join(dir, "f.txt"), "1");
      const batches = await startCollect(
        opts({ files: [link, join(link, "x.txt"), join(dir, "f.txt")], directories: true })
      );
      const w = watchers[watchers.length - 1];
      await w.flush();
      batches.splice(0);

      w.remove(join(link, "x.txt"));
      rmSync(link);
      await w.flush();

      expect(
        batches.flatMap((b) => b.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))} ${e.isDir}`))
      ).toEqual(["delete L true"]);
    });

    it("reports nothing for a dangling member link remove() dropped once its target appears (followSymlinks)", async () => {
      const dir = freshDir();
      const link = join(dir, "L");
      symlinkSync(join(dir, "t.txt"), link);
      writeFileSync(join(dir, "m.txt"), "1");
      const batches = await startCollect(opts({ files: [link, join(dir, "m.txt")], followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      w.remove(link);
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

    it("add() extends the watched set", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a] }));
      const w = watchers[watchers.length - 1];

      w.add(b);
      writeFileSync(b, "b-changed-longer");

      await waitFor(() => has(batches, b, "update"));
      expect(has(batches, b, "update")).toBe(true);
    });

    // Roots are watched shallowly in files mode, so an ancestor root does NOT
    // cover a member nested below it. Collapsing `<dir>/a/b` into `<dir>` would
    // silently stop watching `deep.txt` on every backend whose subscription is
    // not inherently recursive (inotify / kqueue / win32).
    it("watches members at every depth, not just the shallowest root", async () => {
      const dir = freshDir();
      const nested = join(dir, "a", "b");
      mkdirSync(nested, { recursive: true });
      const top = join(dir, "top.txt");
      const deep = join(nested, "deep.txt");
      writeFileSync(top, "t");
      writeFileSync(deep, "d");

      const batches = await startCollect(opts({ files: [top, deep] }));
      const w = watchers[watchers.length - 1];
      // Both parent directories are roots; neither is absorbed by the other.
      expect(w.paths).toEqual([toPosix(dir), toPosix(nested)].sort());

      writeFileSync(top, "top-changed-longer");
      writeFileSync(deep, "deep-changed-longer");

      await waitFor(() => has(batches, deep, "update") && has(batches, top, "update"));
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
  });

  describe(`Watcher [${label}] — lifecycle`, () => {
    it("close() is idempotent", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      await w.start();
      await w.close();
      await w.close();
      expect(w.closed).toBe(true);
      expect(w.watching).toBe(false);
    });

    // Call the dispose symbols directly — the `using`/`await using` *syntax* is
    // a runtime SyntaxError on Node 22 (only works when transpiled), but the
    // Symbol.dispose/asyncDispose methods are what the feature actually exposes.
    it("disposes via Symbol.asyncDispose", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      await w.start();
      expect(w.watching).toBe(true);
      await w[Symbol.asyncDispose]();
      expect(w.closed).toBe(true);
    });

    it("disposes via Symbol.dispose (sync best-effort)", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      await w.start();
      w[Symbol.dispose]();
      expect(w.closed).toBe(true);
    });

    it("ref()/unref() are chainable and safe before and after start", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir, ref: true }));
      watchers.push(w);
      expect(w.unref()).toBe(w); // before start: state only
      await w.start();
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

    it("coalesces repeated writes to one file within the debounce window", async () => {
      const dir = freshDir();
      const file = join(dir, "hot.txt");
      writeFileSync(file, "0");
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));
      const w = watchers[watchers.length - 1];

      // Spread writes across the window (< debounceMs apart) so the timer re-arms.
      for (let i = 1; i <= 4; i++) {
        writeFileSync(file, "x".repeat(i + 3));
        await sleep(8);
      }

      await waitFor(() => has(batches, file, "update"));
      await w.flush();
      // Cross-scan events for one path collapse to a single coalesced update.
      const count = batches.reduce((n, b) => n + b.events.filter((e) => e.path === toPosix(file)).length, 0);
      expect(count).toBeLessThanOrEqual(2);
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
    it("remove() drops a member from the set", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "a");
      writeFileSync(b, "b");

      const batches = await startCollect(opts({ files: [a, b] }));
      const w = watchers[watchers.length - 1];

      w.remove(b);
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
      await w.start();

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
      expect(has(batches, transient)).toBe(false);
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
      const batches = await startCollect(
        opts({ paths: dir, leading: true, debounceMs: 250, maxDebounceMs: 500, pollIntervalMs: 15 })
      );

      const file = join(dir, "lead.txt");
      const t0 = Date.now();
      writeFileSync(file, "1");

      await waitFor(() => has(batches, file, "create"));
      expect(Date.now() - t0).toBeLessThan(200); // < debounceMs thanks to the leading flush
    });
  });

  describe(`Watcher [${label}] — ignore (prefix & combined)`, () => {
    it("ignores a plain path-prefix and its subtree", async () => {
      const dir = freshDir();
      const ignored = join(dir, "ignored");
      mkdirSync(ignored, { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: [ignored] }));

      writeFileSync(join(ignored, "a.txt"), "a");
      writeFileSync(join(dir, "kept.txt"), "k");

      await waitFor(() => has(batches, join(dir, "kept.txt"), "create"));
      expect(has(batches, join(ignored, "a.txt"))).toBe(false);
    });

    it("reports nothing for a root listed inside an ignored path, even when it is removed and recreated", async () => {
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

    it("applies path-prefix, glob and RegExp rules together", async () => {
      const dir = freshDir();
      const pdir = join(dir, "pfx");
      mkdirSync(pdir, { recursive: true });
      const batches = await startCollect(opts({ paths: dir, ignore: [pdir, "**/*.tmp", /\.log$/] }));

      writeFileSync(join(pdir, "x.txt"), "x"); // prefix-ignored
      writeFileSync(join(dir, "y.tmp"), "y"); // glob-ignored
      writeFileSync(join(dir, "z.log"), "z"); // regexp-ignored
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
      w.close();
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
      await w.start();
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
        })
      );
      watchers.push(w);
      await w.start();

      writeFileSync(join(dir, "boom.txt"), "1");
      await waitFor(() => errors.length > 0);
      expect(errors[0].message).toBe("listener boom");
    });

    it("files getter is null in tree mode; paths reflects the root", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start();
      expect(w.files).toBeNull();
      expect(w.paths).toEqual([toPosix(dir)]);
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

    it("watches a subfolder renamed within the root (followSymlinks)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "a.txt"), "1");
      const batches = await startCollect(opts({ paths: dir, followSymlinks: true }));
      const w = watchers[watchers.length - 1];

      renameSync(join(dir, "sub"), join(dir, "moved"));
      await w.flush();
      writeFileSync(join(dir, "moved", "a.txt"), "22");
      await w.flush();

      expect(has(batches, join(dir, "moved", "a.txt"), "update")).toBe(true);
    });

    it.skipIf(process.platform === "win32")("watches a tree once through a symlink cycle (followSymlinks)", () => {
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
      await w.start();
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
          await w.start();
          await w.flush();
          // Only the backends holding a handle per folder fail on it; the others list nothing in it either way.
          const perFolder = w.backend === "inotify" || w.backend === "kqueue";
          expect(codes).toEqual(perFolder ? ["EBACKEND"] : []);
        } finally {
          chmodSync(locked, 0o755);
        }
      }
    );
  });

  describe(`Watcher [${label}] — modern API (watch/once/iteration)`, () => {
    it("watch() constructs and starts in one call", async () => {
      const dir = freshDir();
      const batches: WatchBatch[] = [];
      const w = watch(opts({ paths: dir, onChange: (b) => batches.push(b) }));
      watchers.push(w);
      expect(w.watching).toBe(true);

      writeFileSync(join(dir, "w.txt"), "1");
      await waitFor(() => batches.length > 0);
      expect(has(batches, join(dir, "w.txt"), "create")).toBe(true);
    });

    it("once('change') resolves with the next batch", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start();

      const next = w.once("change");
      writeFileSync(join(dir, "o.txt"), "1");
      const batch = await next;
      expect(batch.events.some((e) => e.type === "create")).toBe(true);
    });

    it("once() rejects if the watcher closes first", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start();

      const next = w.once("change");
      await w.close();
      await expect(next).rejects.toThrow(/closed/i);
    });

    it("async-iterates change batches", async () => {
      const dir = freshDir();
      const w = new Watcher(opts({ paths: dir }));
      watchers.push(w);
      await w.start();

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
      await w.start();

      let ended = false;
      const loop = (async () => {
        for await (const _b of w) {
          // drain until close
        }
        ended = true;
      })();

      await w.close();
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
        const replaced = seenIn(dir, batches);
        writeFileSync(join(dir, "m"), "file2");
        await w.flush();

        expect({
          replaced: [...replaced].sort(),
          aboutM: replaced.filter((e) => / m\/?$/.test(e)),
          written: seenIn(dir, batches).slice(replaced.length),
        }).toEqual({
          replaced: directories
            ? ["create m", "create s.txt", "delete m/", "delete m/a.txt"]
            : ["create m", "create s.txt", "delete m/a.txt"],
          aboutM: directories ? ["delete m/", "create m"] : ["create m"],
          written: ["update m"],
        });
      }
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
        const replaced = seenIn(dir, batches);
        writeFileSync(join(dir, "m", "a.txt"), "22");
        await w.flush();

        expect({
          replaced: [...replaced].sort(),
          aboutM: replaced.filter((e) => / m\/?$/.test(e)),
          written: seenIn(dir, batches).slice(replaced.length),
        }).toEqual({
          replaced: directories
            ? ["create m/", "create m/a.txt", "create s.txt", "delete m"]
            : ["create m/a.txt", "create s.txt", "delete m"],
          aboutM: directories ? ["delete m", "create m/"] : ["delete m"],
          written: ["update m/a.txt"],
        });
      }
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

      expect(seenIn(dir, batches).sort()).toEqual(["create m/b.txt", "delete m/a.txt"]);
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
        })
      );
      watchers.push(w);
      await w.start();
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
        })
      );
      watchers.push(w);
      await w.start();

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
      await w.start();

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
          })
        );
        watchers.push(w);
        await w.start();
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
      await w.start();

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
  it("files-mode across sibling trees derives per-parent roots, never a shallow common ancestor", () => {
    const dir = freshDir();
    const subA = join(dir, "sub-a");
    const subB = join(dir, "sub-b");
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    const a = join(subA, "x.txt");
    const b = join(subB, "y.txt");
    writeFileSync(a, "1");
    writeFileSync(b, "1");

    const w = new Watcher({ files: [a, b] });
    watchers.push(w);

    // Roots are the two distinct parent dirs — NOT their common ancestor `dir`
    // (the old behavior, which for cross-tree files escalated all the way to "/").
    expect(w.paths).not.toContain("/");
    expect([...w.paths].sort()).toEqual([toPosix(subA), toPosix(subB)].sort());
  });

  it("keeps a nested member's dir as its own root instead of collapsing it", () => {
    const dir = freshDir();
    const nested = join(dir, "nested");
    mkdirSync(nested, { recursive: true });
    const top = join(dir, "top.txt");
    const deep = join(nested, "deep.txt");
    writeFileSync(top, "1");
    writeFileSync(deep, "1");

    const w = new Watcher({ files: [top, deep] });
    watchers.push(w);

    // `dir` does NOT cover `dir/nested`: files-mode roots are watched shallowly,
    // so collapsing would drop `deep.txt` on every backend whose subscription is
    // not inherently recursive. Both parent dirs stay roots.
    expect([...w.paths].sort()).toEqual([toPosix(dir), toPosix(nested)].sort());
  });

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
    await w.start();
    const signal = await startCollect({ ...FAST, paths: dir }); // unheld: its delivery says the OS reported it

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => calls === 1); // first onChange is now in flight, awaiting the gate
    writeFileSync(join(dir, "b.txt"), "1"); // buffered while delivering
    await waitFor(() => has(signal, join(dir, "b.txt")));

    w.close(); // close while the async onChange is still pending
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
      w.close(); // deferred close races the in-flight scan → backend handle teardown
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
        w.close();
        closed = true;
      },
    });
    watchers.push(w);
    await w.start();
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
    await w.start();

    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown): void => {
      uncaught.push(e);
    };
    process.on("uncaughtException", onUncaught);
    try {
      writeFileSync(join(dir, "a.txt"), "1");
      await waitFor(() => called); // onChange is now awaiting the gate
      w.close();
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
    await w.start();

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => called);
    w.close();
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
      await w.start();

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
    }
  );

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

  it("keeps the mode a watcher was created with: a call for the other mode throws and changes nothing", () => {
    const x = join(TMP_DIR, "x.txt");
    const make = (options: WatchOptions): Watcher => {
      const w = new Watcher(options);
      watchers.push(w);
      return w;
    };
    const attempt = (w: Watcher, call: (w: Watcher) => unknown) => {
      let thrown = "";
      try {
        call(w);
      } catch (e) {
        thrown = (e as Error).message;
      }
      return { thrown, paths: w.paths, files: w.files };
    };
    const tree = make({ paths: TMP_DIR });
    const bare = make({});
    const files = make({ files: [x] });
    const empty = make({ files: [] });
    const cleared = make({ files: [x] });

    expect({
      treeSetFiles: attempt(tree, (w) => w.setFiles([x])),
      treeSetFilesNull: attempt(tree, (w) => w.setFiles(null)),
      bareSetFiles: attempt(bare, (w) => w.setFiles([x])),
      filesSetPaths: attempt(files, (w) => w.setPaths(TMP_DIR)),
      emptySetPaths: attempt(empty, (w) => w.setPaths(TMP_DIR)),
      filesSetFilesNull: attempt(cleared, (w) => w.setFiles(null)),
    }).toEqual({
      treeSetFiles: { thrown: "setFiles() needs a watcher created with `files`", paths: [TMP_DIR], files: null },
      treeSetFilesNull: { thrown: "setFiles() needs a watcher created with `files`", paths: [TMP_DIR], files: null },
      bareSetFiles: { thrown: "setFiles() needs a watcher created with `files`", paths: [], files: null },
      filesSetPaths: { thrown: "setPaths() needs a watcher created without `files`", paths: [TMP_DIR], files: [x] },
      emptySetPaths: { thrown: "setPaths() needs a watcher created without `files`", paths: [], files: [] },
      filesSetFilesNull: { thrown: "", paths: [], files: [] },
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

  it("ignore accepts a predicate function that filters delivered events", async () => {
    const dir = freshDir();
    const batches = await startCollect({
      ...FAST,
      paths: dir,
      ignore: [(path) => path.endsWith(".secret")],
    });

    writeFileSync(join(dir, "keep.txt"), "k");
    writeFileSync(join(dir, "hide.secret"), "s");

    await waitFor(() => has(batches, join(dir, "keep.txt"), "create"));
    await watchers[watchers.length - 1].flush();
    expect(has(batches, join(dir, "hide.secret"))).toBe(false);
  });

  it("passes an ignore predicate each path's isDir, keeping the other events of the batch as they were", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "old.txt"), "1");
    const batches = await startCollect({
      ...FAST,
      debounceMs: 60_000,
      maxDebounceMs: 60_000,
      paths: dir,
      directories: true,
      ignore: [(path, isDir) => isDir && basename(path).startsWith("skip")],
    });
    const w = watchers[watchers.length - 1];

    mkdirSync(join(dir, "skip1"));
    writeFileSync(join(dir, "a.txt"), "1");
    mkdirSync(join(dir, "skip2"));
    rmSync(join(dir, "old.txt"));
    mkdirSync(join(dir, "keep"));
    mkdirSync(join(dir, "skip3"));
    writeFileSync(join(dir, "skip.txt"), "1");
    await w.flush();

    const seen = batches.flatMap((b) => b.events.map((e) => `${e.type} ${basename(e.path)} ${e.isDir}`)).sort();
    expect(seen).toEqual(["create a.txt false", "create keep true", "create skip.txt false", "delete old.txt false"]);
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
    await w.start();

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
    w.close();
    await iterate;

    expect(collected.some((b) => b.overflow)).toBe(true); // a drop surfaced as overflow
    expect(collected.length).toBeLessThanOrEqual(3); // first + <= maxQueue drained after the gate
  });
});
