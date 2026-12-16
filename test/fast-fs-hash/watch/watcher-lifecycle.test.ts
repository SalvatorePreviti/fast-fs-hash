import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { WatchBatch } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_BACKEND, WATCH_BACKENDS } from "./_backends";
import { renameSync } from "./_fs-steps";
import { waitFor } from "./_wait-for";
import {
  watchers,
  freshDir,
  toPosix,
  startCollect,
  has,
  errorCode,
  CHILD_SCRIPT,
  backendKit,
  useWatchFolders,
} from "./_watcher-kit";

useWatchFolders();

for (const backend of WATCH_BACKENDS) {
  const { label, opts, childExitsOnItsOwn } = backendKit(backend);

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
}

describe("Watcher.close() [poll] — its walk's listings", () => {
  it("waits for the folders other threads are listing for the walk it ends", () => {
    const dir = freshDir();
    for (let i = 0; i < 400; ++i) {
      mkdirSync(join(dir, `folder${i}`));
      writeFileSync(join(dir, `folder${i}`, "f.txt"), "1");
    }
    const args = { mode: "poll-close-early", dir, rounds: 300 };
    // What a listing reads once its walk is gone holds no valid pointer: malloc fills the memory it frees.
    const env = { ...process.env, MallocScribble: "1", MALLOC_PERTURB_: "165" };

    const r = spawnSync(process.execPath, [CHILD_SCRIPT, JSON.stringify(args)], {
      env,
      encoding: "utf8",
      timeout: 20_000,
    });

    expect({ status: r.status, signal: r.signal }).toEqual({ status: 0, signal: null });
  });
});
