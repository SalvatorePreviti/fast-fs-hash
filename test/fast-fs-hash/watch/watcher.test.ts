import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { WatchBackend, WatchBatch, WatchEvent, WatchOptions } from "fast-fs-hash";
import { toComparablePath, watch, Watcher, WatchError } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { DEFAULT_BACKEND, UNSUPPORTED_BACKEND, WATCH_BACKENDS } from "./_backends";
import { renameSync, writeWhole } from "./_fs-steps";
import { git } from "./_git-repo";
import { foldLoadSplits } from "./_load-splits";
import { waitFor } from "./_wait-for";
import {
  TMP_DIR,
  FAST,
  watchers,
  freshDir,
  toPosix,
  sleep,
  startCollect,
  has,
  seenIn,
  netIn,
  CHILD_SCRIPT,
  backendKit,
  useWatchFolders,
} from "./_watcher-kit";

useWatchFolders();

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
  const { label, opts, EVENTS_ON_LOOP } = backendKit(backend);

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
              writeWhole(join(dir, "second.txt"), "x", TMP_DIR); // its batch arrives while this one is held open
              await firstHeld;
            }
            --inFlight;
          },
        }),
      );
      watchers.push(w);
      await w.start().flush();
      const signal = await startCollect(opts({ paths: dir })); // unheld: its delivery says the OS reported it

      writeWhole(join(dir, "first.txt"), "x", TMP_DIR);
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
      for (let i = 0; i < 64; ++i) {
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

  it.each([
    { change: "unread", rulesRead: false },
    { change: "read as it ran short", rulesRead: true },
  ])(
    "swaps to polling with a rule change of a gitTracked watcher $change, then applies it, still reporting a tracked file it ignores",
    ({ rulesRead }) => {
      const dir = freshDir();
      writeFileSync(join(dir, "x.txt"), "1");
      writeFileSync(join(dir, ".gitignore"), "");
      git(dir, "init", "-q");
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "c");
      const args = JSON.stringify({ mode: "watch-limit-tracked", dir, past: 100, rulesRead });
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
    },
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
