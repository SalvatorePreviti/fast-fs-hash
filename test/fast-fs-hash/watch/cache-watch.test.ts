import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

afterEach(async () => {
  await Promise.all(watchers.splice(0).map((w) => w.close()));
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

    cache.closeWatcher();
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
    ["invalidateAll()", "open()", runOpen],
    ["invalidateAll()", "overwrite()", runOverwrite],
    ["invalidate([file])", "open()", runOpen],
    ["invalidate([file])", "overwrite()", runOverwrite],
  ])("keeps an %s made while an %s re-checking every file is in flight", async (how, _op, run) => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    write(a, "a");
    const cache = new FileHashCache({ cachePath: join(TMP_DIR, "c11.fsh"), files: [a], rootPath: dir, version: 1 });
    await baseline(cache);
    cache.invalidateAll();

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
});
