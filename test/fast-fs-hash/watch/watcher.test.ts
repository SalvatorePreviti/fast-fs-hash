import { fork } from "node:child_process";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { WatchError, Watcher, watch } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch");

// Poll fast in tests so scans + debounce settle well within the timeout.
const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100 } as const;

/** True on platforms that have an OS-event backend (else `default` falls back to poll). */
const HAS_NATIVE_BACKEND = ["darwin", "linux", "win32", "freebsd", "openbsd"].includes(process.platform);

/** Modes to exercise the full suite against: the platform's native backend
 *  (`polling: false`) and the portable poll one (`polling: true`). */
const POLLING_MODES = [false, true] as const;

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

const CHILD_SCRIPT = join(__dirname, "..", "_child-process-helper.mjs");

for (const polling of POLLING_MODES) {
  const label = polling ? "poll" : "default";
  const opts = (extra?: Partial<WatchOptions>): WatchOptions => ({ polling, ...FAST, ...extra });

  /** Fork a child that starts a watcher, then report whether it exited unprompted. */
  async function childExitsOnItsOwn(watchArgs: Record<string, unknown>): Promise<boolean> {
    const dir = freshDir();
    const child = fork(CHILD_SCRIPT, [JSON.stringify({ mode: "watch-ref", dir, polling, ...watchArgs })]);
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

      await sleep(120);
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

    it("ignores RegExp-matched paths (filtered in JS)", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ignore: [/\.log$/] }));

      writeFileSync(join(dir, "debug.log"), "log");
      writeFileSync(join(dir, "keep.txt"), "keep");

      await waitFor(() => has(batches, join(dir, "keep.txt"), "create"));
      expect(has(batches, join(dir, "debug.log"))).toBe(false);
    });
  });

  describe(`Watcher [${label}] — files-set signal mode`, () => {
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
      await sleep(60);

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
      await sleep(60);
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

      // Spread writes across the window (< debounceMs apart) so the timer re-arms.
      for (let i = 1; i <= 4; i++) {
        writeFileSync(file, "x".repeat(i + 3));
        await sleep(8);
      }

      await waitFor(() => has(batches, file, "update"));
      await sleep(120);
      // Cross-scan events for one path collapse to a single coalesced update.
      const count = batches.reduce((n, b) => n + b.events.filter((e) => e.path === toPosix(file)).length, 0);
      expect(count).toBeLessThanOrEqual(2);
    });

    it("each batch has at most one event per path", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir, ...SLOW }));
      writeFileSync(join(dir, "z.txt"), "a");
      await waitFor(() => batches.length > 0);
      await sleep(80);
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
      await sleep(60);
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
      await sleep(60); // let the new root baseline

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
      await sleep(120);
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
      await sleep(80);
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

    it("reports its polling state", () => {
      const w = new Watcher(opts({ paths: freshDir() }));
      watchers.push(w);
      expect(w.polling).toBe(polling || !HAS_NATIVE_BACKEND);
    });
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

      await sleep(30);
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

    it("reports descendant create/delete when a populated dir is renamed", async () => {
      const dir = freshDir();
      const src = join(dir, "src");
      mkdirSync(src);
      writeFileSync(join(src, "a.txt"), "1");
      const batches = await startCollect(opts({ paths: dir }));

      const dst = join(dir, "dst");
      renameSync(src, dst);

      // The moved file must surface under its new path, and the old path must go.
      await waitFor(() => has(batches, join(dst, "a.txt"), "create"));
      expect(has(batches, join(dst, "a.txt"), "create")).toBe(true);
      expect(has(batches, join(src, "a.txt"), "delete")).toBe(true);
    });
  });

  describe(`Watcher [${label}] — async delivery & errors`, () => {
    it("serializes an async onChange — batches never overlap", async () => {
      const dir = freshDir();
      let inFlight = 0;
      let maxConcurrent = 0;
      let calls = 0;
      const w = new Watcher(
        opts({
          paths: dir,
          onChange: async () => {
            calls++;
            inFlight++;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            await sleep(40); // hold the "build" open
            inFlight--;
          },
        })
      );
      watchers.push(w);
      await w.start();

      // Fire several bursts while the first async handler is still running.
      for (let i = 0; i < 5; i++) {
        writeFileSync(join(dir, `f${i}.txt`), "x");
        await sleep(15);
      }
      await waitFor(() => calls >= 2 && inFlight === 0, 4000);
      expect(maxConcurrent).toBe(1); // never overlapped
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
        const w = new Watcher(
          opts({
            paths: dir,
            onChange: async () => {
              throw new Error("boom, nobody listening");
            },
            // deliberately NO onError
          })
        );
        watchers.push(w);
        await w.start();
        writeFileSync(join(dir, "x.txt"), "1");
        await sleep(120);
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

      w.pause();
      expect(w.paused).toBe(true);
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "b.txt"), "1");
      await sleep(80); // would have been delivered by now if not paused
      expect(batches.length).toBe(0);

      w.resume();
      expect(w.paused).toBe(false);
      await waitFor(() => has(batches, join(dir, "a.txt"), "create") && has(batches, join(dir, "b.txt"), "create"));
      expect(batches.length).toBe(1); // everything buffered arrives as a single batch
    });

    it("create then delete while paused cancels out", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];

      w.pause();
      const transient = join(dir, "tmp.txt");
      writeFileSync(transient, "1");
      await sleep(40);
      rmSync(transient);
      await sleep(40);
      writeFileSync(join(dir, "keep.txt"), "1");
      w.resume();

      await waitFor(() => has(batches, join(dir, "keep.txt"), "create"));
      expect(has(batches, transient)).toBe(false);
    });

    it("flush() force-delivers buffered events without lifting the pause", async () => {
      const dir = freshDir();
      const batches = await startCollect(opts({ paths: dir }));
      const w = watchers[watchers.length - 1];

      w.pause();
      writeFileSync(join(dir, "a.txt"), "1");
      await sleep(60); // let the backend observe it; nothing delivered while paused
      expect(batches.length).toBe(0);
      w.flush();
      await waitFor(() => has(batches, join(dir, "a.txt"), "create"));
      expect(w.paused).toBe(true); // still paused after the forced flush

      writeFileSync(join(dir, "b.txt"), "1"); // continues buffering
      await sleep(60);
      expect(has(batches, join(dir, "b.txt"))).toBe(false);
      w.resume();
      await waitFor(() => has(batches, join(dir, "b.txt"), "create"));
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

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => calls === 1); // first onChange is now in flight, awaiting the gate
    writeFileSync(join(dir, "b.txt"), "1"); // buffered while delivering
    await sleep(60);

    w.close(); // close while the async onChange is still pending
    release(); // let it settle — the buffered batch must not be delivered
    await sleep(80);
    expect(calls).toBe(1);
  });

  it("closing many poll watchers with scans in flight tears down cleanly (no UAF)", async () => {
    // Regression: backend handles (pollTimer_/scanDoneAsync_) carry `.data ==
    // backend`, but were closed with the Watcher close cb → type-confusion
    // use-after-free that corrupted the backend and crashed scan_done_cb_.
    const dirs = Array.from({ length: 20 }, () => freshDir());
    const ws = dirs.map((d) => {
      const w = new Watcher({ polling: true, pollIntervalMs: 1, debounceMs: 1, paths: d });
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

    writeFileSync(join(dir, "a.txt"), "1");
    await waitFor(() => closed);
    // A second change must not resurrect the closed watcher or crash.
    writeFileSync(join(dir, "b.txt"), "2");
    await sleep(60);
    expect(w.closed).toBe(true);
  });

  it("late-rejecting async onChange after close() does not throw uncaught", async () => {
    const dir = freshDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const w = new Watcher({
      ...FAST,
      paths: dir,
      onChange: async () => {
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
      await sleep(60); // onChange is now awaiting the gate
      w.close();
      release();
      await sleep(80);
      expect(uncaught).toEqual([]); // the post-close rejection was swallowed
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });
});

describe("watcher API surface", () => {
  it("polling reflects whether the poll fallback is in use", () => {
    const w = new Watcher({ paths: TMP_DIR });
    watchers.push(w);
    expect(w.polling).toBe(!HAS_NATIVE_BACKEND); // default resolves to a native backend where one exists

    const forced = new Watcher({ paths: TMP_DIR, polling: true });
    watchers.push(forced);
    expect(forced.polling).toBe(true); // forced poll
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
    await sleep(80);
    expect(has(batches, join(dir, "hide.secret"))).toBe(false);
  });

  it("maxQueue bounds a blocked async-iterator and flags overflow", async () => {
    // Poll backend + generous spacing so each write is its own batch (FSEvents
    // would coalesce them), making the drop-past-maxQueue path deterministic.
    const dir = freshDir();
    const w = new Watcher({
      polling: true,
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
    await sleep(60);
    w.close();
    await iterate;

    expect(collected.some((b) => b.overflow)).toBe(true); // a drop surfaced as overflow
    expect(collected.length).toBeLessThanOrEqual(3); // first + <= maxQueue drained after the gate
  });
});
