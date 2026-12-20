import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { hasHugeFiles, HUGE, writeSparse } from "../_sparse-file";
import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";

const TMP_DIR = tmpRoot("watch-snapshot");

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

function files(dir: string, entries: Record<string, string>): void {
  for (const [name, text] of Object.entries(entries)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** A started watcher and its events, each "<type> <path from dir>" (a folder's with a trailing slash). */
async function started(dir: string, options: WatchOptions): Promise<{ w: Watcher; events: () => string[] }> {
  const batches: WatchBatch[] = [];
  const w = new Watcher({ gitignore: false, ...options, onChange: (b) => void batches.push(b) });
  watchers.push(w);
  await w.start().flush();
  const events = (): string[] =>
    batches
      .splice(0)
      .flatMap((b) =>
        b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}${e.isDir ? "/" : ""}`),
      )
      .sort();
  return { w, events };
}

describe.each(WATCH_BACKENDS)("Watcher snapshot (%s)", (backend) => {
  it("reports at start each file created, changed or deleted since the snapshot, once, and watches on", async () => {
    const dir = freshDir();
    files(dir, { "a.txt": "1", "b.txt": "1", "kept.txt": "1", "sub/c.txt": "1" });
    const snap = join(freshDir(), "w.snap");
    const before = await started(dir, { backend, paths: dir });
    await before.w.writeSnapshot(snap);
    await before.w.close();

    files(dir, { "a.txt": "22", "new.txt": "1", "sub/d.txt": "1" });
    rmSync(join(dir, "b.txt"));
    rmSync(join(dir, "sub/c.txt"));
    const after = await started(dir, { backend, paths: dir, snapshot: snap });
    const atStart = after.events();
    files(dir, { "kept.txt": "22" });
    await after.w.flush();

    expect({ atStart, then: after.events() }).toEqual({
      atStart: ["create new.txt", "create sub/d.txt", "delete b.txt", "delete sub/c.txt", "update a.txt"],
      then: ["update kept.txt"],
    });
  });

  it("reports nothing at start for a tree unchanged since the snapshot, given as bytes or as a path", async () => {
    const dir = freshDir();
    files(dir, { "a.txt": "1", "sub/b.txt": "1" });
    const snap = join(freshDir(), "w.snap");
    const before = await started(dir, { backend, paths: dir });
    const bytes = await before.w.writeSnapshot();
    await before.w.writeSnapshot(snap);
    await before.w.close();

    const fromBytes = await started(dir, { backend, paths: dir, snapshot: bytes });
    const fromPath = await started(dir, { backend, paths: dir, snapshot: snap });

    expect([bytes instanceof Uint8Array, fromBytes.events(), fromPath.events()]).toEqual([true, [], []]);
  });

  it("reports a change delivered before the snapshot not again, and one made after it", async () => {
    const dir = freshDir();
    files(dir, { "a.txt": "1", "b.txt": "1" });
    const before = await started(dir, { backend, paths: dir });
    files(dir, { "a.txt": "22" });
    await before.w.flush();
    const delivered = before.events();
    const bytes = await before.w.writeSnapshot();
    files(dir, { "b.txt": "22" });
    await before.w.close();

    const after = await started(dir, { backend, paths: dir, snapshot: bytes });

    expect({ delivered, atStart: after.events() }).toEqual({ delivered: ["update a.txt"], atStart: ["update b.txt"] });
  });

  it("delivers every change the snapshot holds before writeSnapshot() resolves", async () => {
    const dir = freshDir();
    const before = await started(dir, { backend, paths: dir, debounceMs: 60_000, maxDebounceMs: 60_000 });
    files(dir, { "a.txt": "1" });
    await before.w.flush();
    files(dir, { "b.txt": "1" });
    const bytes = await before.w.writeSnapshot();
    const delivered = before.events();
    await before.w.close();

    const after = await started(dir, { backend, paths: dir, snapshot: bytes });
    const atStart = after.events();

    expect({ delivered, atStart }).toEqual({ delivered: ["create a.txt", "create b.txt"], atStart: [] });
  });

  it("reports at start only under the paths both the snapshot's and the new watcher's roots watch", async () => {
    const base = freshDir();
    const [a, b, c] = ["a", "b", "c"].map((name) => join(base, name));
    files(base, { "a/x.txt": "1", "b/x.txt": "1", "b/y.txt": "1", "c/x.txt": "1" });
    const before = await started(base, { backend, paths: [a, b] });
    const bytes = await before.w.writeSnapshot();
    await before.w.close();

    files(base, { "a/x.txt": "22", "b/x.txt": "22", "c/x.txt": "22", "c/new.txt": "1" });
    rmSync(join(b, "y.txt"));
    const after = await started(base, { backend, paths: [b, c], snapshot: bytes });

    expect(after.events()).toEqual(["delete b/y.txt", "update b/x.txt"]);
  });

  it("reports folders created and deleted since the snapshot with directories: true", async () => {
    const dir = freshDir();
    files(dir, { "gone/a.txt": "1", "kept/a.txt": "1" });
    const before = await started(dir, { backend, paths: dir, directories: true });
    const bytes = await before.w.writeSnapshot();
    await before.w.close();

    rmSync(join(dir, "gone"), { recursive: true });
    files(dir, { "made/a.txt": "1" });
    const after = await started(dir, { backend, paths: dir, directories: true, snapshot: bytes });

    expect(after.events()).toEqual(["create made/", "create made/a.txt", "delete gone/", "delete gone/a.txt"]);
  });

  it("starts as without a snapshot, reporting it through onError, when the snapshot cannot be read", async () => {
    const dir = freshDir();
    files(dir, { "a.txt": "1" });
    const errors: string[] = [];
    const onError = (e: Error & { code?: string }) => void errors.push(e.code ?? e.message);
    const missing = await started(dir, { backend, paths: dir, snapshot: join(dir, "missing.snap"), onError });
    const garbage = await started(dir, { backend, paths: dir, snapshot: new Uint8Array([1, 2, 3]), onError });
    const empty = await started(dir, { backend, paths: dir, snapshot: new Uint8Array(0), onError });
    files(dir, { "a.txt": "22" });
    await missing.w.flush();
    await garbage.w.flush();
    await empty.w.flush();

    expect({ errors, missing: missing.events(), garbage: garbage.events(), empty: empty.events() }).toEqual({
      errors: ["ESNAPSHOT", "ESNAPSHOT", "ESNAPSHOT"],
      missing: ["update a.txt"],
      garbage: ["update a.txt"],
      empty: ["update a.txt"],
    });
  });

  it.skipIf(!hasHugeFiles).each([
    ["starts as a snapshot", "FSHW2", "cannot read the watch snapshot"],
    ["is no snapshot, told by its first bytes alone", "", "not a watch snapshot, or written by another version"],
  ])("starts as without a snapshot when its file, longer than memory holds, %s", async (_name, head, message) => {
    const dir = freshDir();
    const snapshot = join(TMP_DIR, "huge.snap");
    writeSparse(snapshot, HUGE, head);
    files(dir, { "a.txt": "1" });
    const errors: string[] = [];
    const onError = (e: Error & { code?: string }) => void errors.push(`${e.code} ${e.message.split(" /")[0]}`);
    const { w, events } = await started(dir, { backend, paths: dir, snapshot, onError });
    files(dir, { "a.txt": "22" });
    await w.flush();

    expect({ errors, events: events() }).toEqual({ errors: [`ESNAPSHOT ${message}`], events: ["update a.txt"] });
  });
});

describe.each(WATCH_BACKENDS)("Watcher getWatched (%s)", (backend) => {
  it("lists every watched file, folders only with directories: true, up to the changes delivered before the call", async () => {
    const dir = freshDir();
    const other = freshDir();
    files(dir, { "a.txt": "1", "gone.txt": "1", "sub/b.txt": "1", "node_modules/x.js": "1" });
    files(other, { "listed.txt": "1", "unlisted.txt": "1" });
    const options = { backend, paths: dir, files: [join(other, "listed.txt")], ignore: ["**/node_modules/**"] };
    const plain = (await started(dir, options)).w;
    const dirs = (await started(dir, { ...options, directories: true })).w;
    files(dir, { "new.txt": "1" });
    rmSync(join(dir, "gone.txt"));
    const names = (paths: string[]) => paths.map((p) => relative(TMP_DIR, p).replaceAll("\\", "/")).sort();
    const listed = join(other, "listed.txt");
    const filesWatched = [listed, join(dir, "a.txt"), join(dir, "new.txt"), join(dir, "sub/b.txt")];

    expect([names(await plain.getWatched()), names(await dirs.getWatched())]).toEqual([
      names(filesWatched),
      names([...filesWatched, dir, join(dir, "sub")]),
    ]);
  });
});

describe("Watcher snapshot options", () => {
  it("starts without a snapshot taken with other directories or followSymlinks options, reporting ESNAPSHOT", async () => {
    const dir = freshDir();
    files(dir, { "a.txt": "1", "sub/b.txt": "1" });
    const before = await started(dir, { paths: dir, directories: true });
    const bytes = await before.w.writeSnapshot();
    await before.w.close();
    const errors: string[] = [];
    const onError = (e: Error & { code?: string }) => void errors.push(e.code ?? e.message);

    const noDirs = await started(dir, { paths: dir, snapshot: bytes, onError });
    const follow = await started(dir, {
      paths: dir,
      directories: true,
      followSymlinks: true,
      snapshot: bytes,
      onError,
    });
    const same = await started(dir, { paths: dir, directories: true, snapshot: bytes, onError });

    expect([errors, noDirs.events(), follow.events(), same.events()]).toEqual([["ESNAPSHOT", "ESNAPSHOT"], [], [], []]);
  });

  it("starts without a snapshot taken with other ignore rules, reporting ESNAPSHOT, so no ignored file comes as created", async () => {
    const dir = freshDir();
    files(dir, { "a.txt": "1", "dist/x.js": "1" });
    const before = await started(dir, { paths: dir, ignore: ["dist"] });
    const bytes = await before.w.writeSnapshot();
    await before.w.close();
    const errors: string[] = [];
    const onError = (e: Error & { code?: string }) => void errors.push(e.code ?? e.message);

    const other = await started(dir, { paths: dir, snapshot: bytes, onError });
    const same = await started(dir, { paths: dir, ignore: ["dist"], snapshot: bytes, onError });

    expect([errors, other.events(), same.events()]).toEqual([["ESNAPSHOT"], [], []]);
  });

  it("polling, a change a leading-edge listener makes while writeSnapshot() waits is reported live or at the restore", async () => {
    const missed: number[] = [];
    for (let round = 0; round < 6; ++round) {
      // the copy racing a second scan: rounds make the old order's loss show in one run
      const dir = freshDir();
      let w: Watcher | undefined;
      const delivered: string[] = [];
      w = new Watcher({
        gitignore: false,
        backend: "poll",
        paths: dir,
        leading: true,
        onChange: (b) => {
          delivered.push(...b.events.map((e) => `${e.type} ${relative(dir, e.path)}`));
          if (b.events.some((e) => e.path.endsWith("a.txt"))) {
            files(dir, { "y.txt": "1" });
            void w?.flush(); // a second scan, started from inside the first one's delivery
          }
        },
      });
      watchers.push(w);
      await w.start().flush();
      files(dir, { "a.txt": "1" });
      const bytes = await w.writeSnapshot();
      await w.close();

      const after = await started(dir, { backend: "poll", paths: dir, snapshot: bytes });
      if (![...delivered, ...after.events()].includes("create y.txt")) {
        missed.push(round);
      }
    }

    expect(missed).toEqual([]);
  });

  it.each(WATCH_BACKENDS)("reports no delete for a root added right after start, restored (%s)", async (backend) => {
    const base = freshDir();
    files(base, { "a/x.txt": "1", "b/y.txt": "1" });
    const [a, b] = [join(base, "a"), join(base, "b")];
    const before = await started(base, { backend, paths: [a, b] });
    const bytes = await before.w.writeSnapshot();
    await before.w.close();

    const batches: string[] = [];
    const w = new Watcher({
      gitignore: false,
      backend,
      paths: a,
      snapshot: bytes,
      onChange: (batch) => void batches.push(...batch.events.map((e) => `${e.type} ${relative(base, e.path)}`)),
    });
    watchers.push(w);
    w.start().add(b);
    await w.flush();

    expect(batches).toEqual([]);
  });

  it("refuses since together with a snapshot", () => {
    expect(() => new Watcher({ paths: freshDir(), since: 0, snapshot: new Uint8Array() })).toThrow(TypeError);
  });

  it("rejects writeSnapshot() and getWatched() before start and once closed", async () => {
    const dir = freshDir();
    const idle = new Watcher({ paths: dir });
    const w = (await started(dir, { paths: dir })).w;
    await w.close();

    await expect(idle.writeSnapshot()).rejects.toThrow("not started");
    await expect(idle.getWatched()).rejects.toThrow("not started");
    await expect(w.writeSnapshot()).rejects.toThrow("closed");
    await expect(w.getWatched()).rejects.toThrow("closed");
  });
});
