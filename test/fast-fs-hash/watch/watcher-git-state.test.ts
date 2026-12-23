import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { gitIs } from "../_git-version";
import { IN_ONE_TICK } from "../_in-one-tick";
import { replayAskGit, replayGit } from "../_replayed-git";
import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";
import { buildRepo, GIT_ENV, git, gitTemplates } from "./_git-repo";

const TMP_DIR = tmpRoot("watch-git-state");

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

const template = gitTemplates(tmpRoot("watch-git-state-templates"));

/** A work tree with one commit of a.txt on branch main. */
const repo = (dir = join(TMP_DIR, `r${dirSeq++}`)): string => template("repo", buildRepo)(dir);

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

/** What `events` gives after `other`, then `one`, is written to `path`, in turn. */
async function toldOfEach(
  events: () => Promise<string[]>,
  path: string,
  other: string,
  one: string,
): Promise<string[][]> {
  const told: string[][] = [];
  for (let i = 0; i < IN_ONE_TICK; i++) {
    for (const text of [other, one]) {
      writeFileSync(path, text);
      told.push(await events());
    }
  }
  return told;
}

describe.each(WATCH_BACKENDS)("Watcher gitState (%s)", (backend) => {
  it("reports nothing for a ref HEAD does not resolve through, nor for HEAD's ref rewritten or packed with the oid it holds", async () => {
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
  });

  it("reports each move of HEAD once, with no file event: a ref moved back, a commit, a soft reset, a switch, a detach", async () => {
    const dir = repo();
    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    const s = await started(dir, { backend, paths: dir, gitState: true });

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
    replayGit(dir, ["update-index", "--index-info"], {
      env: GIT_ENV,
      input: `0 ${"0".repeat(40)}\ta.txt\n100755 ${oid} 2\ta.txt\n`,
    });
    expect(await s.events()).toEqual(["git ."]);
    replayGit(dir, ["update-index", "--index-info"], {
      env: GIT_ENV,
      input: `0 ${"0".repeat(40)}\ta.txt\n100755 ${oid} 2\tc.txt\n`,
    });
    expect(await s.events()).toEqual(["git ."]); // the path alone
    writeFileSync(join(dir, ".git", "index"), "not an index"); // one it cannot read: moved when rewritten
    expect(await s.events()).toEqual(["git ."]);
    writeFileSync(join(dir, ".git", "index"), "still not an index");
    expect(await s.events()).toEqual(["git ."]);
  });

  it.each<[string, (dir: string) => [string, string, string]]>([
    ["HEAD", () => ["HEAD", "ref: refs/heads/main\n", "ref: refs/heads/side\n"]],
    [
      "HEAD's ref",
      (dir) => ["refs/heads/main", `${git(dir, "rev-parse", "main")}\n`, `${git(dir, "rev-parse", "side")}\n`],
    ],
    [
      "packed-refs",
      (dir) => {
        git(dir, "pack-refs", "--all");
        const packed = readFileSync(join(dir, ".git/packed-refs"), "latin1");
        return ["packed-refs", packed, packed.replace(git(dir, "rev-parse", "main"), git(dir, "rev-parse", "side"))];
      },
    ],
  ])("reports %s written again at the same size as soon as it was read", async (_, writes) => {
    const dir = repo();
    git(dir, "branch", "side");
    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    const [name, one, other] = writes(dir);
    const path = join(dir, ".git", name);
    writeFileSync(path, one);
    const s = await started(dir, { backend, paths: dir, gitState: true });
    const told = await toldOfEach(s.events, path, other, one);
    expect(told).toEqual(told.map(() => ["git ."]));
  });

  it.runIf(gitIs(45)).each([
    ["the shared", ".git/reftable/tables.list"],
    ["its own", ".git/worktrees/linked/reftable/tables.list"],
  ])(
    "in a reftable repository's linked worktree, reports %s table list written again as soon as it was read",
    async (_, name) => {
      const dir = join(TMP_DIR, `r${dirSeq++}`);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main", "--ref-format=reftable");
      git(dir, "commit", "-q", "--allow-empty", "-m", "a");
      const linked = join(dir, "linked");
      git(dir, "worktree", "add", "-q", "-b", "side", linked);
      const real = realpathSync(linked);
      const path = join(dir, name);
      const one = readFileSync(path, "latin1");
      const s = await started(real, { backend, paths: real, gitState: true });
      const told = await toldOfEach(s.events, path, one.replace(".ref", ".REF"), one);
      expect(told).toEqual(told.map(() => ["git ."]));
    },
  );

  const indexKinds: { name: string; init: string[]; index: string }[] = [
    { name: "index v2", init: [], index: "2" },
    { name: "index v3 (an intent-to-add entry)", init: [], index: "3" },
    { name: "index v4", init: [], index: "4" },
    { name: "SHA-256 objects", init: ["--object-format=sha256"], index: "2" },
  ];
  it.each(indexKinds)(
    "reports no git move for git's own index refresh, a staged file's: $name",
    async ({ init, index }) => {
      const real = template(`refresh-${index}-${init.join("")}`, (dir) => {
        git(dir, "init", "-q", "-b", "main", ...init);
        writeFileSync(join(dir, "a.txt"), "1");
        writeFileSync(join(dir, "intent.txt"), "1");
        git(dir, "add", "a.txt");
        git(dir, "add", "-N", "intent.txt");
        git(dir, "commit", "-qm", "a");
        git(dir, "update-index", "--index-version", index);
      })(join(TMP_DIR, `r${dirSeq++}`));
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
    replayGit(dir, ["update-index", "--index-info"], {
      env: GIT_ENV,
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
    const linked = join(TMP_DIR, `l${dirSeq++}`, "linked");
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
    git(second, "commit", "-q", "--allow-empty", "-m", "s"); // a HEAD of its own: first's baseline cannot stand for it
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
    // The baseline is read on its thread; the start ends on a turn of this one, which has none before flush().
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    w.add(join(dir, "y"));
    git(dir, "commit", "-q", "--allow-empty", "-m", "b");
    await w.flush();
    expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path) || "."}`))).toEqual(["git ."]);
  });

  it.runIf(gitIs(45))("reports a commit in a reftable repository, and any ref written there", async () => {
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

  it.runIf(gitIs(45))(
    "watching a reftable repository's linked worktree, reports its HEAD switched to a branch at the same commit",
    async () => {
      const dir = join(TMP_DIR, `r${dirSeq++}`);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main", "--ref-format=reftable");
      git(dir, "commit", "-q", "--allow-empty", "-m", "a");
      git(dir, "branch", "side2");
      const linked = join(TMP_DIR, `l${dirSeq++}`, "linked");
      git(dir, "worktree", "add", "-q", "-b", "side", linked);
      const real = realpathSync(linked);
      const s = await started(real, { backend, paths: real, gitState: true });

      git(real, "switch", "-q", "side2"); // HEAD's ref lives in the worktree's own table list
      expect(await s.events()).toEqual(["git ."]);
    },
  );

  it("with a split index, reports an entry its shared index holds being unstaged", async () => {
    const dir = template("split", (real) => {
      repo(real);
      utimesSync(join(real, "a.txt"), 1e9, 1e9); // not racily clean: git moves it to the shared index
      git(real, "update-index", "--refresh");
      git(real, "update-index", "--split-index");
    })(join(TMP_DIR, `r${dirSeq++}`));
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

describe("Watcher gitState: the work tree where git finds it", () => {
  /** The "git" events a commit in `dir` gives a gitState watcher on `root` under `env`, and git's exit code asked from
   *  `asked`. */
  async function moves(
    dir: string,
    root: string,
    asked: string,
    env: Record<string, string | undefined>,
    gitignore: boolean,
  ) {
    const code = replayAskGit(asked, ["rev-parse", "--show-toplevel"], env).code;
    const s = await started(dir, { paths: root, gitState: true, gitignore, env });
    git(dir, "commit", "-q", "--allow-empty", "-m", "moved");
    return { code, events: (await s.events()).filter((e) => e.startsWith("git ")).length };
  }

  it.each([false, true])(
    "finds none past a ceiling or of another user unless safe.directory names it (gitignore: %s)",
    async (gitignore) => {
      const dir = repo();
      const base = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
      const other = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
      const safe = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
      const inside = join(dir, "in");
      mkdirSync(inside);
      const cells = [
        [inside, inside, {}],
        [inside, inside, { GIT_CEILING_DIRECTORIES: dir }],
        [inside, inside, other],
        [inside, inside, { ...other, ...safe }],
        [join(dir, "missing"), dir, {}], // git cannot start in a missing root: asked from its folder
      ] as const;
      const answers = [];
      for (const [root, asked, cell] of cells) {
        answers.push(await moves(dir, root, asked, { ...base, ...cell }, gitignore));
      }

      expect(answers).toEqual([
        { code: 0, events: 1 },
        { code: 128, events: 0 },
        { code: 128, events: 0 },
        { code: 0, events: 1 },
        { code: 0, events: 1 },
      ]);
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "finds none for a root while a link on its way leads out of the repository, running as when made then (gitignore: %s)",
    async (gitignore) => {
      const dir = repo();
      const out = join(TMP_DIR, `o${dirSeq++}`); // in no repository
      const root = join(dir, "pkg", "r");
      mkdirSync(root, { recursive: true });
      mkdirSync(join(out, "r"), { recursive: true });
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
      const s = await started(dir, { paths: root, gitState: true, gitignore, env });
      const told = async () => {
        await s.events(); // the work tree came or went
        git(dir, "commit", "-q", "--allow-empty", "-m", "seen");
        const running = (await s.events()).filter((e) => e.startsWith("git ")).length;
        return { running, made: await moves(dir, root, root, env, gitignore) };
      };

      const answers = [await told()];
      renameSync(join(dir, "pkg"), join(dir, "was"));
      symlinkSync(out, join(dir, "pkg"));
      answers.push(await told());
      rmSync(join(dir, "pkg"));
      renameSync(join(dir, "was"), join(dir, "pkg"));
      answers.push(await told());

      expect(answers).toEqual([
        { running: 1, made: { code: 0, events: 1 } },
        { running: 0, made: { code: 128, events: 0 } },
        { running: 1, made: { code: 0, events: 1 } },
      ]);
    },
  );

  it.skipIf(process.platform === "win32").each([false, true])(
    "names the repository a link leads the root into by its real path, as git started there does (gitignore: %s)",
    async (gitignore) => {
      const dir = repo();
      const other = repo();
      const tree = join(TMP_DIR, `l${dirSeq++}`);
      git(dir, "worktree", "add", "-q", "-b", "side", tree);
      const module = join(dir, "sub", "module");
      mkdirSync(join(dir, ".git", "modules"));
      git(dir, "init", "-q", "--separate-git-dir", join(dir, ".git", "modules", "m"), module); // as a submodule's
      const to = [join(dir, "sub"), join(tree, "sub"), join(module, "sub")];
      const answers = [];
      for (const [i, folder] of [...to, to[0]].entries()) {
        mkdirSync(folder, { recursive: true });
        const root = join(i === 3 ? other : TMP_DIR, `link${dirSeq++}`); // the last out of one repository into another
        symlinkSync(folder, root);
        const s = await started(TMP_DIR, { paths: root, gitState: true, gitignore, env: GIT_ENV });
        const top = replayAskGit(root, ["rev-parse", "--show-toplevel"], GIT_ENV).out.toString().trim();
        git(root, "commit", "-q", "--allow-empty", "-m", "moved");
        answers.push([top, await s.events()]);
      }

      expect(answers).toEqual(
        [dir, tree, module, dir].map((top) => [realpathSync(top), [`git ${relative(TMP_DIR, realpathSync(top))}`]]),
      );
    },
  );

  it("finds another user's work tree once safe.directory names it, on a running watcher", async () => {
    const dir = repo();
    const global = join(TMP_DIR, `g${dirSeq++}`);
    writeFileSync(global, "");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: global,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
    };
    const s = await started(dir, { paths: dir, gitState: true, env });
    const before = replayAskGit(dir, ["rev-parse", "--show-toplevel"], env).code;
    git(dir, "commit", "-q", "--allow-empty", "-m", "unseen");
    const unseen = await s.events();
    writeFileSync(global, "[safe]\n\tdirectory = *\n");
    await s.events(); // the work tree appears
    git(dir, "commit", "-q", "--allow-empty", "-m", "seen");

    expect([before, unseen, replayAskGit(dir, ["rev-parse", "--show-toplevel"], env).code, await s.events()]).toEqual([
      128,
      [],
      0,
      ["git ."],
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "tells of nothing a shortage of descriptors hides, and of all once past",
    () => {
      // One a watcher follows ignored files of its index in, and another user's that safe.directory names
      const own = repo();
      mkdirSync(join(own, ".git/info"), { recursive: true });
      writeFileSync(join(own, ".git/info/exclude"), "a.txt\n");
      const other = repo();
      const global = join(TMP_DIR, `g${dirSeq++}`);
      writeFileSync(global, "[safe]\n\tdirectory = *\n");
      const otherEnv = { ...GIT_ENV, GIT_CONFIG_GLOBAL: global, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
      // A linked work tree whose `.git` file comes in the shortage, in a repository of sha256 ignoring by a config's file
      const main = join(TMP_DIR, `m${dirSeq++}`);
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main", "--object-format=sha256");
      git(main, "commit", "-q", "--allow-empty", "-m", "first");
      writeFileSync(join(main, "kept"), "");
      git(main, "add", "kept");
      git(main, "commit", "-q", "-m", "second");
      const excludes = join(TMP_DIR, `x${dirSeq++}`);
      writeFileSync(excludes, "ignored\nkept\n");
      git(main, "config", "core.excludesFile", excludes);
      const linked = join(TMP_DIR, `l${dirSeq++}`);
      git(main, "worktree", "add", "-q", "-b", "side", linked);
      const [dotGit, early] = [`${linked}.git`, `${linked}.early`];
      renameSync(join(linked, ".git"), dotGit);
      writeFileSync(early, "");
      const parent = git(main, "rev-parse", "main~");
      // Such a tree below a root too: nothing of the root's moves with it
      const below = join(own, "in");
      git(main, "worktree", "add", "-q", "-b", "below", below);
      const [belowGit, belowEarly, exclude] = [`${own}.git`, `${own}.early`, `${own}.exclude`];
      renameSync(join(below, ".git"), belowGit);
      rmSync(join(below, "kept"));
      writeFileSync(belowEarly, "");
      writeFileSync(exclude, "a.txt\nnone\n");
      const trees = [
        {
          dir: own,
          touches: [join(own, ".git/HEAD"), join(own, ".git/index")],
          renames: [
            [exclude, join(own, ".git/info/exclude")],
            [belowGit, join(below, ".git")],
            [belowEarly, join(below, "early")],
          ],
          writes: [
            [join(own, "a.txt"), "more"],
            [join(below, "ignored"), ""],
            [join(below, "seen"), ""],
          ],
          options: { gitTracked: true, env: GIT_ENV },
        },
        { dir: other, options: { env: otherEnv } },
        {
          dir: linked,
          renames: [
            [dotGit, join(linked, ".git")],
            [early, join(linked, "early")],
          ],
          writes: [
            [join(main, ".git/refs/heads/side"), `${parent}\n`],
            [join(linked, "ignored"), ""],
            [join(linked, "kept"), "more"],
            [join(linked, "seen"), ""],
          ],
          options: { gitTracked: true, env: GIT_ENV },
        },
      ];
      const helper = fileURLToPath(new URL("../_child-process-helper.mjs", import.meta.url));
      const args = ["-c", 'ulimit -n 128 && exec "$0" "$1" "$2"', process.execPath, helper];
      const r = spawnSync("sh", [...args, JSON.stringify({ mode: "watch-shortage", trees })], {
        encoding: "utf8",
        timeout: 20_000,
      });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      const [past, then] = JSON.parse(r.stdout) as string[][][];
      // As `.git` comes, `kept` passes from the tree to the index, told as the OS's events fall: only its write counts
      expect([
        past!.map((events) => events.filter((e) => !e.endsWith(" kept"))),
        then!.map((events) => events.map((e) => e.replace("create kept", "update kept")).sort()),
      ]).toEqual([
        [["create in/early"], [], ["create early", "git ."]],
        [["create in/seen", "update a.txt"], [], ["create seen", "git .", "update kept"]],
      ]);
    },
  );
});
