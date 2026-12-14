import { execFileSync } from "node:child_process";
import { lutimesSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Worker } from "node:worker_threads";

import type { WatchBatch } from "fast-fs-hash";
import { getWatchEventsSince, writeWatchSnapshot } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch-snap");
let seq = 0;

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

function freshDir(): string {
  const d = join(TMP_DIR, `d${seq++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function toPosix(p: string): string {
  return process.platform === "win32" ? p.replaceAll("\\", "/") : p;
}

function has(batch: WatchBatch, path: string, type: string): boolean {
  const want = toPosix(path);
  return batch.events.some((e) => e.path === want && e.type === type);
}

describe("writeWatchSnapshot / getWatchEventsSince", () => {
  it("returns the snapshot path from writeWatchSnapshot", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "a.txt"), "a");
    const snap = join(TMP_DIR, "s0.snap");
    const returned = await writeWatchSnapshot(dir, snap);
    expect(returned).toBe(resolve(snap));
  });

  it("reports no changes immediately after a snapshot", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "b.txt"), "b");
    const snap = join(TMP_DIR, "s1.snap");
    await writeWatchSnapshot(dir, snap);

    const batch = await getWatchEventsSince(dir, snap);
    expect(batch.events.length).toBe(0);
    expect(batch.overflow).toBe(false);
  });

  it("reports a write under every followed symlink path that reaches it", async () => {
    const dir = freshDir();
    const root = join(dir, "root");
    const target = join(dir, "t");
    mkdirSync(root);
    mkdirSync(target);
    writeFileSync(join(target, "a.txt"), "1");
    symlinkSync(target, join(root, "L"));
    symlinkSync(target, join(root, "M"));
    const snap = join(TMP_DIR, "s-alias.snap");
    await writeWatchSnapshot(root, snap, { followSymlinks: true });

    writeFileSync(join(target, "a.txt"), "22");
    const batch = await getWatchEventsSince(root, snap, { followSymlinks: true });

    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`).sort()).toEqual([
      "update L/a.txt",
      "update M/a.txt",
    ]);
  });

  it("reports a symlink in the tree, not followed, as a file: made, pointed elsewhere, removed", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "bb.txt"), "bb");
    symlinkSync("a.txt", join(dir, "kept"));
    symlinkSync("a.txt", join(dir, "moved"));
    const at = new Date(2001, 0, 1); // a whole second lutimes sets exactly, the old link's and the new one's
    lutimesSync(join(dir, "moved"), at, at);
    symlinkSync("a.txt", join(dir, "gone"));
    const snap = join(TMP_DIR, "s-unfollowed.snap");
    await writeWatchSnapshot(dir, snap);

    rmSync(join(dir, "moved"));
    symlinkSync("bb.txt", join(dir, "moved")); // a longer target: Linux reuses the inode within one mtime tick
    lutimesSync(join(dir, "moved"), at, at); // as a re-point within one tick of the clock leaves it
    rmSync(join(dir, "gone"));
    symlinkSync("missing", join(dir, "made"));
    const batch = await getWatchEventsSince(dir, snap);

    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`).sort()).toEqual([
      "create made",
      "delete gone",
      "update moved",
    ]);
  });

  it("reports a write to the file a symlink root points at", async () => {
    const dir = freshDir();
    const target = join(dir, "target.txt");
    const link = join(dir, "link");
    writeFileSync(target, "a");
    symlinkSync(target, link);
    const snap = join(TMP_DIR, "s-link.snap");
    await writeWatchSnapshot(link, snap);

    writeFileSync(target, "a-much-longer-content");
    const batch = await getWatchEventsSince(link, snap);

    expect(batch.events.map((e) => `${e.type} ${e.path}`)).toEqual([`update ${toPosix(link)}`]);
  });

  it("detects create / update / delete since the snapshot", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a");
    writeFileSync(b, "b");

    const snap = join(TMP_DIR, "s2.snap");
    await writeWatchSnapshot(dir, snap);

    writeFileSync(a, "a-much-longer-content"); // update (size differs)
    rmSync(b); // delete
    const c = join(dir, "c.txt");
    writeFileSync(c, "c"); // create

    const batch = await getWatchEventsSince(dir, snap);
    expect(has(batch, a, "update")).toBe(true);
    expect(has(batch, b, "delete")).toBe(true);
    expect(has(batch, c, "create")).toBe(true);
    expect(batch.events.length).toBe(3);
  });

  it("gives each created or updated file its size and mtimeMs with alwaysStat, and no stats without it", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    const c = join(dir, "c.txt");
    writeFileSync(a, "a");
    writeFileSync(b, "b");
    const snap = join(TMP_DIR, "s-stat.snap");
    await writeWatchSnapshot(dir, snap);

    writeFileSync(a, "a-much-longer-content");
    rmSync(b);
    writeFileSync(c, "");
    const statted = await getWatchEventsSince(dir, snap, { alwaysStat: true });
    const plain = await getWatchEventsSince(dir, snap);

    const seen = (batch: WatchBatch) =>
      batch.events
        .map((e) => ({ type: e.type, path: e.path, size: e.size, mtimeMs: e.mtimeMs }))
        .sort((x, y) => (x.path < y.path ? -1 : 1));
    const stats = (type: string, file: string) => {
      const s = statSync(file);
      return { type, path: toPosix(file), size: s.size, mtimeMs: s.mtimeMs };
    };
    expect({ statted: seen(statted), plain: plain.events.map((e) => Object.keys(e)) }).toEqual({
      statted: [
        stats("update", a),
        { type: "delete", path: toPosix(b), size: undefined, mtimeMs: undefined },
        stats("create", c),
      ],
      plain: [
        ["path", "type", "isDir"],
        ["path", "type", "isDir"],
        ["path", "type", "isDir"],
      ],
    });
  });

  it("applies ignore, ignoreRules and the node_modules/.git defaults", async () => {
    const dir = freshDir();
    for (const f of ["node_modules", ".git", "deep", "out"]) {
      mkdirSync(join(dir, f), { recursive: true });
    }
    const snap = join(TMP_DIR, "s3.snap");
    const options = { ignore: [join(dir, "out")], ignoreRules: ["*.log"], gitignore: false };
    await writeWatchSnapshot(dir, snap, options);

    for (const f of ["node_modules/x.js", ".git/HEAD", "deep/a.log", "out/o.js", "kept.txt"]) {
      writeFileSync(join(dir, f), "x");
    }

    const batch = await getWatchEventsSince(dir, snap, options);
    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`)).toEqual(["create kept.txt"]);
  });

  it("lists only the files within depth below the root", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    const snap = join(TMP_DIR, "depth.snap");
    await writeWatchSnapshot(dir, snap, { depth: 1 });

    for (const f of ["top.txt", "a/x.txt", "a/b/y.txt"]) {
      writeFileSync(join(dir, f), "x");
    }

    const batch = await getWatchEventsSince(dir, snap, { depth: 1 });
    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`).sort()).toEqual([
      "create a/x.txt",
      "create top.txt",
    ]);
  });

  it("reads git's ignore files by default", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, ".gitignore"), "gen/\n");
    writeFileSync(join(dir, "sub", ".gitignore"), "*.tmp\n");
    const snap = join(TMP_DIR, "s6.snap");
    await writeWatchSnapshot(dir, snap);

    for (const f of ["gen/a.js", "sub/b.tmp", "c.tmp", "node_modules/d.js"]) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "x");
    }

    const batch = await getWatchEventsSince(dir, snap);
    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`).sort()).toEqual([
      "create c.tmp",
      "create node_modules/d.js",
    ]);
  });

  it("never reads a symlinked .gitignore, under any followed path to its folder", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "t"));
    writeFileSync(join(dir, "rules.txt"), "*.log\n");
    symlinkSync("../rules.txt", join(dir, "t", ".gitignore"));
    symlinkSync(join(dir, "t"), join(dir, "L"));
    symlinkSync(join(dir, "t"), join(dir, "M"));
    const snap = join(TMP_DIR, "s7.snap");
    await writeWatchSnapshot(dir, snap, { followSymlinks: true });

    writeFileSync(join(dir, "t", "a.log"), "x");
    const batch = await getWatchEventsSince(dir, snap, { followSymlinks: true });

    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`).sort()).toEqual([
      "create L/a.log",
      "create M/a.log",
      "create t/a.log",
    ]);
  });

  it("reads git's global config from the calling thread's process.env, a worker's own included", async () => {
    const dir = freshDir();
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(dir, "ign"), "*.tmp\n");
    writeFileSync(join(dir, "cfg"), `[core]\n\texcludesFile = ${toPosix(join(dir, "ign"))}\n`); // `\` escapes in git's config
    writeFileSync(join(repo, "a.tmp"), "x");
    writeFileSync(join(repo, "b.txt"), "x");
    const script = resolve(import.meta.dirname, "..", "_worker-thread-helper.mjs");

    const worker = new Worker(script, {
      workerData: { mode: "snapshot-events", dir: repo },
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, "cfg") },
    });
    const reply = await new Promise<{ paths: string[] }>((r, j) => worker.once("message", r).once("error", j));
    await worker.terminate();

    expect(reply.paths).toEqual(["b.txt"]);
  });

  it("finds git's config by the env option, not process.env", async () => {
    const dir = freshDir();
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(dir, "ign"), "*.tmp\n");
    writeFileSync(join(dir, "cfg"), `[core]\n\texcludesFile = ${toPosix(join(dir, "ign"))}\n`);
    const env = { GIT_CONFIG_GLOBAL: join(dir, "cfg") };
    const snap = join(dir, "s.snap");
    await writeWatchSnapshot(repo, snap, { env });
    writeFileSync(join(repo, "a.tmp"), "x");
    writeFileSync(join(repo, "b.txt"), "x");

    const batch = await getWatchEventsSince(repo, snap, { env });

    expect(batch.events.map((e) => `${e.type} ${toPosix(relative(repo, e.path))}`)).toEqual(["create b.txt"]);
  });

  it.skipIf(process.platform === "win32")(
    "never opens a .gitignore that is a FIFO, as nothing writes to it",
    async () => {
      const dir = freshDir();
      mkdirSync(join(dir, ".git"));
      mkdirSync(join(dir, "sub"));
      execFileSync("mkfifo", [join(dir, "sub", ".gitignore")]);
      const snap = join(TMP_DIR, "s8.snap");
      await writeWatchSnapshot(dir, snap);

      writeFileSync(join(dir, "sub", "a.log"), "x");
      const batch = await getWatchEventsSince(dir, snap);

      expect(batch.events.map((e) => `${e.type} ${toPosix(relative(dir, e.path))}`)).toEqual(["create sub/a.log"]);
    },
  );

  it("returns an empty batch (not the raw events) when filter drops everything", async () => {
    // Regression: `postProcessBatch(...) ?? native` used to fall back to the
    // UNFILTERED native batch when every event was filtered out.
    const dir = freshDir();
    const snap = join(TMP_DIR, "s5.snap");
    await writeWatchSnapshot(dir, snap);

    writeFileSync(join(dir, "a.log"), "1");
    writeFileSync(join(dir, "b.log"), "2");

    // gitignore off: the checkout holding the fixture ignores *.log itself.
    const batch = await getWatchEventsSince(dir, snap, { gitignore: false, filter: (path) => !path.endsWith(".log") });
    expect(batch.events.length).toBe(0);
    expect(batch.paths.length).toBe(0);
    expect(batch.overflow).toBe(false);
  });

  it("treats a missing snapshot as everything-created", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "only.txt"), "1");
    const batch = await getWatchEventsSince(dir, join(TMP_DIR, "does-not-exist.snap"));
    expect(has(batch, join(dir, "only.txt"), "create")).toBe(true);
  });

  it("treats a corrupt/garbage snapshot as everything-created (no crash)", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "only.txt"), "1");
    const snap = join(TMP_DIR, "corrupt.snap");
    writeFileSync(snap, Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x42, 0x42, 0x42]));
    const batch = await getWatchEventsSince(dir, snap);
    expect(has(batch, join(dir, "only.txt"), "create")).toBe(true);
  });

  it("keeps a consumer's change to one no-change result out of the next", async () => {
    const dir = freshDir();
    const snap = join(TMP_DIR, "shared.snap");
    writeFileSync(join(dir, "stable.txt"), "1");
    await writeWatchSnapshot(dir, snap);

    const first = await getWatchEventsSince(dir, snap);
    Array.prototype.push.call(first.paths, "MUTATED");
    Array.prototype.push.call(first.events, { path: "MUTATED", type: "create", isDir: false });

    const second = await getWatchEventsSince(dir, snap);
    expect({ paths: second.paths, events: second.events }).toEqual({ paths: [], events: [] });
  });

  it("emits absolute forward-slash paths", async () => {
    const dir = freshDir();
    const snap = join(TMP_DIR, "s4.snap");
    await writeWatchSnapshot(dir, snap);
    writeFileSync(join(dir, "p.txt"), "1");
    const batch = await getWatchEventsSince(dir, snap);
    const p = batch.events[0].path;
    expect(p.includes("\\")).toBe(false);
    expect(p.endsWith("/p.txt")).toBe(true);
  });
});
