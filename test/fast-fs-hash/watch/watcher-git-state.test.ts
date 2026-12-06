import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch-git-state");

let dirSeq = 0;
const watchers: Watcher[] = [];
const outside: string[] = [];

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(watchers.splice(0).map((w) => w.close()));
  rmSync(TMP_DIR, { recursive: true, force: true });
  for (const dir of outside.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** git with no user or system config, a fixed identity. */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

/** A work tree with one commit of a.txt on branch main. */
function repo(dir = join(TMP_DIR, `r${dirSeq++}`)): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "1");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-qm", "a");
  return realpathSync(dir);
}

/** A started watcher and its events since the last read, each "<type> <path from dir>" ("." for dir itself),
 *  delivered by flush() alone (a 10 s debounce). */
async function started(dir: string, options: WatchOptions): Promise<{ w: Watcher; events: () => Promise<string[]> }> {
  const batches: WatchBatch[] = [];
  const w = new Watcher({
    gitignore: false,
    debounceMs: 10_000,
    maxDebounceMs: 10_000,
    ...options,
    onChange: (b) => void batches.push(b),
  });
  watchers.push(w);
  await w.start().flush();
  const events = async (): Promise<string[]> => {
    await w.flush();
    return batches
      .splice(0)
      .flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/") || "."}`))
      .sort();
  };
  return { w, events };
}

describe.each(WATCH_BACKENDS)("Watcher gitState (%s)", (backend) => {
  it("reports each move of HEAD once, with no file event, and nothing for a ref HEAD does not resolve through nor for HEAD's ref rewritten or packed with the oid it holds", async () => {
    const dir = repo();
    git(dir, "branch", "side");
    const s = await started(dir, { backend, paths: dir, gitState: true });
    expect(await s.events()).toEqual([]);

    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "update-ref", "refs/heads/side", "HEAD");
    expect(await s.events()).toEqual([]);
    git(dir, "update-ref", "refs/heads/main", "HEAD");
    expect(await s.events()).toEqual([]);
    git(dir, "pack-refs", "--all");
    expect(await s.events()).toEqual([]);
    git(dir, "update-ref", "refs/heads/main", "HEAD~1");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "commit", "-q", "--allow-empty", "-m", "b2");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "reset", "-q", "--soft", "HEAD~1");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "switch", "-q", "-c", "other");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "checkout", "-q", "--detach");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "commit", "-q", "--allow-empty", "-m", "c");
    expect(await s.events()).toEqual(["git ."]);
  });

  it("reports the index's entries changing: a file staged, then unstaged", async () => {
    const dir = repo();
    const s = await started(dir, { backend, paths: dir, gitState: true });

    writeFileSync(join(dir, "b.txt"), "1");
    expect(await s.events()).toEqual(["create b.txt"]);
    git(dir, "add", "b.txt");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "rm", "-q", "--cached", "b.txt");
    expect(await s.events()).toEqual(["git ."]);
  });

  const indexKinds: { name: string; init: string[]; index: string }[] = [
    { name: "index v2", init: [], index: "2" },
    { name: "index v3 (an intent-to-add entry)", init: [], index: "3" },
    { name: "index v4", init: [], index: "4" },
    { name: "SHA-256 objects", init: ["--object-format=sha256"], index: "2" },
  ];
  it.each(indexKinds)(
    "reports no git move for git's own index refresh, a staged file's: $name",
    async ({ init, index }) => {
      const dir = join(TMP_DIR, `r${dirSeq++}`);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main", ...init);
      writeFileSync(join(dir, "a.txt"), "1");
      writeFileSync(join(dir, "intent.txt"), "1");
      git(dir, "add", "a.txt");
      git(dir, "add", "-N", "intent.txt");
      git(dir, "commit", "-qm", "a");
      git(dir, "update-index", "--index-version", index);
      const real = realpathSync(dir);
      const s = await started(real, { backend, paths: real, gitState: true });

      writeFileSync(join(real, "a.txt"), "22");
      git(real, "status", "--porcelain");
      git(real, "status", "--porcelain");
      expect(await s.events()).toEqual(["update a.txt"]);
      git(real, "add", "a.txt");
      expect(await s.events()).toEqual(["git ."]);
    },
  );

  it("names the work tree's top for a root below it, once for two roots in it", async () => {
    const dir = repo();
    mkdirSync(join(dir, "x"));
    mkdirSync(join(dir, "y"));
    const s = await started(dir, { backend, paths: [join(dir, "x"), join(dir, "y")], gitState: true });

    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await s.events()).toEqual(["git ."]);
  });

  it("watching a linked worktree, reports its own HEAD's moves, not the main work tree's", async () => {
    const dir = repo();
    const linked = join(TMP_DIR, `l${dirSeq++}`);
    git(dir, "worktree", "add", "-q", "-b", "linked", linked);
    const real = realpathSync(linked);
    const s = await started(real, { backend, paths: real, gitState: true });

    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await s.events()).toEqual([]);
    git(real, "commit", "-q", "--allow-empty", "-m", "c");
    expect(await s.events()).toEqual(["git ."]);
  });

  it("reports no git event without gitState", async () => {
    const dir = repo();
    const s = await started(dir, { backend, paths: dir });

    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    writeFileSync(join(dir, "a.txt"), "22"); // positive control: the watcher delivers
    expect(await s.events()).toEqual(["update a.txt"]);
  });

  it("reports a work tree made at a root outside any, its commits, and its .git removed", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ffh-git-state-")));
    outside.push(dir);
    const s = await started(dir, { backend, paths: dir, gitState: true });

    git(dir, "init", "-q", "-b", "main");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "commit", "-q", "--allow-empty", "-m", "a");
    expect(await s.events()).toEqual(["git ."]);
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    expect(await s.events()).toEqual(["git ."]);
  });

  it("changesSince merges git moves into one git event; a filter is not asked about it", async () => {
    const dir = repo();
    const asked: string[] = [];
    const s = await started(dir, {
      backend,
      paths: dir,
      gitState: true,
      filter: (path) => {
        asked.push(path);
        return false;
      },
    });
    const clock = s.w.clock;

    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "commit", "-q", "--allow-empty", "-m", "c");
    expect(await s.events()).toEqual(["git ."]);
    writeFileSync(join(dir, "a.txt"), "22");
    expect(await s.events()).toEqual([]); // the filter drops the file's
    expect(asked).toEqual([join(dir, "a.txt").replaceAll("\\", "/")]);
    expect(s.w.changesSince(clock).events.map((e) => `${e.type} ${relative(dir, e.path) || "."}`)).toEqual(["git ."]);
  });
});
