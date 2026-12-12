import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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

function git(cwd: string, ...args: (string | { input: string })[]): string {
  const last = args.at(-1);
  const input = typeof last === "object" ? last.input : undefined;
  const argv = args.filter((arg) => typeof arg === "string");
  return execFileSync("git", argv, { cwd, env: GIT_ENV, encoding: "utf8", input }).trim();
}

/** Whether this git makes reftable repositories (2.45 and later). */
const GIT_REFTABLE = (() => {
  const probe = mkdtempSync(join(tmpdir(), "ffh-reftable-"));
  try {
    execFileSync("git", ["init", "-q", "--ref-format=reftable", probe], {
      stdio: "ignore",
      env: { ...process.env, ...GIT_ENV },
    });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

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

  it("reports the index's entries changing: a file staged, then unstaged, then the index made unreadable", async () => {
    const dir = repo();
    const s = await started(dir, { backend, paths: dir, gitState: true });

    writeFileSync(join(dir, "b.txt"), "1");
    expect(await s.events()).toEqual(["create b.txt"]);
    git(dir, "add", "b.txt");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "write-tree"); // the cache tree extension written, the entries kept
    expect(await s.events()).toEqual([]);
    git(dir, "rm", "-q", "--cached", "b.txt");
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "update-index", "--chmod=+x", "a.txt"); // the mode alone
    expect(await s.events()).toEqual(["git ."]);
    const oid = git(dir, "rev-parse", ":a.txt");
    // a.txt moved to stage 2 with the same mode and object: the stage alone
    git(dir, "update-index", "--index-info", { input: `0 ${"0".repeat(40)}\ta.txt\n100755 ${oid} 2\ta.txt\n` });
    expect(await s.events()).toEqual(["git ."]);
    git(dir, "update-index", "--index-info", { input: `0 ${"0".repeat(40)}\ta.txt\n100755 ${oid} 2\tc.txt\n` });
    expect(await s.events()).toEqual(["git ."]); // the path alone
    writeFileSync(join(dir, ".git", "index"), "not an index"); // one it cannot read: moved when rewritten
    expect(await s.events()).toEqual(["git ."]);
    writeFileSync(join(dir, ".git", "index"), "still not an index");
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

  // format.inc sets SHA-256, which git reads from the repository's own config alone.
  it.each([
    { name: "a commented objectFormat line", config: "# objectformat = sha256\n" },
    { name: "objectFormat set in an included file", config: "[include]\n\tpath = format.inc\n" },
  ])(
    "reads a SHA-1 index as git does with $name: no git move for the index rewritten with the same entries",
    async (row) => {
      const dir = repo();
      writeFileSync(join(dir, ".git", "format.inc"), "[extensions]\n\tobjectFormat = sha256\n");
      appendFileSync(join(dir, ".git", "config"), row.config);
      writeFileSync(join(dir, "a.txt"), "1");
      git(dir, "add", "a.txt");
      const s = await started(dir, { backend, paths: dir, gitState: true });

      git(dir, "update-index", "--index-version", "4");
      expect(await s.events()).toEqual([]);
      git(dir, "rm", "-q", "--cached", "a.txt");
      expect(await s.events()).toEqual(["git ."]);
    },
  );

  it("reports no git move for the index rewritten in another version, and a path renamed in index v4", async () => {
    const dir = repo();
    mkdirSync(join(dir, "dir"));
    for (const name of ["dir/aa.txt", "dir/ab.txt", "dir/b.txt", "top.txt"]) {
      writeFileSync(join(dir, name), name); // names sharing prefixes, as index v4 strips them
    }
    git(dir, "add", ".");
    const s = await started(dir, { backend, paths: dir, gitState: true });

    for (const version of ["4", "3", "2", "4"]) {
      git(dir, "update-index", "--index-version", version);
      expect(await s.events()).toEqual([]);
    }
    const oid = git(dir, "rev-parse", ":dir/ab.txt");
    git(dir, "update-index", "--index-info", {
      input: `0 ${"0".repeat(40)}\tdir/ab.txt\n100644 ${oid} 0\tdir/ac.txt\n`,
    });
    expect(await s.events()).toEqual(["git ."]);
  });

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

  it("reports a git move made just before the roots change, the work tree's top above them", async () => {
    const dir = repo();
    mkdirSync(join(dir, "x"));
    mkdirSync(join(dir, "y"));
    const s = await started(dir, { backend, paths: join(dir, "x"), gitState: true });

    writeFileSync(join(dir, "x", "f.txt"), "1");
    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    s.w.add(join(dir, "y"));
    expect(await s.events()).toEqual(["create x/f.txt", "git ."]);
  });

  it("takes a root added in another work tree as its baseline, then reports that work tree's commits", async () => {
    const first = repo();
    const second = repo();
    const s = await started(join(first, ".."), { backend, paths: first, gitState: true });

    s.w.add(second);
    const added = await s.events();
    git(second, "commit", "-q", "--allow-empty", "-m", "b");
    expect({ added, committed: await s.events() }).toEqual({
      added: [],
      committed: [`git ${relative(join(first, ".."), second)}`],
    });
  });

  it("reports a git move made while starting, the roots changed before the start ended", async () => {
    const dir = repo();
    mkdirSync(join(dir, "x"));
    mkdirSync(join(dir, "y"));
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: join(dir, "x"),
      gitState: true,
      gitignore: false,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    w.start();
    w.add(join(dir, "y")); // while the start task runs
    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    await w.flush();
    expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path) || "."}`))).toEqual(["git ."]);
  });

  it.skipIf(!GIT_REFTABLE)("reports a commit in a reftable repository, and any ref written there", async () => {
    const dir = join(TMP_DIR, `r${dirSeq++}`);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main", "--ref-format=reftable");
    git(dir, "commit", "-q", "--allow-empty", "-m", "a");
    const real = realpathSync(dir);
    const s = await started(real, { backend, paths: real, gitState: true });

    git(real, "commit", "-q", "--allow-empty", "-m", "b");
    expect(await s.events()).toEqual(["git ."]);
    git(real, "tag", "t1");
    expect(await s.events()).toEqual(["git ."]);
  });

  it.skipIf(!GIT_REFTABLE)(
    "watching a reftable repository's linked worktree, reports its HEAD switched to a branch at the same commit",
    async () => {
      const dir = join(TMP_DIR, `r${dirSeq++}`);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main", "--ref-format=reftable");
      git(dir, "commit", "-q", "--allow-empty", "-m", "a");
      git(dir, "branch", "side2");
      const linked = join(TMP_DIR, `l${dirSeq++}`);
      git(dir, "worktree", "add", "-q", "-b", "side", linked);
      const real = realpathSync(linked);
      const s = await started(real, { backend, paths: real, gitState: true });

      git(real, "switch", "-q", "side2"); // HEAD's ref lives in the worktree's own table list
      expect(await s.events()).toEqual(["git ."]);
    },
  );

  it("with a split index, reports an entry its shared index holds being unstaged", async () => {
    const dir = repo();
    utimesSync(join(dir, "a.txt"), 1e9, 1e9); // not racily clean: git moves it to the shared index
    git(dir, "update-index", "--refresh");
    git(dir, "update-index", "--split-index");
    const s = await started(dir, { backend, paths: dir, gitState: true });

    git(dir, "rm", "-q", "--cached", "a.txt"); // recorded in the link extension's deletions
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
