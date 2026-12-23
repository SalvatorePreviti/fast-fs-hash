import { execFileSync, fork } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Worker } from "node:worker_threads";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { binding } from "../../../packages/fast-fs-hash/src/core/init-native";
import { watcherInboxedPaths, watcherPendingPaths } from "../../../packages/fast-fs-hash/src/watch/Watcher";
import { manyFiles } from "../_shared-tree";
import { tmpRoot } from "../_tmp-root";
import { DEFAULT_BACKEND, WATCH_BACKENDS } from "./_backends";
import { renameSync } from "./_fs-steps";
import { foldLoadSplits } from "./_load-splits";
import { waitFor } from "./_wait-for";

const TMP_DIR = tmpRoot("watch-flush");
// A debounce no test outlives: whatever these tests see came through flush(), not the timer.
// No rule hides a fixture's file: outside a work tree gitignore still skips node_modules.
const HELD = { pollIntervalMs: 15, debounceMs: 60_000, maxDebounceMs: 60_000, gitignore: false } as const;
const CHILD_SCRIPT = join(__dirname, "..", "_child-process-helper.mjs");
const WORKER_SCRIPT = join(__dirname, "..", "_worker-thread-helper.mjs");
const FSEVENTS = process.platform === "darwin";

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

async function started(options: WatchOptions): Promise<{ w: Watcher; batches: WatchBatch[] }> {
  const batches: WatchBatch[] = [];
  const w = new Watcher({ onChange: (b) => batches.push(b), ...options });
  watchers.push(w);
  await w.start().flush();
  return { w, batches };
}

