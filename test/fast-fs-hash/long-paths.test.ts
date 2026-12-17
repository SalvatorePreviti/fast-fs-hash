// Paths past Windows' MAX_PATH (260 units) under a short root: each walker, finder and watcher backend reads them
// as Node's fs does, whatever the system's long-path setting.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

import type { WatchBatch } from "fast-fs-hash";
import {
  countFiles,
  dirStats,
  findNearestFile,
  findProjectRoot,
  GitRepository,
  pruneFiles,
  removeFiles,
  Watcher,
} from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";
import { WATCH_BACKENDS } from "./watch/_backends";

const TMP_DIR = tmpRoot("long-paths");
const SEGMENT = "a-folder-name-of-thirty-units-";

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

interface LongTree {
  root: string;
  deep: string;
  file: string;
}

/** A root holding package.json and marker, and a folder below it whose file f.txt lies past 300 units. */
function longTree(): LongTree {
  const root = join(TMP_DIR, `r${dirSeq++}`);
  let deep = root;
  while (deep.length < 300) {
    deep = join(deep, SEGMENT);
  }
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "marker"), "");
  const file = join(deep, "f.txt");
  writeFileSync(file, "1");
  return { root, deep, file };
}

describe("paths past 260 units", () => {
  it("counts, finds from and prunes a file past them", async () => {
    const t = longTree();
    const counted = await countFiles(t.root, { recursive: true, onlyFiles: true });
    const stats = await dirStats(t.root, { recursive: true, onlyFiles: true });
    const nearest = await findNearestFile(t.deep, "marker");
    const project = await findProjectRoot(t.deep);
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(t.file, hourAgo, hourAgo);
    const pruned = await pruneFiles(t.deep, { maxAgeMs: 60_000, keepNewest: false, dryRun: true }); // enumeration only

    expect({
      counted,
      stats,
      nearest: nearest.path,
      project: project.nearestPackageJson,
      pruned: pruned.deleted,
      deepLength: t.file.length > 300,
    }).toEqual({
      counted: 3,
      stats: { count: 3, files: 3, dirs: 0, others: 0, bytes: 3n },
      nearest: join(t.root, "marker"),
      project: join(t.root, "package.json"),
      pruned: 1,
      deepLength: true,
    });
  });

  it("deletes a file past them, its interval marker beside it", async () => {
    const t = longTree();
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(t.file, hourAgo, hourAgo);
    const policy = { maxAgeMs: 60_000, keepNewest: false, minIntervalMs: 60_000 };

    const first = await pruneFiles(t.deep, policy);
    const again = await pruneFiles(t.deep, policy);

    expect({
      deleted: first.deleted,
      gone: !existsSync(t.file),
      marker: existsSync(join(t.deep, ".fast-fs-hash-prune")),
      again: again.skipped,
    }).toEqual({ deleted: 1, gone: true, marker: true, again: true });
  });

  it("moves a file past them into a folder past them, made as needed", async () => {
    const t = longTree();
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(t.file, hourAgo, hourAgo);
    const moveTo = join(t.deep, "moved", "here");
    const name = basename(t.file);

    const r = await pruneFiles(t.deep, { maxAgeMs: 60_000, keepNewest: false, moveTo });

    expect([r.deleted, r.errors, existsSync(t.file), existsSync(join(moveTo, name))]).toEqual([1, 0, false, true]);
  });

  it("answers a tracked file past them as git does, clean, then modified once rewritten", () => {
    const t = longTree();
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", // git for Windows maps it, as status() does
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd: t.root, env });
    git("init", "-q");
    git("config", "core.longpaths", "true"); // git for Windows' own reach past MAX_PATH
    const minuteAgo = Date.now() / 1000 - 60;
    utimesSync(t.file, minuteAgo, minuteAgo); // the index written after it: its stat trusted
    git("add", "-A");
    git("commit", "-qm", "c");

    const before = new GitRepository({ root: t.root, env }).statusSync([t.file]);
    writeFileSync(t.file, "2");
    const after = new GitRepository({ root: t.root, env }).statusSync([t.file]);

    expect({ before, after }).toEqual({ before: ["clean"], after: ["modified"] });
  });

  it("removes a folder whose files lie past them", async () => {
    const t = longTree();

    const removed = await removeFiles(t.root, { unit: "dir", match: SEGMENT });

    expect({
      deleted: removed.deleted,
      folder: existsSync(join(t.root, SEGMENT)),
      kept: existsSync(join(t.root, "marker")),
    }).toEqual({ deleted: 1, folder: false, kept: true });
  });

  it.each(
    WATCH_BACKENDS.flatMap((backend) => [
      { backend, root: "a tree", paths: (t: LongTree) => t.root, seen: ["create g.txt", "update f.txt"] },
      { backend, root: "a file", paths: (t: LongTree) => t.file, seen: ["update f.txt"] },
    ]),
  )("reports what changes past them as $root root sees it ($backend)", async ({ backend, paths, seen }) => {
    const t = longTree();
    const batches: WatchBatch[] = [];
    const w = new Watcher({ backend, paths: paths(t), onChange: (b) => void batches.push(b) });
    watchers.push(w);
    await w.start().flush();

    writeFileSync(t.file, "22");
    writeFileSync(join(t.deep, "g.txt"), "1");
    await w.flush();

    const events = new Set(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(t.deep, e.path)}`)));
    expect([...events].sort()).toEqual(seen);
  });
});
