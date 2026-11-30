import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { WatchBatch, Watcher } from "fast-fs-hash";
import { FileHashCache, toComparablePath, watch } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "cache-watch");
const FAST = { pollIntervalMs: 15, debounceMs: 10, maxDebounceMs: 100 } as const;

let seq = 0;
let epoch = 1700000000;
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

/** Write with an explicit, monotonically increasing mtime — guarantees a stat change. */
function write(path: string, content: string): void {
  writeFileSync(path, content);
  const t = new Date(++epoch * 1000);
  utimesSync(path, t, t);
}

function freshDir(): string {
  const d = join(TMP_DIR, `d${seq++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

/** Open the cache, write to establish/refresh the baseline, releasing the lock. */
async function baseline(cache: FileHashCache): Promise<void> {
  const session = await cache.open();
  await session.write();
}

/** Open and close the cache, answering the open's status. */
async function openStatus(cache: FileHashCache): Promise<string> {
  const s = await cache.open();
  const status = s.status;
  s.close();
  return status;
}

/** Watch the cache, wait for the watcher's baseline, then re-open: a clean cache whose changes come from events. */
async function watchSettled(cache: FileHashCache, options: Parameters<FileHashCache["watch"]>[0]): Promise<Watcher> {
  const w = cache.watch(options).watcher as Watcher;
  watchers.push(w);
  await w.flush();
  await baseline(cache);
  return w;
}

describe("FileHashCache.watch()", () => {
  it("invalidates the cache when a tracked file changes", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    write(a, "a");
    write(b, "b");

    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c1.fsh"), files: [a, b], rootPath: dir, version: 1 });
    await baseline(cache);
    expect(cache.needsOpen).toBe(false);

    await watchSettled(cache, FAST);
    expect(cache.needsOpen).toBe(false);

    write(a, "a-changed-longer");
    await waitFor(() => cache.needsOpen);
    expect(cache.needsOpen).toBe(true);
  });

  it("sees a change made between the last open and watch() at the next open", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c1b.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    write(a, "a-changed-longer");
    const w = cache.watch(FAST).watcher as Watcher;
    watchers.push(w);
    await w.flush();

    const session = await cache.open();
    try {
      expect(session.status).toBe("changed");
    } finally {
      session.close();
    }
  });

  it("has removed fsevents' barrier folder once closeWatcher() resolves", async () => {
    const tmp = join(freshDir(), "tmp");
    mkdirSync(tmp);
    const ours = () =>
      existsSync(join(tmp, "fast-fs-hash-barrier"))
        ? readdirSync(join(tmp, "fast-fs-hash-barrier")).filter((n) => n.startsWith(`${process.pid}-`)).length
        : 0;
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp; // where fsevents makes its barrier folder
    try {
      const dir = freshDir();
      const a = join(dir, "a.txt");
      write(a, "a");
      const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c1d.fsh"), files: [a], rootPath: dir, version: 1 });
      const w = await watchSettled(cache, FAST);
      const held = ours();
      await cache.closeWatcher();
      const afterClose = ours();
      await cache.closeWatcher(); // nothing watched

      expect({ held, afterClose }).toEqual({ held: w.backend === "fsevents" ? 1 : 0, afterClose: 0 });
    } finally {
      if (before === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = before;
      }
    }
  });

  it("sees a change made after closeWatcher() at the next open", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c1c.fsh"), files: [a], rootPath: dir, version: 1 });
    await watchSettled(cache, FAST);
    void cache.closeWatcher();

    write(a, "a-changed-longer");
    const session = await cache.open();
    try {
      expect(session.status).toBe("changed");
    } finally {
      session.close();
    }
  });

  it("keeps a change for the next open when the write of its session fails", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c1d.fsh"), files: [a], rootPath: dir, version: 1 });
    const w = await watchSettled(cache, FAST);

    write(a, "a-changed-longer");
    await w.flush();
    const first = await cache.open();
    expect(first.status).toBe("changed");
    const aborted = new AbortController();
    aborted.abort();
    expect(await first.write({ signal: aborted.signal })).toBe(false);

    const second = await cache.open();
    try {
      expect(second.status).toBe("changed");
    } finally {
      second.close();
    }
  });

  it("keeps a change for the next open when an open is cancelled", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c1e.fsh"), files: [a], rootPath: dir, version: 1 });
    const w = await watchSettled(cache, FAST);

    write(a, "a-changed-longer");
    await w.flush();
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await cache.open(aborted.signal);
    expect(cancelled.status).toBe("lockFailed");
    cancelled.close();

    const next = await cache.open();
    try {
      expect(next.status).toBe("changed");
    } finally {
      next.close();
    }
  });

  it("forwards batches to an optional onChange listener", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c2.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    let seen = 0;
    await watchSettled(cache, { ...FAST, onChange: () => seen++ });

    write(a, "a-changed-longer");
    await waitFor(() => seen > 0);
    expect(seen).toBeGreaterThan(0);
  });

  it("forwards a changed file's size and mtimeMs to onChange with alwaysStat", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c2s.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);
    const batches: WatchBatch[] = [];
    const w = await watchSettled(cache, { ...FAST, alwaysStat: true, onChange: (b) => batches.push(b) });

    writeFileSync(a, "a-changed-longer");
    await w.flush();

    const s = statSync(a);
    expect(batches.flatMap((b) => b.events).at(-1)).toEqual({
      path: toComparablePath(a),
      type: "update",
      isDir: false,
      size: s.size,
      mtimeMs: s.mtimeMs,
    });
  });

  it("awaits an async onChange, so handlers never overlap", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c2a.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    let inFlight = 0;
    let maxInFlight = 0;
    let done = 0;
    const w = cache.watch({
      ...FAST,
      onChange: async () => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await sleep(60);
        --inFlight;
        ++done;
      },
    }).watcher as Watcher;
    watchers.push(w);

    for (let i = 0; i < 4; i++) {
      write(a, `a-${i}-${"x".repeat(i + 1)}`);
      await sleep(20); // faster than the handler: batches must queue, not overlap
    }
    await w.flush(); // every batch delivered and every handler settled
    expect({ maxInFlight, ran: done > 0 }).toEqual({ maxInFlight: 1, ran: true });
  });

  it("routes an async onChange rejection to onError instead of crashing the process", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c2b.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    const errors: Error[] = [];
    await watchSettled(cache, {
      ...FAST,
      onChange: async () => {
        throw new Error("handler boom");
      },
      onError: (e) => {
        errors.push(e);
      },
    });

    write(a, "a-changed-longer");
    await waitFor(() => errors.length > 0);
    expect(errors[0].message).toBe("handler boom");
  });

  it("does not invalidate for files outside the tracked set", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const untracked = join(dir, "untracked.txt");
    write(a, "a");
    write(untracked, "u");

    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c3.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    const w = await watchSettled(cache, FAST);

    write(untracked, "untracked-changed-longer");
    await w.flush();
    expect(cache.needsOpen).toBe(false);
  });

  it("keeps the watched set in sync with configure({ files })", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    write(a, "a");
    write(b, "b");

    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c4.fsh"), files: [a, b], rootPath: dir, version: 1 });
    await baseline(cache);

    const w = await watchSettled(cache, FAST);

    // Narrow the tracked set to just `a` — the watcher should follow.
    cache.configure({ files: [a] });
    expect(w.files).toEqual([toComparablePath(a)]);
    await baseline(cache); // re-establish a clean baseline after the config change
    await w.flush();

    write(b, "b-changed-longer"); // no longer tracked → must not invalidate
    await w.flush();
    expect(cache.needsOpen).toBe(false);

    write(a, "a-changed-longer"); // still tracked → invalidates
    await waitFor(() => cache.needsOpen);
    expect(cache.needsOpen).toBe(true);
  });

  it("stays lock-safe: the cache can open/write while the watcher is active", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c5.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    await watchSettled(cache, FAST);

    // A full open→write cycle while the watcher is live must not deadlock.
    write(a, "a-changed-longer");
    await waitFor(() => cache.needsOpen);
    const session = await cache.open();
    await session.write();
    expect(cache.needsOpen).toBe(false);
  });

  it("exposes the active watcher and guards against double-watching", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c6.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    expect(cache.watcher).toBeNull();
    const w = cache.watch(FAST).watcher as Watcher;
    watchers.push(w);
    expect(cache.watcher).toBe(w);

    expect(() => cache.watch(FAST)).toThrow(/already watching/i);

    void cache.closeWatcher();
    expect(w.closed).toBe(true);
    expect(cache.watcher).toBeNull();

    // After closing, watch() may be called again.
    const w2 = cache.watch(FAST).watcher as Watcher;
    watchers.push(w2);
    expect(cache.watcher).toBe(w2);
  });

  it("does not lose a change that lands while the cache is locked (open/write)", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c8.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    await watchSettled(cache, FAST);
    expect(cache.watcher?.paused).toBe(false);

    // An unpaused watcher on the same file signals that the change reached the OS feed.
    let seen = false;
    const signal = watch({ ...FAST, files: [a], onChange: () => (seen = true) });
    watchers.push(signal);
    await signal.flush();

    // Hold the lock, then change the file while locked — the watcher is paused.
    const session = await cache.open();
    expect(cache.watcher?.paused).toBe(true); // paused for the whole locked window
    write(a, "a-changed-while-locked");
    await waitFor(() => seen);

    await session.write(); // persists + resets dirty, then releases the lock
    expect(cache.watcher?.paused).toBe(false);
    await cache.watcher?.flush();
    expect(cache.needsOpen).toBe(true);
  });

  it("a change flushed out while the cache is locked survives the write in flight", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c10.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);
    // No debounce fires within the test: the change arrives only through flush().
    const watcher = await watchSettled(cache, { pollIntervalMs: 15, debounceMs: 60_000, maxDebounceMs: 60_000 });

    const session = await cache.open();
    const writing = session.write();
    write(a, "a-changed-while-locked");
    await watcher.flush();
    await writing;

    expect(cache.needsOpen).toBe(true);
  });

  it("preserves a manual invalidate() that lands during an in-flight write()", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    write(a, "a");
    write(b, "b");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c9.fsh"), files: [a, b], rootPath: dir, version: 1 });
    await baseline(cache);
    expect(cache.needsOpen).toBe(false);

    const session = await cache.open();
    const writing = session.write(); // async — _recordWriteSuccess runs when it settles
    cache.invalidate([b]); // manual invalidate mid-write must survive the write's dirty reset
    await writing;

    expect(cache.needsOpen).toBe(true); // b is still dirty; not silently cleared
  });

  const runOpen = (cache: FileHashCache) => cache.open().then((s) => s.close());
  const runOverwrite = (cache: FileHashCache) => cache.overwrite().then(() => undefined);
  it.each([
    ["invalidateAll()", "open()", "all files", runOpen],
    ["invalidateAll()", "overwrite()", "all files", runOverwrite],
    ["invalidate([file])", "open()", "all files", runOpen],
    ["invalidate([file])", "overwrite()", "all files", runOverwrite],
    ["invalidate([file])", "open()", "the file", runOpen],
    ["invalidate([file])", "overwrite()", "the file", runOverwrite],
    ["invalidate([file])", "open()", "the file, a watcher vouching for the rest", runOpen],
  ])("keeps an %s made while an %s is in flight that re-checks %s", async (how, _op, before, run) => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c11.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);
    if (before === "all files") {
      cache.invalidateAll();
    } else {
      if (before !== "the file") {
        (await watchSettled(cache, FAST)).pause();
      }
      cache.invalidate([a]);
    }

    const running = run(cache);
    if (how === "invalidateAll()") {
      cache.invalidateAll();
    } else {
      cache.invalidate([a]);
    }
    await running;

    expect(cache.needsOpen).toBe(true);
  });

  it("watches extraFiles alongside the tracked set", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const cfg = join(dir, "config.json"); // not cache-tracked
    write(a, "a");
    write(cfg, "{}");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c7.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);

    const changed: string[] = [];
    const w = await watchSettled(cache, {
      ...FAST,
      extraFiles: [cfg],
      onChange: (batch) => changed.push(...batch.paths),
    });
    expect(w.files).toContain(toComparablePath(cfg));

    write(cfg, '{"changed":true}');
    await waitFor(() => changed.some((p) => p.endsWith("/config.json")));
    // The extra file is under the cache root, so it marks the cache stale too.
    await waitFor(() => cache.needsOpen);
    expect(cache.needsOpen).toBe(true);
  });

  it("reuse-from-disk: watch() before the first open adopts the disk file set", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");

    // Establish a cache tracking `a` on disk.
    const cachePath = join(TMP_DIR, "reuse.fsh");
    const seed = new FileHashCache({ cachePath, files: [a], rootPath: dir, version: 1 });
    await baseline(seed);

    // Fresh cache in reuse-from-disk mode (no files); watch BEFORE the first open.
    const cache = new FileHashCache({ cachePath, rootPath: dir, version: 1 });
    const w = cache.watch(FAST).watcher as Watcher;
    watchers.push(w);
    expect(w.files).toEqual([]); // nothing adopted yet → watcher set is empty
    await w.flush();

    // open() adopts [a] from disk and must sync the watched set.
    const session = await cache.open();
    session.close();
    await waitFor(() => (w.files ?? []).some((p) => p.endsWith("/a.txt")));
    expect(cache.needsOpen).toBe(false);

    // A change to the adopted, now-watched file invalidates the cache.
    write(a, "a-changed-longer");
    await waitFor(() => cache.needsOpen);
    expect(cache.needsOpen).toBe(true);
  });
  it("while its baselined watcher vouches for the files, open() re-checks only what was invalidated", async () => {
    const dir = freshDir();
    const [a, b, c] = ["a.txt", "b.txt", "c.txt"].map((n) => join(dir, n));
    for (const f of [a, b, c]) {
      write(f, f);
    }
    const cache = new FileHashCache({
      cachePath: join(TMP_DIR, "t1.fsh"),
      files: [a, b, c],
      rootPath: dir,
      version: 1,
    });
    const w = await watchSettled(cache, FAST);
    w.pause(); // no event reaches the cache: only what is invalidated by hand counts
    const statuses: string[] = [];
    write(a, "a, unseen");
    statuses.push(await openStatus(cache)); // nothing invalidated: nothing re-checked
    write(b, "b, unseen");
    cache.invalidate([c]);
    statuses.push(await openStatus(cache)); // c re-checked, unchanged
    cache.invalidate([c]);
    const overwriting = cache.overwrite(); // accounts for c
    cache.invalidate([b]); // made after the overwrite started: still to re-check
    await overwriting;
    write(c, "c, unseen after the overwrite");
    statuses.push(await openStatus(cache)); // b re-checked, unchanged since the overwrite; c not
    w.resume();
    expect(statuses).toEqual(["upToDate", "upToDate", "upToDate"]);
  });

  it("a watcher closed directly vouches for nothing: open() re-checks every entry, and the cache can watch again", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "t2.fsh"), files: [a], rootPath: dir, version: 1 });
    const w = await watchSettled(cache, FAST);
    void w.close();
    write(a, "a, after the watcher closed");
    const seen = { watching: cache.watching, watcher: cache.watcher, status: await openStatus(cache) };
    const again = cache.watch(FAST).watcher as Watcher;
    watchers.push(again);
    expect([seen, cache.watching]).toEqual([{ watching: false, watcher: null, status: "changed" }, true]);
  });

  it("watch() marks every file for the next open at once", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "t5.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);
    const clean = cache.needsOpen;
    watchers.push(cache.watch(FAST).watcher as Watcher);
    expect([clean, cache.needsOpen]).toEqual([false, true]);
  });

  it("an open() that waited for another instance's lock holds its watcher's events while it holds the lock", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cachePath = join(TMP_DIR, "t6.fsh");
    const cache = new FileHashCache({ cachePath, files: [a], rootPath: dir, version: 1 });
    const w = await watchSettled(cache, FAST);
    const other = await new FileHashCache({ cachePath, files: [a], rootPath: dir, version: 1 }).open();
    setTimeout(() => other.close(), 15);
    const session = await cache.open();
    const whileHeld = w.paused;
    session.close();
    expect([whileHeld, w.paused]).toEqual([true, false]);
  });

  it("a new cache path re-checks every entry of that file, whatever the watcher saw", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a, as the other file knows it");
    const other = join(TMP_DIR, "t3-other.fsh");
    await baseline(new FileHashCache({ cachePath: other, files: [a], rootPath: dir, version: 1 }));
    write(a, "a, changed before the watch");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "t3.fsh"), files: [a], rootPath: dir, version: 1 });
    await watchSettled(cache, FAST);
    cache.cachePath = other;
    expect(await openStatus(cache)).toBe("changed");
  });

  it("a watch() started while the cache is locked holds its events until the lock is released", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "t4.fsh"), files: [a], rootPath: dir, version: 1 });
    const session = await cache.open();
    const w = cache.watch(FAST).watcher as Watcher;
    watchers.push(w);
    const whileLocked = w.paused;
    session.close();
    expect([whileLocked, w.paused]).toEqual([true, false]);
  });
});