const names = (batches: readonly WatchBatch[]): string[] =>
  batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(e.path.lastIndexOf("/") + 1)}`));

const COOKIE_BASE = join(tmpdir(), "fast-fs-hash-barrier");

/** This process's barrier directories (FSEvents), `<pid>-<suffix>`. */
const ownCookieDirs = (): string[] => readdirSync(COOKIE_BASE).filter((n) => n.startsWith(`${process.pid}-`));

/** The barrier directory of the watcher this process started last. */
function newestCookieDir(): string {
  const dirs = ownCookieDirs().map((n) => join(COOKIE_BASE, n));
  return dirs.reduce((a, b) => (statSync(b).birthtimeMs > statSync(a).birthtimeMs ? b : a));
}

/** Its cookies land where no stream reports them, as when fseventsd stops delivering: in a folder of the barrier
 *  base, which every watcher drops as another's, so even a stream built after a stall, reading them through the
 *  link, reports none. */
function holdCookies(cookies: string): void {
  renameSync(cookies, `${cookies}-held`);
  mkdirSync(`${cookies}-unreported`);
  symlinkSync(`${cookies}-unreported`, cookies);
}

function releaseCookies(cookies: string): void {
  rmSync(cookies);
  rmSync(`${cookies}-unreported`, { recursive: true });
  renameSync(`${cookies}-held`, cookies);
}

for (const backend of WATCH_BACKENDS) {
  const label = backend;
  const opts = (extra?: Partial<WatchOptions>): WatchOptions => ({ backend, ...HELD, ...extra });

  describe(`Watcher.flush() [${label}]`, () => {
    it("delivers a change written just before it, in one batch, before resolving", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "1");
      await w.flush();

      expect(batches.length).toBe(1);
      expect(names(batches).sort()).toEqual(["create a.txt", "create b.txt"]);
    });

    it("resolves without calling the listener when nothing changed", async () => {
      const { w, batches } = await started(opts({ paths: freshDir() }));

      await w.flush();

      expect(batches).toEqual([]);
    });

    it("delivers through a pause and leaves the watcher paused", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      w.pause();
      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();

      expect(names(batches)).toEqual(["create a.txt"]);
      expect(batches[0].overflow).toBe(false);
      expect(w.paused).toBe(true);
    });

    it("never reports a file created and deleted while paused", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      w.pause();
      writeFileSync(join(dir, "tmp.txt"), "1");
      rmSync(join(dir, "tmp.txt"));
      writeFileSync(join(dir, "keep.txt"), "1");
      await w.flush();

      expect(names(batches)).toEqual(["create keep.txt"]);
    });

    it("waits for an async listener in flight and for the batch queued behind it", async () => {
      const dir = freshDir();
      const log: string[] = [];
      let releaseFirst!: () => void;
      const w = (
        await started(
          opts({
            paths: dir,
            onChange: async (b) => {
              const name = names([b]).join();
              log.push(`start ${name}`);
              if (name === "create a.txt") {
                await new Promise<void>((r) => (releaseFirst = r));
              }
              await new Promise((r) => setImmediate(r));
              log.push(`end ${name}`);
            },
          }),
        )
      ).w;

      // Renamed in whole: a file seen between its creation and its write would be delivered as created, then updated.
      const staged = join(freshDir(), "a.txt");
      writeFileSync(staged, "1");
      renameSync(staged, join(dir, "a.txt"));
      const first = w.flush();
      await waitUntil(() => log.length === 1);
      writeFileSync(join(dir, "b.txt"), "1");
      const second = w.flush().then(() => log.push("flushed"));
      await held(w, join(dir, "b.txt")); // behind the listener
      releaseFirst();
      await Promise.all([first, second]);

      expect(log).toEqual([
        "start create a.txt",
        "end create a.txt",
        "start create b.txt",
        "end create b.txt",
        "flushed",
      ]);
    });

    it("each of several concurrent calls resolves with the changes before it delivered", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      const first = w.flush().then(() => names(batches));
      writeFileSync(join(dir, "b.txt"), "1");
      const second = w.flush().then(() => names(batches));

      expect(await first).toContain("create a.txt");
      // A scan may catch b between its create and its write: an update then follows.
      expect(await second).toEqual(expect.arrayContaining(["create a.txt", "create b.txt"]));
    });

    it("resolves at once on a watcher not started, and after close()", async () => {
      const w = new Watcher(opts({ paths: freshDir() }));
      watchers.push(w);

      await w.flush();
      void w.close();
      await w.flush();

      expect(w.watching).toBe(false);
    });

    it("resolves when the watcher closes while it waits, delivering nothing after", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      const flushed = w.flush();
      void w.close();
      await flushed;

      expect(batches).toEqual([]);
    });

    it("resolves when a listener throws, the error going to onError", async () => {
      const dir = freshDir();
      const errors: unknown[] = [];
      const w = (
        await started(
          opts({
            paths: dir,
            onChange: () => {
              throw new Error("boom");
            },
            onError: (e) => errors.push(e),
          }),
        )
      ).w;

      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();

      expect(errors.map((e) => (e as Error).message)).toEqual(["boom"]);
    });

    it("is not held by a leading-edge debounce window", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir, leading: true }));
      const staging = freshDir();

      // Renamed in whole: a file seen between its creation and its write would be delivered as created, then updated.
      writeFileSync(join(staging, "a.txt"), "1");
      renameSync(join(staging, "a.txt"), join(dir, "a.txt"));
      await w.flush();
      writeFileSync(join(staging, "b.txt"), "1");
      renameSync(join(staging, "b.txt"), join(dir, "b.txt"));
      await w.flush();

      expect(names(batches)).toEqual(["create a.txt", "create b.txt"]);
    });

    it("with leading, delivers a burst's first change at once and holds the rest as one batch", async () => {
      const dir = freshDir();
      const { w, batches } = await started({
        ...opts({ paths: dir, leading: true }),
        debounceMs: 60_000,
        maxDebounceMs: 60_000,
      });
      const staging = freshDir();
      const add = (name: string): void => {
        writeFileSync(join(staging, name), "1");
        renameSync(join(staging, name), join(dir, name));
      };

      add("a.txt");
      await waitUntil(() => batches.length === 1);
      add("b.txt");
      add("c.txt");
      await held(w, join(dir, "b.txt"));
      await held(w, join(dir, "c.txt"));
      const beforeFlush = batches.map((b) => names([b]).sort());
      await w.flush();

      expect([beforeFlush, batches.map((b) => names([b]).sort())]).toEqual([
        [["create a.txt"]],
        [["create a.txt"], ["create b.txt", "create c.txt"]],
      ]);
    });

    it("delivers a write made before setPaths() widened the roots", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      w.setPaths([dir, freshDir()]);
      await w.flush();

      expect(names(batches)).toEqual(["create a.txt"]);
    });

    it("delivers a member's write made before addFiles() of another member", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "1");
      writeFileSync(b, "1");
      const { w, batches } = await started(opts({ files: [a] }));

      writeFileSync(a, "22");
      w.addFiles(b);
      await w.flush();

      expect(names(batches)).toEqual(["update a.txt"]);
    });

    it.each([
      ["a root to its parent", (dir: string) => [dir]],
      ["a root to its parent beside it", (dir: string, sub: string) => [dir, sub]],
    ])("delivers a write still watched after the targets move from %s", async (_name, targets) => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      const x = join(sub, "x.txt");
      mkdirSync(sub);
      writeFileSync(x, "1");
      const { w, batches } = await started(opts({ paths: sub }));

      writeFileSync(x, "22");
      w.setPaths(targets(dir, sub));
      await w.flush();

      expect(names(batches)).toEqual(["update x.txt"]);
    });

    it("never runs a leading-edge onChange inside the flush() or setPaths() call", async () => {
      const dir = freshDir();
      let inCall = false;
      const calledInside: string[] = [];
      const { w } = await started(
        opts({
          paths: dir,
          leading: true,
          onChange: (b) => {
            if (inCall) {
              calledInside.push(...names([b]));
            }
          },
        }),
      );
      await osTurn();

      writeFileSync(join(dir, "a.txt"), "1");
      inCall = true;
      const flushed = w.flush();
      inCall = false;
      await flushed;
      writeFileSync(join(dir, "b.txt"), "1");
      inCall = true;
      w.setPaths([dir, freshDir()]);
      inCall = false;
      await w.flush();

      expect(calledInside).toEqual([]);
    });

    it("delivers a write made just before setPaths() without a flush()", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir, debounceMs: 1, maxDebounceMs: 5 }));
      await osTurn();

      writeFileSync(join(dir, "a.txt"), "1");
      w.setPaths([dir, freshDir()]);
      await waitUntil(() => names(batches).includes("create a.txt"));

      expect(names(foldLoadSplits(batches))).toEqual(["create a.txt"]);
    });

    it("delivers a write made right after setPaths() added its root", async () => {
      const dir = freshDir();
      const added = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      w.setPaths([dir, added]);
      writeFileSync(join(added, "new.txt"), "1");
      await w.flush();

      expect(names(batches)).toEqual(["create new.txt"]);
    });

    it("delivers a write made right after addFiles() of its file", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const m = join(dir, "m.txt");
      writeFileSync(a, "1");
      writeFileSync(m, "1");
      const { w, batches } = await started(opts({ files: [a] }));

      w.addFiles(m);
      writeFileSync(m, "22");
      await w.flush();

      expect(names(batches)).toEqual(["update m.txt"]);
    });

    it("never reports a file as existing when it was removed right after flush() was called", async () => {
      const dir = freshDir();
      const x = join(dir, "x.txt");
      const { w, batches } = await started(opts({ paths: dir }));
      await osTurn();

      writeFileSync(x, "1");
      const flushed = w.flush();
      rmSync(x);
      await flushed;
      await w.flush();

      expect([undefined, "delete x.txt"]).toContain(lastEventOf(batches, "x.txt"));
    });

    it("reports a file as existing when it was rewritten right after flush() was called", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      writeFileSync(a, "old");
      const { w, batches } = await started(opts({ paths: dir }));
      await osTurn();

      rmSync(a);
      const flushed = w.flush();
      writeFileSync(a, "new content");
      await flushed;
      await w.flush();

      expect(["create a.txt", "update a.txt"]).toContain(lastEventOf(batches, "a.txt"));
    });

    it("reports a member as existing when it was removed before setFiles() and rewritten right after", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const m = join(dir, "m.txt");
      const b = join(dir, "b.txt");
      writeFileSync(a, "1");
      writeFileSync(m, "old");
      writeFileSync(b, "1");
      const { w, batches } = await started(opts({ files: [a, m] }));
      await osTurn();

      rmSync(m);
      w.setFiles([a, m, b]);
      writeFileSync(m, "new content");
      await w.flush();
      await w.flush();

      expect(["create m.txt", "update m.txt"]).toContain(lastEventOf(batches, "m.txt"));
    });

    it("never reports a file as existing when it was removed right after setPaths()", async () => {
      const dir = freshDir();
      const x = join(dir, "x.txt");
      const { w, batches } = await started(opts({ paths: dir }));
      await osTurn();

      writeFileSync(x, "1");
      w.setPaths([dir, freshDir()]);
      rmSync(x);
      await w.flush();
      await w.flush();

      expect([undefined, "delete x.txt"]).toContain(lastEventOf(batches, "x.txt"));
    });

    it("reports a member deleted before it", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      writeFileSync(a, "1");
      const { w, batches } = await started(opts({ files: [a] }));

      rmSync(a);
      await w.flush();

      expect(names(batches)).toEqual(["delete a.txt"]);
    });

    it("reports nothing for files setPaths() stops watching", async () => {
      const kept = freshDir();
      const dropped = freshDir();
      writeFileSync(join(dropped, "b.txt"), "1");
      const { w, batches } = await started(opts({ paths: [kept, dropped] }));

      writeFileSync(join(kept, "a.txt"), "1");
      w.setPaths([kept]);
      await w.flush();

      expect(names(batches)).toEqual(["create a.txt"]);
    });

    it("reports nothing for a write under a root setPaths() drops", async () => {
      const kept = freshDir();
      const dropped = freshDir();
      const { w, batches } = await started(opts({ paths: [kept, dropped] }));
      await osTurn();

      writeFileSync(join(dropped, "x.txt"), "1");
      writeFileSync(join(kept, "y.txt"), "1");
      w.setPaths([kept]);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual(["create y.txt"]);
    });

    // FSEvents and Windows hand events over from their own threads through the inbox; poll's scan ends on the loop
    // thread, and kqueue and inotify run there: their events never wait in the inbox while JavaScript runs.
    const offLoop = backend === "default" && ["darwin", "win32"].includes(process.platform);
    it.runIf(offLoop)(
      "drops a write still inboxed under a root setPaths() drops, keeping the kept root's",
      async () => {
        const kept = freshDir();
        const dropped = freshDir();
        const { w, batches } = await started(opts({ paths: [kept, dropped] }));
        const both = [join(dropped, "x.txt"), join(kept, "y.txt")].map((p) => p.replaceAll("\\", "/")).sort();

        writeFileSync(join(dropped, "x.txt"), "1");
        writeFileSync(join(kept, "y.txt"), "1");
        // Synchronous: the loop thread takes nothing in from the inbox until this returns. Windows hands a write over
        // as several records, so the paths are counted once each.
        const inboxedOnce = () => [...new Set(watcherInboxedPaths(w))].sort();
        const until = Date.now() + 3000;
        while (inboxedOnce().length < 2 && Date.now() < until) {
          // until the backend's thread has handed over both writes
        }
        const inboxed = inboxedOnce();
        w.setPaths([kept]);
        await w.flush();

        expect({ inboxed, events: names(batches) }).toEqual({ inboxed: both, events: ["create y.txt"] });
      },
    );

    it("keeps watching a nested root when setPaths() drops the root above it", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      const x = join(sub, "x.txt");
      const y = join(dir, "y.txt");
      mkdirSync(sub);
      writeFileSync(x, "1");
      writeFileSync(y, "1");
      const { w, batches } = await started(opts({ paths: [dir, sub] }));

      w.setPaths([sub]);
      writeFileSync(x, "22");
      writeFileSync(y, "22");
      await w.flush();

      expect(names(batches)).toEqual(["update x.txt"]);
    });

    it("delivers every kept root's writes across several setPaths() calls in one turn", async () => {
      const a = freshDir();
      const b = freshDir();
      const c = freshDir();
      const { w, batches } = await started(opts({ paths: a }));

      writeFileSync(join(a, "0.txt"), "1");
      w.setPaths([a, b]);
      writeFileSync(join(b, "1.txt"), "1");
      w.setPaths([a, b, c]);
      w.setPaths([a, c]);
      writeFileSync(join(a, "2.txt"), "1");
      writeFileSync(join(b, "3.txt"), "1");
      writeFileSync(join(c, "4.txt"), "1");
      await w.flush();

      expect(names(batches).sort()).toEqual(["create 0.txt", "create 2.txt", "create 4.txt"]);
    });

    it("resolves a flush() asked just before setPaths(), with the write before it", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      const flushed = w.flush();
      w.setPaths([dir, freshDir()]);
      await flushed;

      expect(names(batches)).toEqual(["create a.txt"]);
    });

    it("resolves a flush() asked just before setPaths() drops every root", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      const flushed = w.flush();
      w.setPaths([]);
      await flushed;

      expect(names(batches)).toEqual([]);
    });

    it("reports nothing for a folder created under a root setPaths() drops", async () => {
      const kept = freshDir();
      const dropped = freshDir();
      const { w, batches } = await started(opts({ paths: [kept, dropped] }));
      await osTurn();

      mkdirSync(join(dropped, "sub"));
      writeFileSync(join(dropped, "sub", "x.txt"), "1");
      writeFileSync(join(kept, "y.txt"), "1");
      w.setPaths([kept]);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual(["create y.txt"]);
    });

    it.each([
      ["beside a kept root", true],
      ["as the only one", false],
    ])("reports a file removed while its root was dropped %s as created once the root is back", async (_, beside) => {
      const kept = freshDir();
      const back = freshDir();
      const f = join(back, "f.txt");
      writeFileSync(f, "1");
      const { w, batches } = await started(opts({ paths: beside ? [kept, back] : [back] }));

      w.setPaths([kept]);
      rmSync(f);
      w.setPaths([kept, back]);
      await w.flush();
      writeFileSync(f, "22");
      await w.flush();

      expect(names(batches)).toEqual(["create f.txt"]);
    });

    it("reports a change behind a followed link in a kept root by the flush after setPaths()", async () => {
      const root = freshDir();
      const out = freshDir();
      writeFileSync(join(out, "a.txt"), "1");
      writeFileSync(join(root, "same.txt"), "1");
      symlinkSync(out, join(root, "L"));
      const { w, batches } = await started(opts({ paths: root, followSymlinks: true }));
      await w.flush();

      writeFileSync(join(out, "a.txt"), "22");
      writeFileSync(join(out, "b.txt"), "1");
      w.setPaths([root, freshDir()]);
      await w.flush();

      expect(names(batches).sort()).toEqual(["create b.txt", "update a.txt"]);
    });

    it("never reports a folder as updated when setPaths() re-walks a kept root", async () => {
      const root = freshDir();
      mkdirSync(join(root, "s"));
      const { w, batches } = await started(opts({ paths: root, followSymlinks: true, directories: true }));
      await w.flush();

      writeFileSync(join(root, "s", "n.txt"), "1");
      w.setPaths([root, freshDir()]);
      await w.flush();

      expect(names(batches)).toEqual(["create n.txt"]);
    });

    it("reports nothing for a file removed while a root whose name extends a kept root's was dropped", async () => {
      const dir = freshDir();
      const a = join(dir, "a");
      const ab = join(dir, "ab");
      mkdirSync(a);
      mkdirSync(ab);
      writeFileSync(join(ab, "x.txt"), "1");
      const { w, batches } = await started(opts({ paths: [a, ab] }));
      await w.flush();

      w.setPaths([a]);
      rmSync(join(ab, "x.txt"));
      w.setPaths([a, ab]);
      writeFileSync(join(a, "y.txt"), "1");
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual(["create y.txt"]);
    });

    it("reports the files of a nested symlink root setPaths() drops as deleted and the link as created, a file of the root over it", async () => {
      const root = freshDir();
      const out = freshDir();
      writeFileSync(join(out, "f.txt"), "1");
      symlinkSync(out, join(root, "L"));
      const { w, batches } = await started(opts({ paths: [root, join(root, "L")] }));
      await w.flush();
      batches.length = 0;

      w.setPaths([root]);
      await w.flush();

      expect(names(batches).sort()).toEqual(["create L", "delete f.txt"]);
    });

    it("reports a nested root's files under the link setPaths() reaches it by instead, each link no root a file", async () => {
      const root = freshDir();
      const out = freshDir();
      writeFileSync(join(out, "f.txt"), "1");
      symlinkSync(out, join(root, "a"));
      symlinkSync(out, join(root, "b"));
      const rel = (b: readonly WatchBatch[]) =>
        b.flatMap((x) => x.events.map((e) => `${e.type} ${e.path.slice(root.length + 1)}`));
      const { w, batches } = await started(opts({ paths: [root, join(root, "a")] }));
      await w.flush();
      batches.length = 0;

      w.setPaths([root, join(root, "b")]);
      await w.flush();
      const atSetPaths = rel(batches.splice(0)).sort();
      writeFileSync(join(out, "f.txt"), "22");
      await w.flush();

      expect({ atSetPaths, written: rel(batches) }).toEqual({
        atSetPaths: ["create a", "create b/f.txt", "delete a/f.txt", "delete b"],
        written: ["update b/f.txt"],
      });
    });

    it("reports only the files of a nested symlink root setPaths() drops behind a link the root over it lists as a file", async () => {
      const root = freshDir();
      const y = freshDir();
      const out = freshDir();
      writeFileSync(join(out, "f.txt"), "1");
      symlinkSync(y, join(root, "x"));
      symlinkSync(out, join(y, "L"));
      const { w, batches } = await started(opts({ paths: [root, join(root, "x", "L")] }));
      await w.flush();
      batches.length = 0;

      w.setPaths([root]);
      await w.flush();
      const atSetPaths = names(batches.splice(0));
      writeFileSync(join(out, "f.txt"), "22");
      writeFileSync(join(out, "g.txt"), "1");
      await w.flush();

      expect({ atSetPaths, written: names(batches) }).toEqual({ atSetPaths: ["delete f.txt"], written: [] });
    });

    it("delivers a write made just before setPaths() adds a link into the kept root", async () => {
      const dir = freshDir();
      const kept = join(dir, "k");
      mkdirSync(join(kept, "sub"), { recursive: true });
      writeFileSync(join(kept, "sub", "f.txt"), "1");
      const alias = join(dir, "alias");
      symlinkSync(join(kept, "sub"), alias);
      const { w, batches } = await started(opts({ paths: [kept] }));
      await w.flush();

      writeFileSync(join(kept, "sub", "f.txt"), "22");
      w.setPaths([kept, alias]);
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${e.path.slice(dir.length + 1)}`))).toEqual([
        "update k/sub/f.txt",
      ]);
    });

    it("reports a root removed right after setPaths(), beside the kept root's writes", async () => {
      const kept = freshDir();
      const gone = freshDir();
      writeFileSync(join(gone, "f.txt"), "1");
      const { w, batches } = await started(opts({ paths: [kept, gone], directories: true }));
      await w.flush();

      w.setPaths([kept, gone, freshDir()]);
      rmSync(gone, { recursive: true });
      writeFileSync(join(kept, "x.txt"), "1");
      await w.flush();

      expect(names(batches).sort()).toEqual(["create x.txt", `delete ${basename(gone)}`, "delete f.txt"]);
    });

    it("reports what changed when a kept symlink root points elsewhere at setPaths()", async () => {
      const dir = freshDir();
      const t1 = join(dir, "t1");
      const t2 = join(dir, "t2");
      const link = join(dir, "link");
      mkdirSync(t1);
      mkdirSync(t2);
      writeFileSync(join(t1, "a.txt"), "1");
      writeFileSync(join(t1, "b.txt"), "1");
      writeFileSync(join(t2, "b.txt"), "22");
      writeFileSync(join(t2, "c.txt"), "1");
      symlinkSync(t1, link);
      const other = freshDir();
      const { w, batches } = await started(opts({ paths: [link, other] }));
      await w.flush();

      rmSync(link);
      symlinkSync(t2, link);
      w.setPaths([link, other, freshDir()]);
      await w.flush();

      expect(names(batches).sort()).toEqual(["create c.txt", "delete a.txt", "update b.txt"]);
    });

    it("reports a file as created once setPaths() makes an ignore glob stop matching it", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      const x = join(sub, "x.ign");
      mkdirSync(sub);
      writeFileSync(x, "1");
      const { w, batches } = await started(opts({ paths: dir, ignore: ["sub/*.ign"] }));
      await w.flush();

      w.setPaths([sub]);
      await w.flush();
      rmSync(x);
      await w.flush();

      expect(names(batches)).toEqual(["create x.ign", "delete x.ign"]);
    });

    it("reports a file as deleted once setPaths() makes an ignore glob match it", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(sub);
      writeFileSync(join(sub, "x.ign"), "1");
      const { w, batches } = await started(opts({ paths: sub, ignore: ["sub/*.ign"] }));
      await w.flush();

      w.setPaths([dir]);
      await w.flush();

      expect(names(batches)).toEqual(["delete x.ign"]);
    });

    it("reports a file deleted once setPaths() adds a nested root whose ignore path names it, and created once it drops that root", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(sub);
      writeFileSync(join(sub, "x.ign"), "1");
      const { w, batches } = await started(opts({ paths: [dir], ignore: ["x.ign"] }));

      w.setPaths([dir, sub]);
      await w.flush();
      const added = names(batches);
      w.setPaths([dir]);
      await w.flush();

      expect([added, names(batches).slice(added.length)]).toEqual([["delete x.ign"], ["create x.ign"]]);
    });

    it("reports a file created once setPaths() adds a nested root whose depth reaches it, and deleted once it drops that root", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "c"), { recursive: true });
      writeFileSync(join(sub, "f.txt"), "1");
      writeFileSync(join(sub, "c", "g.txt"), "1");
      const { w, batches } = await started(opts({ paths: [dir], depth: 0 }));

      w.setPaths([dir, sub]);
      await w.flush();
      const added = names(batches);
      w.setPaths([dir]);
      await w.flush();

      expect([added, names(batches).slice(added.length)]).toEqual([["create f.txt"], ["delete f.txt"]]);
    });

    it("reports nothing under a kept nested root when setPaths() adds another root, an ignore glob in force", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(sub);
      writeFileSync(join(sub, "x.ign"), "1");
      writeFileSync(join(sub, "y.txt"), "1");
      const { w, batches } = await started(opts({ paths: [dir, sub], ignoreRules: ["/x.ign"] }));
      await w.flush();

      w.setPaths([dir, sub, freshDir()]);
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it("reports nothing under a nested root listed before its parent when setPaths() adds another root, ignore globs in force", async () => {
      const dir = freshDir();
      const sub = join(dir, "sub");
      mkdirSync(join(sub, "a"), { recursive: true });
      writeFileSync(join(sub, "x.ign"), "1");
      writeFileSync(join(sub, "a", "z.ign"), "1");
      writeFileSync(join(sub, "y.txt"), "1");
      const { w, batches } = await started(opts({ paths: [sub, dir], ignoreRules: ["/x.ign", "a/z.ign"] }));
      await w.flush();
      batches.length = 0;

      w.setPaths([sub, dir, freshDir()]);
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it("reports kept roots replaced or removed just before setPaths() by their contents and the removed root itself, and baselines the root it adds", async () => {
      const root = freshDir();
      writeFileSync(join(root, "f.txt"), "1");
      const other = freshDir();
      writeFileSync(join(other, "o.txt"), "1");
      const added = freshDir();
      writeFileSync(join(added, "e.txt"), "1");
      const { w, batches } = await started(opts({ paths: [root, other], directories: true }));
      await w.flush();

      renameSync(root, `${root}-old`);
      mkdirSync(root);
      writeFileSync(join(root, "g.txt"), "1");
      rmSync(other, { recursive: true });
      w.setPaths([root, other, added]);
      writeFileSync(join(added, "n.txt"), "1"); // made after the call: reported
      await w.flush();

      expect(names(batches).sort()).toEqual(
        ["create g.txt", "create n.txt", "delete f.txt", "delete o.txt", `delete ${basename(other)}`].sort(),
      );
    });

    it("keeps watching a nested link root setPaths() adds under a kept root once that root's folder changes", async () => {
      const top = freshDir();
      const ext = freshDir();
      writeFileSync(join(ext, "e.txt"), "1");
      const link = join(top, "link");
      symlinkSync(ext, link);
      const { w, batches } = await started(opts({ paths: top }));
      await w.flush();

      w.setPaths([top, link]);
      writeFileSync(join(top, "new.txt"), "1");
      await w.flush();
      const created = names(batches).sort();
      writeFileSync(join(ext, "e.txt"), "22");
      await w.flush();

      // e.txt: a path the old root covered, now watched through the link (the target-change rule); the link, a file
      // of the old root, is a root now
      expect({ created, written: names(batches).slice(created.length) }).toEqual({
        created: ["create e.txt", "create new.txt", "delete link"],
        written: ["update e.txt"],
      });
    });

    it("keeps watching a nested link root when setPaths() adds its parent folder as a root and that folder changes", async () => {
      const top = freshDir();
      const ext = freshDir();
      writeFileSync(join(ext, "e.txt"), "1");
      const link = join(top, "link");
      symlinkSync(ext, link);
      const { w, batches } = await started(opts({ paths: link }));
      await w.flush();

      w.setPaths([top, link]);
      writeFileSync(join(top, "new.txt"), "1");
      await w.flush();
      const created = names(batches).sort();
      writeFileSync(join(ext, "e.txt"), "22");
      await w.flush();

      expect({ created, written: names(batches).slice(created.length) }).toEqual({
        created: ["create new.txt"],
        written: ["update e.txt"],
      });
    });

    it("watches a kept root whose parent is moved away and recreated with it just before setPaths()", async () => {
      const parent = join(freshDir(), "p");
      const root = join(parent, "r");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "f.txt"), "1");
      const { w, batches } = await started(opts({ paths: root }));
      await w.flush();

      renameSync(parent, `${parent}-old`);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "g.txt"), "1");
      w.setPaths([freshDir(), root]);
      await w.flush();
      const replaced = names(batches).sort();
      writeFileSync(join(root, "g.txt"), "22");
      writeFileSync(join(root, "n.txt"), "1");
      await w.flush();

      expect({ replaced, written: names(batches).slice(replaced.length).sort() }).toEqual({
        replaced: ["create g.txt", "delete f.txt"],
        written: ["create n.txt", "update g.txt"],
      });
    });

    it("reports a kept root created just before setPaths(), with its files, and watches it", async () => {
      const root = join(freshDir(), "r");
      const other = freshDir();
      const { w, batches } = await started(opts({ paths: [root, other], directories: true }));
      await w.flush();

      mkdirSync(root);
      writeFileSync(join(root, "a.txt"), "1");
      w.setPaths([root, other, freshDir()]);
      await w.flush();
      const created = names(batches).sort();
      writeFileSync(join(root, "a.txt"), "22");
      await w.flush();

      expect({ created, written: names(batches).slice(created.length) }).toEqual({
        created: ["create a.txt", "create r"],
        written: ["update a.txt"],
      });
    });

    it("delivers a burst written just before setPaths() adds a root", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      for (let i = 0; i < 200; ++i) {
        writeFileSync(join(dir, `f${i}.txt`), "1");
      }
      w.setPaths([dir, freshDir()]);
      await w.flush();

      expect(new Set(names(batches)).size).toBe(200);
      expect(names(batches).every((n) => n.startsWith("create f"))).toBe(true);
    });

    it("reports nothing for a file created just before setFiles() makes it a member", async () => {
      const dir = freshDir();
      const m1 = join(dir, "m1.txt");
      const m2 = join(dir, "m2.txt");
      writeFileSync(m1, "1");
      const { w, batches } = await started(opts({ files: [m1] }));
      await osTurn();

      writeFileSync(m2, "1");
      w.setFiles([m1, m2]);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it("reports a deleted file once when setPaths() follows", async () => {
      const dir = freshDir();
      const f = join(dir, "f.txt");
      writeFileSync(f, "1");
      const { w, batches } = await started(opts({ paths: dir }));

      rmSync(f);
      await w.flush();
      w.setPaths([dir, freshDir()]);
      await w.flush();

      expect(names(batches)).toEqual(["delete f.txt"]);
    });

    it("reports nothing for a folder created just before setFiles() makes it a member (directories: true)", async () => {
      const dir = freshDir();
      const m1 = join(dir, "m1.txt");
      const sub = join(dir, "sub");
      writeFileSync(m1, "1");
      const { w, batches } = await started(opts({ files: [m1], directories: true }));
      await osTurn();

      mkdirSync(sub);
      w.setFiles([m1, sub]);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it("reports nothing for a file in a new folder just before setFiles() makes it a member", async () => {
      const dir = freshDir();
      const m1 = join(dir, "m1.txt");
      const sub = join(dir, "sub");
      const x = join(sub, "x.txt");
      writeFileSync(m1, "1");
      const { w, batches } = await started(opts({ files: [m1] }));
      await osTurn();

      mkdirSync(sub);
      writeFileSync(x, "1");
      await w.flush(); // the OS reported the new folder before the call
      w.setFiles([m1, x]);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it("reports nothing for unchanged folder and file members when addFiles() extends the set (directories: true)", async () => {
      const p = freshDir();
      const q = freshDir();
      const d1 = join(p, "d1");
      mkdirSync(d1);
      const [f, g, h] = [join(p, "f.txt"), join(p, "g.txt"), join(q, "h.txt")];
      for (const x of [f, g, h]) {
        writeFileSync(x, "1");
      }
      const { w, batches } = await started(opts({ files: [d1, f], directories: true }));

      w.addFiles(g);
      await w.flush();
      w.addFiles(h);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    // inotify and kqueue lose a root moved away and back (T16).
    it.skipIf(["inotify", "kqueue"].includes(backend === "default" ? DEFAULT_BACKEND : backend))(
      "never reports a member of a nested folder deleted when its parent folder is moved away and back",
      async () => {
        const a = freshDir();
        const sub = join(a, "sub");
        mkdirSync(sub);
        const x = join(a, "x.txt");
        const y = join(sub, "y.txt");
        writeFileSync(x, "1");
        writeFileSync(y, "1");
        const { w, batches } = await started(opts({ files: [x, y] }));

        renameSync(a, `${a}-moved`);
        renameSync(`${a}-moved`, a);
        await w.flush();
        await w.flush();

        const last = [lastEventOf(batches, "x.txt"), lastEventOf(batches, "y.txt")];
        expect(last.filter((e) => e?.startsWith("delete"))).toEqual([]);
      },
    );

    it("delivers each flushed change in its own batch to a sync listener", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();
      writeFileSync(join(dir, "b.txt"), "1");
      await w.flush();

      expect(batches.map((b) => names([b]))).toEqual([["create a.txt"], ["create b.txt"]]);
    });

    it("reports nothing for a change under a root setPaths() drops while a flush() is scanning", async () => {
      const a = freshDir();
      const b = freshDir();
      const { w, batches } = await started(opts({ paths: [a, b] }));
      await osTurn();

      writeFileSync(join(b, "x.txt"), "1");
      const flushed = w.flush();
      w.setPaths([a]);
      await flushed;
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it("delivers within resume() what the pause held past its debounce", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir, debounceMs: 2, maxDebounceMs: 5 }));
      w.pause();

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt"));
      await osTurn(); // past its debounce: held by the pause
      w.resume();

      expect(names(foldLoadSplits(batches))).toEqual(["create a.txt"]);
    });

    it("leaves a change inside its debounce when a pause is lifted", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt")); // its (long) debounce running
      w.pause();
      w.resume();
      await osTurn();
      const afterResume = names(batches);
      await w.flush();

      expect({ afterResume, afterFlush: names(batches) }).toEqual({ afterResume: [], afterFlush: ["create a.txt"] });
    });

    it("reports only the member when a member's folder is removed (directories: true)", async () => {
      const d = freshDir();
      const m = join(d, "m.txt");
      writeFileSync(m, "1");
      const { w, batches } = await started(opts({ files: [m], directories: true }));

      rmSync(d, { recursive: true });
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual(["delete m.txt"]);
    });

    it("leaves a change inside its debounce when a pause is lifted, after the held change was undone", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir, debounceMs: 80, maxDebounceMs: 80 }));
      w.pause();

      writeFileSync(join(dir, "tmp.txt"), "1");
      await held(w, join(dir, "tmp.txt"));
      // Past its native debounce, held by the pause: no fake timer reaches libuv's, and a pause shows nothing.
      await new Promise((r) => setTimeout(r, 160));
      rmSync(join(dir, "tmp.txt"));
      await released(w, join(dir, "tmp.txt")); // its create undone: nothing held any more
      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt")); // inside its debounce
      w.resume();
      const afterResume = names(batches);
      await w.flush();

      expect({ afterResume, afterFlush: names(batches) }).toEqual({ afterResume: [], afterFlush: ["create a.txt"] });
    });

    it("delivers a change still inside its debounce with the held ones when a pause is lifted", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir, debounceMs: 80, maxDebounceMs: 80 }));
      w.pause();

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt"));
      // Past its native debounce, held by the pause: no fake timer reaches libuv's, and a pause shows nothing.
      await new Promise((r) => setTimeout(r, 160));
      writeFileSync(join(dir, "b.txt"), "1");
      await held(w, join(dir, "b.txt")); // inside its debounce
      w.resume();

      expect({ batches: batches.length, events: names(batches).sort() }).toEqual({
        batches: 1,
        events: ["create a.txt", "create b.txt"],
      });
    });

    it("holds changes when paused before start(), delivering them on resume()", async () => {
      const dir = freshDir();
      const batches: WatchBatch[] = [];
      const w = new Watcher(opts({ paths: dir, debounceMs: 2, maxDebounceMs: 5, onChange: (b) => batches.push(b) }));
      watchers.push(w);
      w.pause();
      await w.start().flush();

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt"));
      await osTurn(); // past its debounce: held by the pause
      const whilePaused = names(batches);
      w.resume();
      await w.flush();

      expect({ whilePaused, afterResume: names(foldLoadSplits(batches)) }).toEqual({
        whilePaused: [],
        afterResume: ["create a.txt"],
      });
    });

    it("holds changes while git holds the work tree's index lock, delivering them once it is gone (waitForGit)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, ".git"));
      const lock = join(dir, ".git", "index.lock");
      writeFileSync(lock, "");
      const timing = { paths: dir, debounceMs: 2, maxDebounceMs: 5 };
      const { w, batches } = await started(opts({ ...timing, waitForGit: true }));
      const plain = await started(opts(timing));

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt"));
      await waitUntil(() => plain.batches.length > 0); // without the option it went out past its debounce
      const plainSaw = names(foldLoadSplits(plain.batches));
      await osTurn();
      const whileLocked = names(batches);
      writeFileSync(join(dir, "b.txt"), "1");
      await held(w, join(dir, "b.txt"));
      rmSync(lock);
      await waitUntil(() => batches.length > 0);

      expect({ plainSaw, whileLocked, batches: batches.length, events: names(foldLoadSplits(batches)).sort() }).toEqual(
        {
          plainSaw: ["create a.txt"],
          whileLocked: [],
          batches: 1,
          events: ["create a.txt", "create b.txt"],
        },
      );
    });

    it("delivers on flush() what git's index lock holds (waitForGit)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, ".git", "index.lock"), "");
      const { w, batches } = await started(opts({ paths: dir, debounceMs: 2, maxDebounceMs: 5, waitForGit: true }));

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt"));
      await osTurn();
      const whileLocked = names(batches);
      await w.flush();

      expect({ whileLocked, flushed: names(foldLoadSplits(batches)) }).toEqual({
        whileLocked: [],
        flushed: ["create a.txt"],
      });
    });

    it("holds for the index lock of a root's enclosing work tree, a listed file's and a linked worktree's (waitForGit)", async () => {
      const top = freshDir();
      mkdirSync(join(top, ".git"));
      mkdirSync(join(top, "sub", "deep"), { recursive: true });
      mkdirSync(join(top, "sub2"));
      const listed = join(top, "sub", "m.txt");
      const listed2 = join(top, "sub2", "n.txt");
      writeFileSync(listed, "1");
      writeFileSync(listed2, "1");
      const worktree = freshDir();
      const gitDir = join(freshDir(), "worktrees", "wt");
      mkdirSync(gitDir, { recursive: true });
      writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir.replaceAll("\\", "/")}\n`);
      const locks = [join(top, ".git", "index.lock"), join(gitDir, "index.lock")];
      for (const lock of locks) {
        writeFileSync(lock, "");
      }
      const timing = { debounceMs: 2, maxDebounceMs: 5, waitForGit: true };
      const below = await started(opts({ ...timing, paths: join(top, "sub", "deep") }));
      const files = await started(opts({ ...timing, files: [listed, listed2] }));
      const linked = await started(opts({ ...timing, paths: worktree }));

      writeFileSync(join(top, "sub", "deep", "a.txt"), "1");
      writeFileSync(listed, "22");
      writeFileSync(listed2, "22");
      writeFileSync(join(worktree, "c.txt"), "1");
      await held(below.w, join(top, "sub", "deep", "a.txt"));
      await held(files.w, listed);
      await held(files.w, listed2);
      await held(linked.w, join(worktree, "c.txt"));
      await osTurn();
      const whileLocked = [below, files, linked].map((s) => names(s.batches));
      for (const lock of locks) {
        rmSync(lock);
      }
      await waitUntil(() => [below, files, linked].every((s) => s.batches.length > 0));

      expect({ whileLocked, after: [below, files, linked].map((s) => names(s.batches).sort()) }).toEqual({
        whileLocked: [[], [], []],
        after: [["create a.txt"], ["update m.txt", "update n.txt"], ["create c.txt"]],
      });
    });

    it("delivers as without waitForGit a root no work tree holds", async () => {
      const dir = freshDir(); // no work tree holds it
      const batches = (await started(opts({ paths: dir, debounceMs: 2, maxDebounceMs: 5, waitForGit: true }))).batches;

      writeFileSync(join(dir, "a.txt"), "1");
      await waitUntil(() => batches.length > 0);

      expect(names(foldLoadSplits(batches))).toEqual(["create a.txt"]);
    });

    it("holds for the index lock of a work tree made after start, with gitState on too (waitForGit)", async () => {
      const dir = freshDir(); // no work tree holds it
      const timing = { paths: dir, debounceMs: 2, maxDebounceMs: 5, gitState: true };
      const { w, batches } = await started(opts({ ...timing, waitForGit: true }));
      const plain = await started(opts(timing));
      mkdirSync(join(dir, ".git"));
      const lock = join(dir, ".git", "index.lock");
      writeFileSync(lock, "");
      await w.flush(); // the new work tree's git event
      await plain.w.flush();
      batches.length = 0;
      plain.batches.length = 0;

      writeFileSync(join(dir, "a.txt"), "1");
      await held(w, join(dir, "a.txt"));
      await waitUntil(() => plain.batches.length > 0); // without waitForGit it went out past its debounce
      await osTurn();
      const whileLocked = names(batches);
      rmSync(lock);
      await waitUntil(() => batches.length > 0);

      // One write may reach the 2 ms debounce as two batches (a file seen empty, then written).
      expect({
        plain: names(foldLoadSplits(plain.batches)),
        whileLocked,
        after: names(foldLoadSplits(batches)),
      }).toEqual({
        plain: ["create a.txt"],
        whileLocked: [],
        after: ["create a.txt"],
      });
    });

    it("holds for the index lock of the work tree setPaths() moves it to (waitForGit)", async () => {
      const first = freshDir();
      mkdirSync(join(first, ".git"));
      const second = freshDir();
      mkdirSync(join(second, ".git"));
      const lock = join(second, ".git", "index.lock");
      writeFileSync(lock, "");
      const timing = { paths: first, debounceMs: 2, maxDebounceMs: 5 };
      const { w, batches } = await started(opts({ ...timing, waitForGit: true }));
      const plain = await started(opts(timing));

      w.setPaths([second]);
      plain.w.setPaths([second]);
      await w.flush();
      await plain.w.flush();
      writeFileSync(join(second, "a.txt"), "1");
      await held(w, join(second, "a.txt"));
      await waitUntil(() => plain.batches.length > 0); // without the option it went out past its debounce
      await osTurn();
      const whileLocked = names(batches);
      rmSync(lock);
      await waitUntil(() => batches.length > 0);

      expect({
        plain: names(foldLoadSplits(plain.batches)),
        whileLocked,
        after: names(foldLoadSplits(batches)),
      }).toEqual({
        plain: ["create a.txt"],
        whileLocked: [],
        after: ["create a.txt"],
      });
    });

    it("reports events without size or mtimeMs when alwaysStat is off", async () => {
      const dir = freshDir();
      const { w, batches } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => Object.keys(e)))).toEqual([["path", "type", "isDir"]]);
    });

    it("reports a created or written file's size and mtimeMs as fs.stat does (alwaysStat)", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const empty = join(dir, "empty.txt");
      const old = join(dir, "old.txt");
      writeFileSync(old, "old");
      const { w, batches } = await started(opts({ paths: dir, alwaysStat: true }));

      writeFileSync(a, "12345");
      writeFileSync(empty, "");
      await w.flush();
      const created = statted(batches.splice(0));
      const createdWant = [statOf("create", a), statOf("create", empty)];
      writeFileSync(a, "1234567890");
      const oldMtime = new Date(-157766400123); // 1965: a Date, as Node turns a negative number into now
      utimesSync(old, new Date(1000), oldMtime);
      await w.flush();

      expect({ created, written: statted(batches) }).toEqual({
        created: createdWant,
        // fs.statSync's, not the time set, as Node 22's utimes keeps microseconds (-157766400122.999); on Windows the
        // time set, as Node there wraps a time before 1970 by 2^32 seconds.
        written: [
          statOf("update", a),
          process.platform === "win32"
            ? { event: "update old.txt", size: 3, mtimeMs: oldMtime.getTime() }
            : statOf("update", old),
        ],
      });
    });

    // FreeBSD's UFS takes the second -1 for "no time given" and sets nothing.
    it.skipIf(process.platform === "win32" || process.platform === "freebsd")(
      "reports a file's mtimeMs as fs.stat does for a time a nanosecond before 1970 (alwaysStat)",
      async () => {
        const dir = freshDir();
        const old = join(dir, "old.txt");
        writeFileSync(old, "old");
        const { w, batches } = await started(opts({ paths: dir, alwaysStat: true }));
        // touch: a Date holds only milliseconds, and Node turns a negative number into now
        execFileSync("touch", ["-d", "1969-12-31T23:59:59.999999999Z", old]);
        await w.flush();
        expect(statted(batches)).toEqual([statOf("update", old)]);
      },
    );

    it("reports the last change's stats when one batch holds several changes to a file (alwaysStat)", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      writeFileSync(b, "b");
      const { w, batches } = await started(opts({ paths: dir, alwaysStat: true }));

      writeFileSync(a, "1");
      rmSync(b);
      await held(w, a);
      await held(w, b);
      appendFileSync(a, "2345");
      writeFileSync(b, "recreated");
      await w.flush();

      expect(statted(batches)).toEqual([statOf("create", a), statOf("update", b)]);
    });

    it("reports no stats for a deleted file or a folder, a folder a file replaced included (alwaysStat)", async () => {
      const dir = freshDir();
      const gone = join(dir, "gone.txt");
      const m = join(dir, "m");
      writeFileSync(gone, "1");
      mkdirSync(m);
      const { w, batches } = await started(opts({ paths: dir, directories: true, alwaysStat: true }));

      rmSync(gone);
      mkdirSync(join(dir, "made"));
      rmSync(m, { recursive: true });
      writeFileSync(m, "now a file");
      await w.flush();

      expect(statted(batches)).toEqual([
        statOf("create", m),
        unstatted("create", "made"),
        unstatted("delete", "gone.txt"),
        unstatted("delete", "m"),
      ]);
    });

    it("reports the new file's stats for a file replaced by a rename over it (alwaysStat)", async () => {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      writeFileSync(a, "old");
      const { w, batches } = await started(opts({ paths: dir, alwaysStat: true }));

      writeFileSync(join(dir, "a.tmp"), "new content");
      renameSync(join(dir, "a.tmp"), a);
      await w.flush();

      expect(statted(batches).filter((e) => e.event.endsWith(" a.txt"))).toEqual([statOf("update", a)]);
    });

    it("reports the stats of a listed file and of the file a root links to (alwaysStat)", async () => {
      const dir = freshDir();
      const listed = join(dir, "listed.txt");
      const target = join(dir, "target.txt");
      const link = join(freshDir(), "link.txt");
      writeFileSync(listed, "1");
      writeFileSync(target, "1");
      symlinkSync(target, link);
      const files = await started(opts({ files: [listed], alwaysStat: true }));
      const linked = await started(opts({ paths: link, alwaysStat: true }));

      writeFileSync(listed, "22");
      writeFileSync(target, "333");
      await files.w.flush();
      await linked.w.flush();

      expect({ files: statted(files.batches), linked: statted(linked.batches) }).toEqual({
        files: [statOf("update", listed)],
        linked: [statOf("update", link)],
      });
    });

    it("keeps each event's own stats when a filter drops others (alwaysStat)", async () => {
      const dir = freshDir();
      const kept = ["a.txt", "c.txt", "e.txt"].map((n) => join(dir, n));
      const { w, batches } = await started(
        opts({ paths: dir, alwaysStat: true, filter: (p) => !/[bdf]\.txt$/.test(p) }),
      );

      for (const [i, n] of ["a", "b", "c", "d", "e", "f"].entries()) {
        writeFileSync(join(dir, `${n}.txt`), "x".repeat(i + 1));
      }
      await w.flush();

      expect(statted(batches)).toEqual(kept.map((f) => statOf("create", f)));
    });

    it("reports the stats of each file in a folder moved into a root (alwaysStat)", async () => {
      const dir = freshDir();
      const outside = join(freshDir(), "pkg");
      mkdirSync(join(outside, "sub"), { recursive: true });
      writeFileSync(join(outside, "a.txt"), "1");
      writeFileSync(join(outside, "sub", "b.txt"), "22");
      const { w, batches } = await started(opts({ paths: dir, alwaysStat: true }));

      renameSync(outside, join(dir, "pkg"));
      await w.flush();

      expect(statted(batches)).toEqual([
        statOf("create", join(dir, "pkg", "a.txt")),
        statOf("create", join(dir, "pkg", "sub", "b.txt")),
      ]);
    });

    it("reports the stats of a file a .gitignore edit stops ignoring (alwaysStat)", async () => {
      const dir = freshDir();
      mkdirSync(join(dir, ".git")); // git's rules apply only inside a work tree
      const rules = join(dir, ".gitignore");
      writeFileSync(rules, "*.log\n");
      const log = join(dir, "x.log");
      writeFileSync(log, "1234");
      const { w, batches } = await started(opts({ paths: dir, gitignore: true, alwaysStat: true }));

      writeFileSync(rules, "*.tmp\n*.bak\n"); // another length: poll misses a same-length rewrite in one tick
      await w.flush();

      expect(statted(batches)).toEqual([statOf("create", log), statOf("update", rules)]);
    });

    it("reports the stats of the files setPaths() or a root made again brings in (alwaysStat)", async () => {
      const dir = freshDir();
      const unignored = join(dir, "sub", "x.ign");
      mkdirSync(join(dir, "sub"));
      writeFileSync(unignored, "1");
      const glob = await started(opts({ paths: dir, ignore: ["sub/*.ign"], alwaysStat: true }));
      const keptRoot = join(freshDir(), "r");
      const other = freshDir();
      const kept = await started(opts({ paths: [keptRoot, other], alwaysStat: true }));
      const base = freshDir();
      const again = join(base, "p", "root");
      mkdirSync(again, { recursive: true });
      writeFileSync(join(again, "a.txt"), "1");
      const made = await started(opts({ paths: again, alwaysStat: true }));

      glob.w.setPaths([join(dir, "sub")]);
      await glob.w.flush();
      mkdirSync(keptRoot);
      writeFileSync(join(keptRoot, "a.txt"), "22");
      kept.w.setPaths([keptRoot, other, freshDir()]);
      await kept.w.flush();
      rmSync(join(base, "p"), { recursive: true });
      await made.w.flush();
      mkdirSync(again, { recursive: true });
      writeFileSync(join(again, "b.txt"), "333");
      await made.w.flush();

      expect({ glob: statted(glob.batches), kept: statted(kept.batches), made: statted(made.batches) }).toEqual({
        glob: [statOf("create", unignored)],
        kept: [statOf("create", join(keptRoot, "a.txt"))],
        made: [statOf("create", join(again, "b.txt")), unstatted("delete", "a.txt")],
      });
    });

    it("reports nothing for a root dropped and added back while its change waited", async () => {
      const a = freshDir();
      const b = freshDir();
      const x = join(b, "x.txt");
      writeFileSync(x, "1");
      const { w, batches } = await started(opts({ paths: [a, b] }));
      await osTurn();

      rmSync(x);
      await held(w, x); // not yet delivered
      w.setPaths([a]);
      writeFileSync(x, "2");
      w.setPaths([a, b]);
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual([]);
    });

    it.each(["paused", "behind an async listener"])(
      "never delivers a change under a root setPaths() dropped while %s",
      async (hold) => {
        const a = freshDir();
        const b = freshDir();
        const delivered: string[] = [];
        let release!: () => void;
        const { w } = await started(
          opts({
            paths: [a, b],
            debounceMs: 2,
            maxDebounceMs: 5,
            onChange: async (batch) => {
              delivered.push(...names([batch]));
              if (hold !== "paused" && delivered.length === 1) {
                await new Promise<void>((r) => (release = r));
              }
            },
          }),
        );
        if (hold === "paused") {
          w.pause();
        } else {
          // Renamed in whole: a file seen between its creation and its write would be delivered as created, then updated.
          const staged = join(freshDir(), "first.txt");
          writeFileSync(staged, "1");
          renameSync(staged, join(a, "first.txt"));
          await waitUntil(() => delivered.length === 1);
        }

        writeFileSync(join(b, "x.txt"), "1");
        await held(w, join(b, "x.txt"));
        await osTurn(); // past the debounce: wherever the hold keeps it
        w.setPaths([a]);
        if (hold === "paused") {
          w.resume();
        } else {
          release();
        }
        await w.flush();

        expect(delivered).toEqual(hold === "paused" ? [] : ["create first.txt"]);
      },
    );

    it("delivers a change another thread makes while setPaths() rebuilds", async () => {
      // Large, so that the rebuild lasts long enough for the write to land inside it: 500 files end too soon
      const big = manyFiles();
      const kept = freshDir();
      const file = join(kept, "f.txt");
      writeFileSync(file, "old");
      const { w, batches } = await started(opts({ paths: [kept], directories: true }));
      await osTurn();
      const writer = new Worker(
        `const { parentPort, workerData } = require("node:worker_threads");
         const { mkdirSync, writeFileSync } = require("node:fs");
         parentPort.once("message", () => setTimeout(() => {
           writeFileSync(workerData + "/f.txt", "new content");
           mkdirSync(workerData + "/sub");
           parentPort.postMessage(0);
         }, 10));`,
        { eval: true, workerData: kept },
      );
      const written = new Promise((r) => writer.once("message", r));
      writer.postMessage(0);
      w.setPaths([big, kept]);
      await written;
      await writer.terminate();
      await w.flush();

      expect(names(batches).sort()).toEqual(["create sub", "update f.txt"]);
    });

    it("resolves while a writer keeps writing, once the batch holding the earlier changes settled", async () => {
      const dir = freshDir();
      let settled = 0;
      const { w, batches } = await started(
        opts({
          paths: dir,
          debounceMs: 2,
          maxDebounceMs: 5,
          onChange: async (b) => {
            batches.push(b);
            await new Promise((r) => setTimeout(r, 10));
            ++settled;
          },
        }),
      );
      let writing = true;
      let n = 0;
      const writer = (async () => {
        while (writing) {
          writeFileSync(join(dir, `w${n++}.txt`), "1");
          await new Promise((r) => setImmediate(r));
        }
      })();

      writeFileSync(join(dir, "before.txt"), "1");
      await w.flush();
      const settledAtFlush = settled;
      writing = false;
      await writer;

      // Resolved once the batch holding before.txt settled, while the writer still wrote (waiting
      // for quiet would never resolve); a later batch may settle before the resolution runs.
      const holding = batches.findIndex((b) => names([b]).includes("create before.txt"));
      expect(holding).toBeGreaterThanOrEqual(0);
      expect(settledAtFlush).toBeGreaterThanOrEqual(holding + 1);
    });

    it("resolves while a busy async listener keeps being handed new changes", async () => {
      const dir = freshDir();
      let calls = 0;
      let self!: Watcher;
      let starved!: (v: string) => void;
      const sixthCall = new Promise<string>((r) => (starved = r));
      const { w } = await started(
        opts({
          paths: dir,
          debounceMs: 2,
          maxDebounceMs: 5,
          onChange: async () => {
            writeFileSync(join(dir, `f${++calls}.txt`), "1"); // a new change behind every delivery
            if (calls === 6) {
              starved("starved");
            }
            await held(self, join(dir, `f${calls}.txt`)); // reaches the watcher while this listener is still busy
          },
        }),
      );
      self = w;

      writeFileSync(join(dir, "a.txt"), "1");
      await waitUntil(() => calls === 1);
      const flushed = w.flush().then(() => "resolved");

      expect(await Promise.race([flushed, sixthCall])).toBe("resolved");
      void w.close(); // the listener would write forever
    });

    it("resolves when the watcher closes while it waits on an async listener", async () => {
      const dir = freshDir();
      let called!: () => void;
      const listenerCalled = new Promise<void>((r) => (called = r));
      const { w } = await started(
        opts({
          paths: dir,
          onChange: () => {
            called();
            return new Promise<void>(() => {}); // never settles
          },
        }),
      );

      writeFileSync(join(dir, "a.txt"), "1");
      const flushed = w.flush();
      await listenerCalled;
      void w.close();

      await flushed;
    });

    it("holds a change behind an async listener while paused, delivering it on resume()", async () => {
      const dir = freshDir();
      const delivered: string[] = [];
      let releaseFirst!: () => void;
      const { w } = await started(
        opts({
          paths: dir,
          debounceMs: 2,
          maxDebounceMs: 5,
          onChange: async (b) => {
            delivered.push(...names([b]));
            if (delivered.length === 1) {
              await new Promise<void>((r) => (releaseFirst = r));
            }
          },
        }),
      );

      // Renamed in whole: a file seen between its creation and its write would be delivered as created, then updated.
      const staged = join(freshDir(), "a.txt");
      writeFileSync(staged, "1");
      renameSync(staged, join(dir, "a.txt"));
      await waitUntil(() => delivered.length === 1);
      w.pause();
      writeFileSync(join(dir, "b.txt"), "1");
      await held(w, join(dir, "b.txt")); // behind the listener
      releaseFirst();
      await osTurn();
      await osTurn();
      const whilePaused = [...delivered];
      w.resume();
      await w.flush();

      expect({ whilePaused, afterResume: delivered }).toEqual({
        whilePaused: ["create a.txt"],
        afterResume: ["create a.txt", "create b.txt"],
      });
    });

    it("never starts a batch while an async listener runs, resume() included", async () => {
      const dir = freshDir();
      const delivered: string[] = [];
      let releaseFirst!: () => void;
      const { w } = await started(
        opts({
          paths: dir,
          debounceMs: 2,
          maxDebounceMs: 5,
          onChange: async (b) => {
            delivered.push(...names([b]));
            if (delivered.length === 1) {
              await new Promise<void>((r) => (releaseFirst = r));
            }
          },
        }),
      );

      // Renamed in whole: a file seen between its creation and its write would be delivered as created, then updated.
      const staged = join(freshDir(), "a.txt");
      writeFileSync(staged, "1");
      renameSync(staged, join(dir, "a.txt"));
      const first = w.flush();
      await waitUntil(() => delivered.length === 1);
      w.pause();
      writeFileSync(join(dir, "b.txt"), "1");
      await held(w, join(dir, "b.txt")); // behind the listener
      w.resume();
      await osTurn(); // resume() delivers at a later turn: still held by the running listener
      const whileRunning = [...delivered];
      releaseFirst();
      await first;
      await w.flush();

      expect({ whileRunning, after: delivered }).toEqual({
        whileRunning: ["create a.txt"],
        after: ["create a.txt", "create b.txt"],
      });
    });

    it("resolves once() with the flushed batch", async () => {
      const dir = freshDir();
      const w = (await started(opts({ paths: dir, onChange: undefined }))).w;
      const next = w.once("change");

      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();

      expect(names([await next])).toEqual(["create a.txt"]);
    });

    it("queues the flushed batch for an async iterator", async () => {
      const dir = freshDir();
      const w = (await started(opts({ paths: dir, onChange: undefined }))).w;
      const it = w[Symbol.asyncIterator]();
      const next = it.next();

      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();

      expect(names([(await next).value as WatchBatch])).toEqual(["create a.txt"]);
    });

    it("keeps an unref'd process alive until it resolves", async () => {
      const dir = freshDir();
      const child = fork(CHILD_SCRIPT, [JSON.stringify({ mode: "watch-flush", dir, backend })]);
      try {
        const reply = await new Promise<{ events: string[] }>((res, rej) => {
          child.once("message", (m) => res(m as { events: string[] }));
          child.once("exit", () => rej(new Error("child exited before flush() resolved")));
        });
        expect(reply.events.map((p) => p.slice(p.lastIndexOf("/") + 1))).toEqual(["a.txt"]);
      } finally {
        child.kill();
      }
    });

    it("lets a worker exit with a flush() pending", async () => {
      const dir = freshDir();
      const worker = new Worker(WORKER_SCRIPT, { workerData: { mode: "watch-teardown", dir, backend } });
      const errors: unknown[] = [];
      worker.on("error", (e) => errors.push(e));
      await new Promise<void>((r) => worker.once("message", () => r()));

      const code = await worker.terminate();

      expect({ code, errors }).toEqual({ code: 1, errors: [] });
    });

    it("lets a worker exit with a close() pending", async () => {
      const dir = freshDir();
      const worker = new Worker(WORKER_SCRIPT, { workerData: { mode: "watch-close-teardown", dir, backend } });
      const errors: unknown[] = [];
      worker.on("error", (e) => errors.push(e));
      await new Promise<void>((r) => worker.once("message", () => r()));

      const code = await worker.terminate();

      expect({ code, errors }).toEqual({ code: 1, errors: [] });
    });
  });

  describe(`Watcher.start() [${label}] — calls before its baseline is taken`, () => {
    it("applies setPaths() called right after start() once the baseline is taken", async () => {
      const kept = freshDir();
      const added = freshDir();
      const batches: WatchBatch[] = [];
      const w = new Watcher(opts({ paths: kept, onChange: (b) => batches.push(b) }));
      watchers.push(w);
      w.start().setPaths(added);
      await w.flush();

      writeFileSync(join(kept, "dropped.txt"), "1");
      writeFileSync(join(added, "added.txt"), "1");
      await w.flush();

      expect(names(batches)).toEqual(["create added.txt"]);
    });

    it("delivers nothing after close() called right after start(), and resolves a pending flush()", async () => {
      const dir = freshDir();
      const batches: WatchBatch[] = [];
      const w = new Watcher(opts({ paths: dir, onChange: (b) => batches.push(b) }));
      watchers.push(w);
      const flushed = w.start().flush();
      void w.close();
      await flushed;
      const { w: witness, batches: seen } = await started(opts({ paths: dir }));

      writeFileSync(join(dir, "a.txt"), "1");
      await witness.flush();

      expect({ seen: names(seen), batches: names(batches) }).toEqual({ seen: ["create a.txt"], batches: [] });
    });

    it("lets a worker exit that never yielded to its event loop after start()", async () => {
      const dir = freshDir();
      const worker = new Worker(WORKER_SCRIPT, { workerData: { mode: "watch-start-teardown", dir, backend } });
      const errors: unknown[] = [];
      worker.on("error", (e) => errors.push(e));
      await new Promise<void>((r) => worker.once("message", () => r()));

      const code = await worker.terminate();

      expect({ code, errors }).toEqual({ code: 1, errors: [] });
    });
  });
}

// The child counts its threads as these two list them.
describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "Watcher.flush() [poll] — its threads",
  () => {
    it.each([false, true])(
      "lists folders ahead on other threads for a flush(), never for a tick (following: %s)",
      (follow) => {
        const dir = freshDir();
        for (let i = 0; i < 40; ++i) {
          mkdirSync(join(dir, `folder${i}`));
        }

        const printed = execFileSync(process.execPath, [
          CHILD_SCRIPT,
          JSON.stringify({ mode: "poll-threads", dir, follow }),
        ]);

        expect(JSON.parse(String(printed))).toEqual({ tick: 1, flush: expect.toSatisfy((n: number) => n > 1) });
      },
    );
  },
);

describe.runIf(FSEVENTS)("Watcher.flush() [default] — its barrier directory", () => {
  it("still delivers after the barrier directory was removed", async () => {
    const dir = freshDir();
    const { w, batches } = await started({ ...HELD, paths: dir });

    rmSync(newestCookieDir(), { recursive: true });
    writeFileSync(join(dir, "a.txt"), "1");
    await w.flush();

    expect(names(batches)).toEqual(["create a.txt"]);
  });

  it("waits for its cookie's removal, as its creation can be reported ahead of an earlier change", async () => {
    const dir = freshDir();
    const { w, batches } = await started({ ...HELD, paths: dir, debounceMs: 10, maxDebounceMs: 10 });
    const cookies = newestCookieDir();
    let flushed = false;

    holdCookies(cookies);
    const flush = w.flush().then(() => (flushed = true));
    await waitFor(() => readdirSync(`${cookies}-unreported`).length > 0);
    rmSync(cookies);
    renameSync(`${cookies}-held`, cookies);
    // The cookie as a folder: reported as made, and not removed by the watcher's unlink.
    const cookie = join(cookies, readdirSync(`${cookies}-unreported`)[0]);
    mkdirSync(cookie);
    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => batches.length > 0);
    await new Promise((r) => setImmediate(r));
    const beforeRemoval = flushed;
    rmdirSync(cookie);
    await flush;
    rmSync(`${cookies}-unreported`, { recursive: true });

    expect({ beforeRemoval, flushed }).toEqual({ beforeRemoval: false, flushed: true });
  });

  it("still delivers creates and deletes when the barrier directory is not writable", async () => {
    const dir = freshDir();
    const { w, batches } = await started({ ...HELD, paths: dir });
    const cookies = newestCookieDir();

    chmodSync(cookies, 0o500);
    let created: string[];
    try {
      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();
      created = names(batches.splice(0));
      // Each flush() is answered by a rescan: the delete it finds lies under a root that resolves.
      rmSync(join(dir, "a.txt"));
      await w.flush();
    } finally {
      chmodSync(cookies, 0o700);
    }

    expect({ created, deleted: names(batches) }).toEqual({ created: ["create a.txt"], deleted: ["delete a.txt"] });
  });

  it("answers flush() when its cookie is never reported, and keeps reporting changes after", async () => {
    const dir = freshDir();
    process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = "100";
    let watcher;
    try {
      watcher = await started({ ...HELD, debounceMs: 10, maxDebounceMs: 10, paths: dir });
    } finally {
      delete process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
    }
    const { w, batches } = watcher;
    await w.flush(); // met by its cookie: no earlier cookie is left to arrive late
    const cookies = newestCookieDir();
    holdCookies(cookies);
    try {
      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();
    } finally {
      releaseCookies(cookies);
    }
    const flushed = names(batches);
    writeFileSync(join(dir, "b.txt"), "1");

    await expect.poll(() => names(batches)).toEqual([...flushed, "create b.txt"]);
    expect(flushed).toEqual(["create a.txt"]);
  });

  it("answers each flush() after a stall at once, by rescan, while cookies stay unreported", async () => {
    const dir = freshDir();
    const stallMs = 400;
    process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = String(stallMs);
    let watcher;
    try {
      watcher = await started({ ...HELD, debounceMs: 10, maxDebounceMs: 10, paths: dir });
    } finally {
      delete process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
    }
    const { w, batches } = watcher;
    await w.flush();
    const cookies = newestCookieDir();
    holdCookies(cookies);
    const waits: boolean[] = [];
    try {
      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush(); // the stall
      for (const name of ["b.txt", "c.txt"]) {
        writeFileSync(join(dir, name), "1");
        const from = performance.now();
        await w.flush();
        waits.push(performance.now() - from >= stallMs);
      }
    } finally {
      releaseCookies(cookies);
    }

    expect([names(batches), waits]).toEqual([
      ["create a.txt", "create b.txt", "create c.txt"],
      [false, false],
    ]);
  });

  it("answers flush() after setPaths() replaced a stream whose cookies are never reported", async () => {
    const dir = freshDir();
    const other = freshDir();
    process.env.FAST_FS_HASH_FSEVENTS_STALL_MS = "50";
    let watcher;
    try {
      watcher = await started({ ...HELD, paths: dir });
    } finally {
      delete process.env.FAST_FS_HASH_FSEVENTS_STALL_MS;
    }
    const { w, batches } = watcher;
    await w.flush();
    const cookies = newestCookieDir();
    holdCookies(cookies);
    try {
      w.setPaths([dir, other]);
      // Past the stall time, so the cookie retiring the replaced stream timed out before the next flush.
      await new Promise((r) => setTimeout(r, 150));
      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();
    } finally {
      releaseCookies(cookies);
    }

    expect(names(batches)).toEqual(["create a.txt"]);
  });

  it("delivers every root's writes when setPaths() runs with the barrier directory not writable", async () => {
    const kept = freshDir();
    const added = freshDir();
    const { w, batches } = await started({ ...HELD, paths: kept });
    const cookies = newestCookieDir();

    chmodSync(cookies, 0o500);
    try {
      writeFileSync(join(kept, "a.txt"), "1");
      w.setPaths([kept, added]);
      writeFileSync(join(kept, "b.txt"), "1");
      writeFileSync(join(added, "c.txt"), "1");
      await w.flush();
    } finally {
      chmodSync(cookies, 0o700);
    }

    expect(names(batches).sort()).toEqual(["create a.txt", "create b.txt", "create c.txt"]);
  });

  it("makes its own barrier directory beside leftovers named for this process id", async () => {
    mkdirSync(COOKIE_BASE, { recursive: true });
    const leftovers: string[] = [];
    for (let n = 0; n < 200; ++n) {
      const d = join(COOKIE_BASE, `${process.pid}-${n}`);
      if (!ownCookieDirs().includes(`${process.pid}-${n}`)) {
        mkdirSync(d);
        leftovers.push(d);
      }
    }
    try {
      const before = new Set(ownCookieDirs());
      const dir = freshDir();
      const { w, batches } = await started({ ...HELD, paths: dir });

      writeFileSync(join(dir, "a.txt"), "1");
      await w.flush();

      expect(ownCookieDirs().filter((n) => !before.has(n)).length).toBe(1);
      expect(names(batches)).toEqual(["create a.txt"]);
    } finally {
      for (const d of leftovers) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("never reports barrier files under a root holding the temp folder", async () => {
    const root = freshDir();
    const before = process.env.TMPDIR;
    process.env.TMPDIR = join(root, "tmp");
    mkdirSync(process.env.TMPDIR);
    try {
      const { w, batches } = await started({ ...HELD, paths: root, ignore: [] });
      writeFileSync(join(root, "a.txt"), "1");
      await w.flush();
      await w.flush();

      expect(names(batches)).toEqual(["create a.txt"]);
    } finally {
      if (before === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = before;
      }
    }
  });

  it("never reports barrier folders under a followed symlink to the temp folder", async () => {
    const root = freshDir();
    const tmp = join(freshDir(), "tmp");
    mkdirSync(tmp);
    writeFileSync(join(tmp, "x.txt"), "1");
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const { w, batches } = await started({ ...HELD, paths: root, followSymlinks: true, directories: true });
      symlinkSync(tmp, join(root, "M"));
      await w.flush();
      writeFileSync(join(tmp, "y.txt"), "1");
      await w.flush();

      expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(root, e.path)}`)).sort()).toEqual([
        "create M",
        "create M/x.txt",
        "create M/y.txt",
      ]);
    } finally {
      if (before === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = before;
      }
    }
  });

  it("never reports a followed symlink to the barrier folder itself, nor what is in it", async () => {
    const root = freshDir();
    const other = freshDir();
    const tmp = join(freshDir(), "tmp");
    mkdirSync(tmp);
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const { w, batches } = await started({ ...HELD, paths: root, followSymlinks: true, directories: true });
      symlinkSync(join(tmp, "fast-fs-hash-barrier"), join(root, "B"));
      await w.flush();
      const linked = batches.splice(0).flatMap((b) => b.events.map((e) => `${e.type} ${relative(root, e.path)}`));
      w.setPaths([root, other]);
      await w.flush();

      expect({
        linked,
        widened: batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(root, e.path)}`)),
      }).toEqual({ linked: [], widened: [] });
    } finally {
      if (before === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = before;
      }
    }
  });
});

interface Statted {
  event: string;
  size: number | undefined;
  mtimeMs: number | undefined;
}

/** Each event as `alwaysStat` reports it, sorted by `"<type> <name>"`. */
function statted(batches: readonly WatchBatch[]): Statted[] {
  return batches
    .flatMap((b) => b.events.map((e) => ({ event: `${e.type} ${basename(e.path)}`, size: e.size, mtimeMs: e.mtimeMs })))
    .sort((x, y) => (x.event < y.event ? -1 : x.event > y.event ? 1 : 0));
}

/** The event `type` of `file` carrying what fs.stat reports for it now. */
function statOf(type: string, file: string): Statted {
  const s = statSync(file);
  return { event: `${type} ${basename(file)}`, size: s.size, mtimeMs: s.mtimeMs };
}

function unstatted(type: string, name: string): Statted {
  return { event: `${type} ${name}`, size: undefined, mtimeMs: undefined };
}

/** The last event reported for `name`, as `"<type> <name>"`, or undefined. */
function lastEventOf(batches: readonly WatchBatch[], name: string): string | undefined {
  return names(batches)
    .filter((n) => n.endsWith(` ${name}`))
    .at(-1);
}

describe.runIf(FSEVENTS)("Watcher [default] — changes that come while its queue is at a folder", () => {
  /** A watcher of a new folder whose queue stands at the removal of `gone` until release() (FAST_FS_HASH_TEST_HOLD). */
  async function standing(env: Record<string, string> = {}) {
    const dir = freshDir();
    const hold = join(freshDir(), "hold-");
    mkdirSync(join(dir, "gone"));
    const set = { FAST_FS_HASH_TEST_HOLD: hold, ...env };
    Object.assign(process.env, set);
    let watcher;
    try {
      watcher = await started({ ...HELD, paths: dir });
    } finally {
      for (const name of Object.keys(set)) {
        delete process.env[name];
      }
    }
    writeFileSync(`${hold}gone`, "");
    rmdirSync(join(dir, "gone"));
    await waitFor(() => existsSync(`${hold}gone.held`));
    return { dir, ...watcher, release: () => rmSync(`${hold}gone.held`) };
  }

  /** Files made in `dir`, once some are left to the queue (`capped`: more than it holds); their events as names()
   *  gives them, sorted. */
  async function make(dir: string, count: number, until: "copied" | "capped" = "copied"): Promise<string[]> {
    const before = binding.watchDropsForTests()![until];
    const made = Array.from({ length: count }, (_, i) => {
      writeFileSync(join(dir, `f${i}.txt`), "1");
      return `create f${i}.txt`;
    });
    await waitFor(() => binding.watchDropsForTests()![until] > before, 10_000);
    return made.sort();
  }

  it("answers flush() once they are told, after the folder", async () => {
    const { dir, w, batches, release } = await standing();
    const made = await make(dir, 2_000);
    let answered = false;
    const flushed = w.flush().then(() => (answered = true));
    await pause(100);
    expect(answered, "answered while the queue stands").toBe(false);

    release();
    await flushed;

    expect(names(batches).sort()).toEqual(made);
  });

  it("closes without telling them", async () => {
    const { dir, w, batches } = await standing();
    await make(dir, 200);
    const before = binding.watchDropsForTests()!.taken;

    await w.close();
    await pause(50);

    expect(batches).toEqual([]);
    expect(binding.watchDropsForTests()!.taken - before, "copies classified for nobody").toBe(0);
  });

  it("tells each once where setPaths() adds a root while they wait", async () => {
    const { dir, w, batches, release } = await standing();
    const added = freshDir();
    const made = await make(dir, 2_000);
    await pause(100);
    const before = binding.watchDropsForTests()!;

    release();
    await waitUntil(() => {
      const { taken, rescans } = binding.watchDropsForTests()!;
      return taken > before.taken || rescans > before.rescans; // rescans: macOS itself dropped some of them
    });
    // Its copy waits behind the switch, by when the stream that saw it is the older one.
    writeFileSync(join(dir, "last.txt"), "1");
    w.setPaths([dir, added]);
    writeFileSync(join(added, "new.txt"), "1");
    await w.flush();

    expect(names(batches).sort()).toEqual([...made, "create last.txt", "create new.txt"].sort());
  });

  it("tells them by a rescan where they are more than it holds", async () => {
    const { dir, w, batches, release } = await standing({ FAST_FS_HASH_TEST_PENDING_MAX: "1000" });
    const before = binding.watchDropsForTests()!.rescans;
    const made = await make(dir, 200, "capped");

    release();
    await w.flush();

    expect(names(batches).sort()).toEqual(made);
    expect(binding.watchDropsForTests()!.rescans).toBeGreaterThan(before);
  });
});

/** Pacing, as between a user's edits: lets the OS queue read empty and a short debounce run out. Never a stand-in for
 *  "the change reached the watcher": that is {@link held}. */
function osTurn(): Promise<void> {
  return new Promise((r) => setTimeout(r, 20));
}

/** Whether `w` holds `path` undelivered now (the core spells it with forward slashes; Windows ignores case). */
function holds(w: Watcher, path: string): boolean {
  const want = path.replaceAll("\\", "/");
  return watcherPendingPaths(w).some(
    (p) => p === want || (process.platform === "win32" && p.toLowerCase() === want.toLowerCase()),
  );
}

/** Resolves once `w` holds `path` undelivered: the change reached the watcher (a pause, a debounce or a busy listener
 *  keeps it). */
async function held(w: Watcher, path: string): Promise<void> {
  await waitUntil(() => holds(w, path));
}

/** Resolves once `w` no longer holds `path`: a held change was undone (created then removed) or delivered. */
async function released(w: Watcher, path: string): Promise<void> {
  await waitUntil(() => !holds(w, path));
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  while (!predicate()) {
    await new Promise((r) => setImmediate(r));
  }
}
