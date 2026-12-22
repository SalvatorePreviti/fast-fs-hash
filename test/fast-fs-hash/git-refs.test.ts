import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import type { GitRef, GitWorktree } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { gitIs } from "./_git-version";
import { keeper, madeIn } from "./_kept";
import { askGit, askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-refs");
const isWindows = process.platform === "win32";

type Env = Record<string, string | undefined>;

/** No user or system config, no variable of the calling git. */
function envOf(more: Env = {}): Env {
  const env: Env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_")) {
      env[name] = undefined;
    }
  }
  const who = { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@a", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@a" };
  return { ...env, ...who, HOME: TMP_DIR, XDG_CONFIG_HOME: TMP_DIR, GIT_CONFIG_NOSYSTEM: "1", ...more };
}

const ENV = envOf();

function git(cwd: string, ...args: string[]): string {
  return runGit(cwd, args, { env: ENV }).toString().trimEnd();
}

/** git's output, null when it fails. */
function gitSays(cwd: string, env: Env, ...args: string[]): string | null {
  const { code, out } = askGitSync(cwd, args, { env });
  return code === 0 ? out.toString() : null;
}

const oidOf = (cwd: string, name: string, env = ENV): string | null =>
  gitSays(cwd, env, "rev-parse", "--verify", "--quiet", name)?.trimEnd() ?? null;

/** The target of a ref git for-each-ref leaves out, or lists by another name. */
const targetOf = (cwd: string, name: string, env = ENV): string | null =>
  gitSays(cwd, env, "symbolic-ref", "--quiet", name)?.trimEnd() ?? null;

const LIST = ["for-each-ref", "--format=%(objectname) %(refname) %(symref)"];
const TREES = ["worktree", "list", "--porcelain", "-z"];

const gitLists = (cwd: string, prefix: string, env = ENV) => listed(gitSays(cwd, env, ...LIST, prefix));
const gitTrees = (cwd: string, env = ENV) => trees(gitSays(cwd, env, ...TREES));

function listed(text: string | null): GitRef[] | null {
  return (
    text
      ?.split("\n")
      .slice(0, -1)
      .map((line) => {
        const [oid, name, target] = line.split(" ");
        return { name: name!, oid: oid!, target: target || null };
      }) ?? null
  );
}

function trees(text: string | null): GitWorktree[] | null {
  return (
    text
      ?.split("\0\0")
      .slice(0, -1)
      .map((record) => {
        const fields = new Map(
          record.split("\0").map((line): [string, string] => {
            const space = line.indexOf(" ");
            return space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
          }),
        );
        const head = fields.get("HEAD");
        return {
          path: fields.get("worktree")!,
          head: head === undefined || /^0+$/.test(head) ? null : head,
          branch: fields.get("branch") ?? null,
          bare: fields.has("bare"),
          detached: fields.has("detached"),
          locked: fields.get("locked") ?? null,
          prunable: fields.has("prunable"),
        };
      }) ?? null
  );
}

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

const { kept, shared } = keeper(import.meta.filename);
let dirSeq = 0;

/** A repository with one commit on main, and that commit. */
function repo(...init: string[]): { dir: string; git: string; oid: string } {
  const dir = join(madeIn(TMP_DIR), `r${dirSeq++}`);
  git(TMP_DIR, "init", "-q", "-b", "main", ...init, dir);
  git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  return { dir, git: join(dir, ".git"), oid: git(dir, "rev-parse", "HEAD") };
}

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const NAMES = [
  "HEAD",
  "@",
  "main",
  "heads/main",
  "refs/heads/main",
  "feat/a",
  "feat-x",
  "feat",
  "v1",
  "both",
  "light",
  "origin",
  "origin/main",
  "origin/HEAD",
  "stash",
  "ORIG_HEAD",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "refs/worktree/w",
  "worktree/w",
  "refs/bisect/bad",
  "main-worktree/HEAD",
  "main-worktree/refs/worktree/w",
  "worktrees/lk/HEAD",
  "worktrees/lk/refs/worktree/w",
  "worktrees/none/HEAD",
  "worktrees/lk/refs/heads/main",
  "packed-then-loose",
  "packed-then-deleted",
  "none",
  "refs/heads/none",
  "config",
  "index",
  "heads",
  "refs",
  "a..b",
  "/main",
  "refs/heads/main/",
  "refs//heads/main",
  "",
];
const PREFIXES = [
  "refs/",
  "refs",
  "refs/heads",
  "refs/heads/",
  "refs/heads/feat",
  "refs/heads/feat/a",
  "refs/tags/",
  "refs/worktree",
  "refs/bisect/",
  "refs/remotes/origin/HEAD",
  "refs/none",
  "heads",
  "refs/../refs",
];

/** Each answer for the repository cwd (or env) names against git's own, through the Sync calls. `gone`: a ref names an
 *  object that is not there, which git rev-parse alone gives the id of. */
async function expectAsGit(cwd: string, env = ENV, names = NAMES, prefixes = PREFIXES, gone = false): Promise<void> {
  const asks = async (args: readonly string[], input?: string): Promise<string | null> => {
    const { code, out } = await askGit(cwd, args, { env, input });
    return code === 0 ? out.toString() : null;
  };
  const [oids, every, head, worktrees, ...lists] = await Promise.all([
    asks(["cat-file", "--batch-check=%(objectname)", "-z"], names.map((name) => `${name}\0`).join("")),
    asks([...LIST, "refs/"]),
    asks(["symbolic-ref", "--quiet", "HEAD"]),
    asks(TREES),
    ...prefixes.map((prefix) => asks([...LIST, prefix])),
  ]);
  const repository = new GitRepository({ root: cwd, env });
  const found = repository.refsSync(names)!;
  const said = gone
    ? names.map((name) => oidOf(cwd, name, env))
    : oids!.split("\n").map((line) => (line.includes(" ") ? null : line)); // "NAME missing"
  expect(found.map((ref, at) => [names[at], ref?.oid ?? null])).toEqual(names.map((name, at) => [name, said[at]]));
  const targets = new Map(listed(every)!.map(({ name, target }) => [name, target]));
  targets.set("HEAD", head?.trimEnd() ?? null);
  for (const ref of found) {
    if (ref?.name.startsWith("refs/") || ref?.name === "HEAD") {
      const target = targets.get(ref.name);
      expect([ref.name, ref.target]).toEqual([ref.name, target === undefined ? targetOf(cwd, ref.name, env) : target]);
    }
  }
  for (const [at, prefix] of prefixes.entries()) {
    expect([prefix, repository.refListSync({ prefix })]).toEqual([prefix, listed(lists[at]!)]);
  }
  expect(repository.worktreesSync()).toEqual(trees(worktrees));
}

const STORES: [name: string, ...init: string[]][] = [["files, SHA-1"], ["files, SHA-256", "--object-format=sha256"]];
if (gitIs(45)) {
  STORES.push(["reftable, SHA-1", "--ref-format=reftable"]);
  STORES.push(["reftable, SHA-256", "--ref-format=reftable", "--object-format=sha256"]);
}

describe.each(STORES)("a repository's refs in %s, as git gives them", (name, ...init) => {
  let dir = "";
  let linked: string[] = [];

  beforeAll(() => {
    ({ dir, linked } = shared(name, () => {
      const linked: string[] = [];
      const dir = repo(...init).dir;
      git(dir, "commit", "-q", "--allow-empty", "-m", "two");
      const update = (name: string, at = "main"): string => git(dir, "update-ref", name, at);
      for (const name of ["refs/heads/feat/a", "refs/heads/feat/b", "refs/heads/packed-then-deleted"]) {
        update(name);
      }
      update("refs/heads/packed-then-loose", "main~1");
      git(dir, "tag", "v1", "-m", "annotated");
      git(dir, "tag", "light", "main~1");
      git(dir, "tag", "both", "main~1");
      update("refs/heads/both");
      update("refs/remotes/origin/main", "main~1");
      git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(dir, "pack-refs", "--all");
      update("refs/heads/feat-x");
      update("refs/heads/packed-then-loose");
      git(dir, "update-ref", "-d", "refs/heads/packed-then-deleted");
      update("refs/stash", "main~1");
      update("ORIG_HEAD", "main~1");
      update("refs/worktree/w");
      update("refs/bisect/bad");
      git(dir, "symbolic-ref", "refs/heads/dangling", "refs/heads/nowhere");
      put(join(dir, ".git/FETCH_HEAD"), `${git(dir, "rev-parse", "main")}\t\tbranch 'main' of x\n`);
      put(join(dir, "sub/folder/file"), "");

      const tree = (name: string, ...args: string[]): string => {
        const path = join(madeIn(TMP_DIR), `${dirSeq++}-${name}`, "lk");
        git(dir, "worktree", "add", "-q", ...args.map((arg) => (arg === "PATH" ? path : arg)));
        linked.push(path);
        return path;
      };
      const first = tree("Zed", "-b", "linked", "PATH", "main~1");
      git(first, "update-ref", "refs/worktree/w", "main~1");
      git(first, "update-ref", "refs/bisect/only-here", "main~1");
      git(dir, "worktree", "lock", "--reason", " why \n not ", tree("abe", "--detach", "PATH", "main"));
      git(dir, "worktree", "lock", tree("no-reason", "--detach", "PATH", "main"));
      rmSync(tree("gone", "--detach", "PATH", "main"), { recursive: true });
      if (gitIs(48)) {
        tree("near", "--relative-paths", "--detach", "PATH", "main");
        rmSync(tree("near-gone", "--relative-paths", "--detach", "PATH", "main"), { recursive: true });
      }
      return { dir, linked };
    }));
  });

  it("in the main work tree, a folder of it and its git directory", async () => {
    await expectAsGit(dir);
    await expectAsGit(join(dir, "sub/folder"), ENV, ["HEAD", "main"], ["refs/heads"]);
    await expectAsGit(join(dir, ".git"), ENV, ["HEAD", "main", "refs/worktree/w"], ["refs/"]);
    await expectAsGit(join(dir, ".git/objects"), ENV, ["HEAD"], []);
  });

  it("in a linked work tree, which holds its own HEAD, refs/worktree and refs/bisect", async () => {
    await expectAsGit(linked[0]!);
    await expectAsGit(linked[1]!, ENV, ["HEAD", "refs/worktree/w"], ["refs/"]);
  });

  it("in the folder a linked work tree's git directory is", async () => {
    await expectAsGit(join(dir, ".git/worktrees/lk"), ENV, ["HEAD", "refs/worktree/w", "main"], ["refs/"]);
  });

  it("with no ref but an unborn HEAD", () => {
    const empty = kept(() => {
      const dir = join(madeIn(TMP_DIR), `r${dirSeq++}`);
      git(TMP_DIR, "init", "-q", "-b", "born/later", ...init, dir);
      return dir;
    });

    expect(new GitRepository({ root: empty, env: ENV }).refsSync(["HEAD", "born/later"])).toEqual([
      { name: "HEAD", oid: null, target: "refs/heads/born/later" },
      null,
    ]);
    expect(new GitRepository({ root: empty, env: ENV }).refListSync()).toEqual([]);
    expect(new GitRepository({ root: empty, env: ENV }).worktreesSync()).toEqual(gitTrees(empty));
  });

  it("in a bare repository and a work tree linked to it", async () => {
    const bare = join(madeIn(TMP_DIR), `r${dirSeq++}.git`);
    git(TMP_DIR, "init", "-q", "--bare", "-b", "main", ...init, bare);
    git(dir, "push", "-q", bare, "main", "feat/a", "v1");
    const path = join(madeIn(TMP_DIR), `${dirSeq++}-of-bare`);
    git(bare, "worktree", "add", "-q", path, "feat/a");

    await expectAsGit(bare);
    await expectAsGit(path);
  });

  it("where .git is a file: a separate git directory, a submodule", async () => {
    const apart = join(madeIn(TMP_DIR), `r${dirSeq++}`);
    git(TMP_DIR, "init", "-q", "-b", "main", ...init, "--separate-git-dir", `${apart}.sep`, apart);
    git(apart, "commit", "-q", "--allow-empty", "-m", "x");
    await expectAsGit(apart, ENV, ["HEAD", "main"], ["refs/"]);

    git(apart, "submodule", "--quiet", "add", dir, "mod");
    await expectAsGit(join(apart, "mod"), ENV, ["HEAD", "origin", "origin/main"], ["refs/"]);
  });

  it("where the environment names the repository", async () => {
    const elsewhere = join(TMP_DIR, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const GIT_DIR = join(dir, ".git");
    const own = join(GIT_DIR, "worktrees/lk");
    for (const more of [
      { GIT_DIR },
      { GIT_DIR: relative(elsewhere, GIT_DIR) },
      { GIT_DIR: join(linked[0]!, ".git") },
      { GIT_DIR: own },
      { GIT_DIR: own, GIT_COMMON_DIR: GIT_DIR },
      { GIT_DIR, GIT_WORK_TREE: elsewhere },
    ]) {
      await expectAsGit(elsewhere, envOf(more), ["HEAD", "main", "refs/worktree/w"], ["refs/"]);
    }
    for (const more of [{ GIT_DIR: elsewhere }, { GIT_DIR: "" }, {}]) {
      expect(oidOf(elsewhere, "HEAD", envOf(more))).toBeNull();
      expect(new GitRepository({ root: elsewhere, env: envOf(more) }).refsSync(["HEAD"])).toBeNull();
    }
  });

  it("of several thousand names", () => {
    const { many, names } = kept(() => {
      const many = repo(...init);
      const names = Array.from({ length: 4000 }, (_unused, at) => `refs/heads/${at % 7}/${at % 3 ? "x-" : "x/"}${at}`);
      if (init.includes("--ref-format=reftable")) {
        const input = names.map((name) => `create ${name} ${many.oid}\n`).join("");
        runGit(many.dir, ["update-ref", "--stdin"], { env: ENV, input });
      } else {
        // git makes a file and a lock per ref before it packs them: minutes on a busy disk
        const lines = [...names].sort().map((name) => `${many.oid} ${name}\n`);
        writeFileSync(
          join(many.git, "packed-refs"),
          `# pack-refs with: peeled fully-peeled sorted \n${lines.join("")}`,
        );
      }
      return { many, names };
    });

    const listed = new GitRepository({ root: many.dir, env: ENV }).refListSync();
    expect(listed).toHaveLength(names.length + 1);
    expect(listed).toEqual(gitLists(many.dir, "refs/"));
    for (const prefix of ["refs/heads/3/x", "refs/heads/3", "refs/heads/6/x-", "refs/heads/main", "refs/heads/9"]) {
      expect(new GitRepository({ root: many.dir, env: ENV }).refListSync({ prefix })).toEqual(
        gitLists(many.dir, prefix),
      );
    }
    const asked = [...names, "refs/heads/0/", "refs/heads/0/w", "refs/heads/zz", "refs/heads/3/x-0", "refs/a"];
    for (const some of [asked, asked.slice(-7), asked.slice(0, 3), asked.slice(2000, 2002)]) {
      expect(new GitRepository({ root: many.dir, env: ENV }).refsSync(some)).toEqual(
        some.map((name) => (names.includes(name) ? { name, oid: many.oid, target: null } : null)),
      );
    }
  });

  it("while git packs and compacts them", async () => {
    const busy = repo(...init);
    git(busy.dir, "update-ref", "refs/heads/kept", busy.oid);
    git(busy.dir, "pack-refs", "--all");
    const script = "for i in $(seq 40); do git update-ref refs/heads/n$i HEAD; git pack-refs --all; done";
    const child = spawn("sh", ["-c", script], { cwd: busy.dir, env: ENV, stdio: "ignore" });
    const ended = new Promise((resolve) => {
      child.on("close", resolve);
    });
    const options = { root: busy.dir, env: ENV };
    // the absent names leave git time to pack a ref between a call's first look at packed-refs and its last
    const asked = Array.from({ length: 3000 }, (_unused, at) => `refs/heads/n${3000 - at}`);
    let found = 0;
    let seen = 0;
    while (child.exitCode === null) {
      expect(new GitRepository(options).refsSync(["kept"])?.[0]?.oid).toBe(busy.oid);
      const refs = new GitRepository(options).refsSync(asked)!.filter((ref) => ref !== null);
      expect(refs.length).toBeGreaterThanOrEqual(found);
      found = refs.length;
      const listed = new GitRepository(options).refListSync()!.map((ref) => ref.name);
      expect(listed).toContain("refs/heads/kept");
      // git creates them in order and deletes none: one seen stays
      expect(listed.length).toBeGreaterThanOrEqual(seen);
      seen = listed.length;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(await ended).toBe(0);
    expect(new GitRepository(options).refListSync()).toHaveLength(42);
  });
});

describe("GitRepository.refs, refList and worktrees", () => {
  it("answer the same on the pool as their Sync variants", async () => {
    const root = kept(() => repo().dir);
    const options = { root, env: ENV };

    expect(await new GitRepository(options).refs(["HEAD", "none"])).toEqual(
      new GitRepository(options).refsSync(["HEAD", "none"]),
    );
    expect(await new GitRepository(options).refList()).toEqual(new GitRepository(options).refListSync());
    expect(await new GitRepository(options).worktrees()).toEqual(new GitRepository(options).worktreesSync());
    expect(await new GitRepository(options).refs([])).toEqual([]);
    expect(await new GitRepository({ root: join(TMP_DIR, "none"), env: ENV }).refList()).toBeNull();
  });

  it("look a refs/ name up by each rule, and take an expression and an object id for no ref", () => {
    const { dir, oid, names } = kept(() => {
      const { dir, oid } = repo();
      git(dir, "update-ref", "refs/heads/refs/heads/deep", oid);
      git(dir, "update-ref", `refs/heads/${oid}`, oid);
      const names = [
        "refs/heads/deep",
        "refs/heads/none",
        "main~0",
        "main^{commit}",
        oid,
        "refs/heads/refs/heads/deep",
        `heads/${oid}`,
      ];
      return { dir, oid, names };
    });

    expect(new GitRepository({ root: dir, env: ENV }).refsSync(names)!.map((ref) => ref?.name ?? null)).toEqual([
      "refs/heads/refs/heads/deep",
      null,
      null,
      null,
      null,
      "refs/heads/refs/heads/deep",
      `refs/heads/${oid}`,
    ]);
  });

  it("read loose refs as git does: what they hold, where they lead, broken and dangling ones", async () => {
    const { dir, git: gitDir, oid } = repo();
    const files: Record<string, string> = {
      garbage: "garbage\n",
      empty: "",
      zero: `${"0".repeat(40)}\n`,
      short: `${oid.slice(1)}\n`,
      long: `${oid}a\n`,
      trail: `${oid} trailing\n`,
      upper: oid.toUpperCase(),
      leading: ` ${oid}\n`,
      missing: `${"1".repeat(40)}\n`,
      sym: "ref: refs/heads/main",
      "sym-spaced": "ref:\t  refs/heads/sym  \r\n",
      "sym-bad": "ref: refs/heads/../main\n",
      "sym-out": "ref: ../../etc\n",
      "sym-nothing": "ref: \n",
      "sym-dangling": "ref: refs/heads/none\n",
      "sym-head": "ref: HEAD\n",
      "sym-broken": "ref: refs/heads/garbage\n",
      "sym-loop": "ref: refs/heads/sym-loop\n",
      "sym-long": `ref: refs/heads/${"x".repeat(9000)}\n`,
      c1: "ref: refs/heads/c2\n",
      c2: "ref: refs/heads/c3\n",
      c3: "ref: refs/heads/c4\n",
      c4: "ref: refs/heads/c5\n",
      c5: "ref: refs/heads/c6\n",
      c6: `${oid}\n`,
      "x.lock": `${oid}\n`,
      ".hidden": `${oid}\n`,
      "bad name": `${oid}\n`,
      "d/\u{e9}": `${oid}\n`,
    };
    for (const [name, text] of Object.entries(files)) {
      put(join(gitDir, "refs/heads", name), text);
    }
    mkdirSync(join(gitDir, "refs/heads/folder"));
    const names = [...Object.keys(files), "folder", "folder/x", "main/x"].map((name) => `refs/heads/${name}`);

    const says = (name: string): GitRef | null =>
      new GitRepository({ root: dir, env: ENV }).refsSync([`refs/heads/${name}`])![0]!;
    expect(says("sym-dangling")).toEqual({ name: "refs/heads/sym-dangling", oid: null, target: "refs/heads/none" });
    expect(says("sym-loop")).toBeNull();
    expect(says("c1")).toBeNull();
    expect(says("c2")?.target).toBe("refs/heads/c6");
    rmSync(join(gitDir, "refs/heads/sym-dangling"));
    await expectAsGit(
      dir,
      ENV,
      names.filter((name) => !name.endsWith("sym-dangling")),
      ["refs/heads"],
      true,
    );
  });

  it.skipIf(isWindows)("read a ref that is a link as git does", async () => {
    const dir = kept(() => {
      const { dir, git: gitDir } = repo();
      git(dir, "update-ref", "refs/heads/packed", "main");
      git(dir, "pack-refs", "--all");
      git(dir, "update-ref", "refs/heads/loose", "main");
      for (const [name, to] of Object.entries({ a: "refs/heads/packed", b: "loose", c: "none", d: "refs/heads/a b" })) {
        symlinkSync(to, join(gitDir, "refs/heads", name));
      }
      rmSync(join(gitDir, "HEAD"));
      symlinkSync("refs/heads/loose", join(gitDir, "HEAD"));
      return dir;
    });

    await expectAsGit(dir, ENV, ["HEAD", "a", "b", "c", "d"], ["refs/"]);
  });

  it("hide a packed ref behind its loose one, broken or not", async () => {
    const dir = kept(() => {
      const { dir, git: gitDir } = repo();
      for (const name of ["broken", "plain", "folder"]) {
        git(dir, "update-ref", `refs/heads/${name}`, "main");
      }
      git(dir, "pack-refs", "--all");
      put(join(gitDir, "refs/heads/broken"), "garbage");
      mkdirSync(join(gitDir, "refs/heads/folder"), { recursive: true });
      return dir;
    });

    await expectAsGit(dir, ENV, ["broken", "plain", "folder", "main"], ["refs/"]);
  });

  it("list a packed ref whose folder is on disk in other letters", async () => {
    const dir = kept(() => {
      const dir = repo().dir;
      git(dir, "update-ref", "refs/heads/Feat/a", "main");
      git(dir, "update-ref", "refs/heads/Solo", "main");
      git(dir, "pack-refs", "--all");
      git(dir, "update-ref", "refs/heads/feat/b", "main");
      git(dir, "update-ref", "refs/heads/solo", "main");
      return dir;
    });
    const prefixes = ["Feat", "Feat/", "Feat/a", "feat", "feat/b", "FEAT", "Solo", "solo", "SOLO", ""];

    await expectAsGit(
      dir,
      ENV,
      ["Feat/a", "feat/b"],
      prefixes.map((prefix) => `refs/heads/${prefix}`),
    );
  });

  it("keep a ref in its own prefix's list while git packs it", async () => {
    const { dir, git: gitDir, oid } = repo();
    git(dir, "commit", "-q", "--allow-empty", "-m", "two");
    git(dir, "update-ref", "refs/heads/topic", oid);
    // names no ref has, for git to pack the ref while its folder is listed
    for (let i = 0; i < 4000; ++i) {
      writeFileSync(join(gitDir, `refs/heads/${i}.lock`), "");
    }
    const round = `git update-ref refs/heads/topic main; git pack-refs --all; git update-ref refs/heads/topic ${oid}`;
    const child = spawn("sh", ["-c", `for i in $(seq 40); do ${round}; git pack-refs --all; done`], {
      cwd: dir,
      env: ENV,
      stdio: "ignore",
    });
    const ended = new Promise((resolve) => {
      child.on("close", resolve);
    });
    while (child.exitCode === null) {
      const listed = new GitRepository({ root: dir, env: ENV }).refListSync({ prefix: "refs/heads/topic" });
      expect(listed?.map((ref) => ref.name)).toEqual(["refs/heads/topic"]);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(await ended).toBe(0);
  });

  // Where names fold case, the folder is listed. Elsewhere the ref is found by its path, which git does not
  it.skipIf(process.platform !== "darwin")("answer null for a prefix in a folder that cannot be listed", () => {
    const { dir, git: gitDir } = repo();
    git(dir, "update-ref", "refs/heads/shut/a", "main");
    const shut = join(gitDir, "refs/heads/shut");
    chmodSync(shut, 0o300);
    const listed = new GitRepository({ root: dir, env: ENV }).refListSync({ prefix: "refs/heads/shut/a" });
    chmodSync(shut, 0o700);

    expect(listed).toBeNull();
  });

  it.skipIf(isWindows || process.getuid?.() === 0)("answer null where a rule's folder cannot be searched", () => {
    const { dir, git: gitDir } = repo();
    const tags = join(gitDir, "refs/tags");
    chmodSync(tags, 0);
    const found = new GitRepository({ root: dir, env: ENV }).refsSync(["refs/heads/none"]);
    chmodSync(tags, 0o700);

    expect(found).toBeNull();
  });

  it("read packed-refs of every writer: sorted, unsorted, with no header, with no peeled line", async () => {
    const { dir, git: gitDir, oid } = repo();
    const other = "2".repeat(40);
    const all = [
      "refs/tags/z",
      "refs/heads/b",
      "refs/heads/a-b",
      "refs/heads/a/b",
      "refs/heads/\u{e9}",
      "refs/heads/a.b",
    ];
    const lines = all.map(
      (name, at) => `${at % 2 ? oid : other} ${name}\n${name === "refs/tags/z" ? `^${oid}\n` : ""}`,
    );
    const names = ["z", "b", "a-b", "a/b", "a.b", "\u{e9}", "main", "refs/heads/a", "c"];
    const sorted = [...lines].sort((a, b) => Buffer.compare(Buffer.from(a.slice(41)), Buffer.from(b.slice(41))));
    for (const text of [
      `# pack-refs with: peeled fully-peeled sorted \n${sorted.join("")}`,
      `# pack-refs with: peeled fully-peeled \n${lines.join("")}`,
      `# pack-refs with: peeled later sorted later2 \n${sorted.join("")}`,
      lines.join(""),
      "# pack-refs with: peeled fully-peeled sorted \n",
      "",
    ]) {
      writeFileSync(join(gitDir, "packed-refs"), text);
      await expectAsGit(dir, ENV, names, ["refs/", "refs/heads/a", "refs/tags"], true);
    }
  });

  it("answer null for packed-refs git cannot read", () => {
    const { dir, git: gitDir, oid } = repo();
    for (const text of [
      `# pack-refs with: sorted \n${oid} refs/heads/a`,
      `# other\n${oid} refs/heads/a\n`,
      `# pack-refs with: sorted \nnothing\n`,
      "# pack-refs with: sorted",
    ]) {
      writeFileSync(join(gitDir, "packed-refs"), text);
      expect([text, oidOf(dir, "refs/heads/a")]).toEqual([text, null]);
      expect([text, new GitRepository({ root: dir, env: ENV }).refsSync(["refs/heads/a"])]).toEqual([text, null]);
      expect([text, new GitRepository({ root: dir, env: ENV }).refListSync()]).toEqual([text, null]);
    }
  });

  it("read packed-refs gone between the stat and the open as git: no ref packed, never null", async () => {
    const { dir, git: gitDir } = repo();
    for (let at = 0; at < 50; at++) {
      git(dir, "update-ref", `refs/heads/b${at}`, "HEAD");
    }
    git(dir, "pack-refs", "--all");
    const packed = join(gitDir, "packed-refs");
    const names = (): string[] => git(dir, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean).sort();
    const withPacked = names();
    renameSync(packed, `${packed}.away`);
    const withoutPacked = names();
    renameSync(`${packed}.away`, packed);
    expect(withoutPacked).not.toEqual(withPacked);
    // one renamed away and back as fast as it goes: some calls stat it there and open it gone
    const loop = `const fs = require("fs"); const p = ${JSON.stringify(packed)}; const end = Date.now() + 1500;
      while (Date.now() < end) { fs.renameSync(p, p + ".away"); fs.renameSync(p + ".away", p); }`;
    const child = spawn(process.execPath, ["-e", loop], { stdio: "ignore" });
    const ended = new Promise((resolve) => {
      child.on("close", resolve);
    });
    const seen = new Set<string>();
    let calls = 0;
    while (child.exitCode === null) {
      const listed = new GitRepository({ root: dir, env: ENV }).refListSync();
      seen.add(listed === null ? "null" : JSON.stringify(listed.map((ref) => ref.name).sort()));
      if (++calls % 200 === 0) {
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
    }
    expect(await ended).toBe(0);
    expect([...seen].sort()).toEqual([JSON.stringify(withPacked), JSON.stringify(withoutPacked)].sort());
  });

  it("answer null for a repository's format git refuses, and as git for one it reads", () => {
    const { dir, git: gitDir, oid } = repo();
    const says = (config: string | null): void => {
      rmSync(join(gitDir, "config"), { force: true });
      if (config !== null) {
        writeFileSync(join(gitDir, "config"), config);
      }
      const found = new GitRepository({ root: dir, env: ENV }).refsSync(["refs/heads/main"]);
      expect([config, found?.[0]?.oid ?? null]).toEqual([config, oidOf(dir, "refs/heads/main")]);
      expect([config, new GitRepository({ root: dir, env: ENV }).worktreesSync()]).toEqual([config, gitTrees(dir)]);
    };
    const at = (version: string, ...extensions: string[]): string =>
      `[core]\nrepositoryformatversion = ${version}\n[extensions]\n${extensions.map((e) => `${e}\n`).join("")}`;
    for (const config of [
      null,
      "",
      at("0"),
      at("0", "foo = 1"),
      at("0", "objectformat = sha1"),
      at("1"),
      at("1", "foo = 1"),
      at("1", '[extensions "foo"]', "bar = 1"),
      at("1", "[extensions.foo]", "bar = 1"),
      at("0", '[extensions "foo"]', "bar = 1"),
      at("1", "refstorage = files"),
      at("1", "refstorage = other"),
      at("1", "noop = 1", "preciousobjects = 1", "partialclone = x", "worktreeconfig = 0"),
      at("2"),
      at("0\nrepositoryformatversion = 1", "foo = 1"),
      at("1\nrepositoryformatversion = 0", "foo = 1"),
      "[extensions]\nfoo = 1\nobjectformat = sha256\n",
      "[extensions]\nobjectformat = sha9\n",
      "[core\n",
      "[core]\nbare = maybe\n",
    ]) {
      says(config);
    }
    if (gitIs(48)) {
      says(at("1", "relativeworktrees = 1"));
      says(at("0", "relativeworktrees = 1"));
    }
    if (gitIs(56)) {
      says(at("1", `refstorage = files://${dir}`));
      says(at("1", `refstorage = files://${gitDir}`));
    }
    writeFileSync(join(gitDir, "config"), "");
    expect(new GitRepository({ root: dir, env: ENV }).refsSync(["main"])?.[0]?.oid).toBe(oid);
    const named = { root: dir, env: envOf({ GIT_REFERENCE_BACKEND: "files" }) };
    expect(new GitRepository(named).refsSync(["main"])?.[0]?.oid).toBe(oid);

    // git fails on any config it reads, the user's too; these read the repository's own alone
    const home = join(dir, "home");
    put(join(home, ".gitconfig"), "[broken\n");
    const env = envOf({ HOME: home });
    expect(oidOf(dir, "main", env)).toBeNull();
    expect(new GitRepository({ root: dir, env }).refsSync(["main"])?.[0]?.oid).toBe(oid);
    expect(new GitRepository({ root: dir, env }).worktreesSync()).toHaveLength(1);
  });

  it("find the repository where git does: the innermost, below a ceiling, never past a .git it refuses", () => {
    const outer = repo();
    const inner = join(outer.dir, "in/ner");
    mkdirSync(inner, { recursive: true });
    const same = (root: string, ceiling?: string): void => {
      const env = envOf({ GIT_CEILING_DIRECTORIES: ceiling });
      const found = new GitRepository({ root, env }).refsSync(["HEAD"])?.[0]?.oid ?? null;
      expect([root, ceiling, found]).toEqual([root, ceiling, oidOf(root, "HEAD", env)]);
    };
    same(inner);
    const separator = isWindows ? ";" : ":";
    for (const ceiling of [
      outer.dir,
      join(outer.dir, "in"),
      inner,
      dirname(outer.dir),
      `${outer.dir}/`,
      "relative",
      ["/nowhere", join(outer.dir, "in")].join(separator),
      ["", join(outer.dir, "in")].join(separator),
      outer.dir.slice(0, -1),
    ]) {
      same(inner, ceiling);
      same(outer.dir, ceiling);
    }
    mkdirSync(join(inner, ".git"));
    same(inner);
    rmSync(join(inner, ".git"), { recursive: true });
    for (const text of ["gitdir: nowhere\n", "other\n", "", "gitdir: ../../.git\n"]) {
      writeFileSync(join(inner, ".git"), text);
      same(inner);
    }
  });

  it("list work trees as git where a record is odd, and the main one bare where a config says so", () => {
    const { dir, git: gitDir } = repo();
    const record = join(gitDir, "worktrees/lk");
    const path = join(madeIn(TMP_DIR), `${dirSeq++}-odd`, "lk");
    git(dir, "worktree", "add", "-q", path);
    const same = (note: string, root = dir): void => {
      expect([note, new GitRepository({ root, env: ENV }).worktreesSync()]).toEqual([note, gitTrees(root)]);
    };
    const head = readFileSync(join(record, "HEAD"), "utf8");
    for (const text of [null, "garbage\n", "ref: refs/heads/none\n", "ref: refs/../x\n", head]) {
      rmSync(join(record, "HEAD"));
      if (text !== null) {
        writeFileSync(join(record, "HEAD"), text);
      }
      same(`HEAD ${text}`);
      writeFileSync(join(record, "HEAD"), head);
    }
    const gitdir = readFileSync(join(record, "gitdir"), "utf8");
    for (const text of ["", "\n", `${gitdir.trimEnd()}  \n\n`, `${path}\n`, "../../../a/b/../../c/.git\n"]) {
      writeFileSync(join(record, "gitdir"), text);
      same(`gitdir ${JSON.stringify(text)}`);
    }
    rmSync(join(record, "gitdir"));
    put(join(gitDir, "worktrees/file"), "");
    same("no gitdir");
    writeFileSync(join(record, "gitdir"), gitdir);
    // the record's name a git that did not clean it gave
    renameSync(record, join(gitDir, "worktrees/.old"));
    same("a dot first");
    renameSync(join(gitDir, "worktrees/.old"), record);

    const config = readFileSync(join(gitDir, "config"), "utf8").replace(/\tbare = false\n/, "");
    const apart = `${config}[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n`;
    const bare = (value: string): string => `[core]\n\tbare = ${value}\n`;
    const rows: [config: string, main: string, own: string][] = [
      [config, "", ""],
      [config + bare("true"), "", ""],
      [config + bare("false"), "", ""],
      [config, bare("true"), bare("true")],
      [apart, bare("true"), ""],
      [apart, "", bare("true")],
      [apart + bare("true"), bare("false"), ""],
      [apart + bare("true"), "", bare("false")],
      [apart + bare("false"), bare("true"), bare("false")],
    ];
    for (const [common, main, own] of rows) {
      writeFileSync(join(gitDir, "config"), common);
      writeFileSync(join(gitDir, "config.worktree"), main);
      writeFileSync(join(record, "config.worktree"), own);
      const note = JSON.stringify([common.slice(config.length), main, own]);
      same(`main ${note}`);
      same(`git dir ${note}`, gitDir);
      if (gitIs(50)) {
        // an older git reads no config.worktree of the main work tree from a linked one
        same(`linked ${note}`, path);
        same(`record ${note}`, record);
      }
    }
  });

  it.skipIf(isWindows)("order work trees as core.ignoreCase says, wherever a config sets it", () => {
    const { dir, git: gitDir } = repo();
    const parent = join(madeIn(TMP_DIR), `${dirSeq++}-order`);
    for (const name of ["B", "a", "C", "b-"]) {
      git(dir, "worktree", "add", "-q", "--detach", join(parent, name));
    }
    const config = readFileSync(join(gitDir, "config"), "utf8").replace(/\tignorecase = true\n/, "");
    const home = join(parent, "home");
    put(join(home, ".gitconfig"), "[core]\nignorecase = true\n");
    for (const [text, env] of [
      [config, ENV],
      [config, envOf({ HOME: home })],
      [`${config}[core]\nignorecase = true\n`, ENV],
      [`${config}[core]\nignorecase = false\n`, envOf({ HOME: home })],
    ] as const) {
      writeFileSync(join(gitDir, "config"), text);
      expect(new GitRepository({ root: dir, env }).worktreesSync()).toEqual(gitTrees(dir, env));
    }
    writeFileSync(join(gitDir, "config"), config);
    const named = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.ignorecase", GIT_CONFIG_VALUE_0: "true" };
    const ordered = new GitRepository({ root: dir, env: envOf(named) }).worktreesSync();
    expect(ordered).toEqual(gitTrees(dir, envOf(named)));
    expect(ordered).not.toEqual(gitTrees(dir, ENV));
  });

  it.runIf(process.platform === "darwin")("compose a decomposed name as git for macOS does", async () => {
    const { dir, git: gitDir, oid } = repo();
    put(join(gitDir, "refs/heads/cafe\u{301}"), `${oid}\n`);
    await expectAsGit(dir, ENV, ["caf\u{e9}", "cafe\u{301}"], ["refs/heads"]);

    git(dir, "pack-refs", "--all");
    await expectAsGit(dir, ENV, ["caf\u{e9}", "cafe\u{301}"], ["refs/heads", "refs/heads/cafe\u{301}"]);
  });

  it("answer null where a packed name or what a symbolic ref names is not UTF-8", async () => {
    const { dir, git: gitDir, oid } = repo();
    const main = [{ name: "refs/heads/main", oid, target: null }];
    const repository = new GitRepository({ root: dir, env: ENV });
    const packed = join(gitDir, "packed-refs");
    writeFileSync(packed, Buffer.concat([Buffer.from(`${oid} refs/heads/`), Buffer.from([0xe9, 0x0a])]));
    expect(git(dir, "for-each-ref", "--format=%(refname)").split("\n")).toHaveLength(2);
    expect([repository.refListSync(), await repository.refList()]).toEqual([null, null]);
    expect(repository.refsSync(["refs/heads/main"])).toEqual(main);

    rmSync(packed);
    expect(repository.refListSync()).toEqual(main);
    writeFileSync(join(gitDir, "SYM"), Buffer.concat([Buffer.from("ref: refs/heads/"), Buffer.from([0xe9, 0x0a])]));
    expect([repository.refsSync(["SYM"]), await repository.refs(["SYM"])]).toEqual([null, null]);
  });

  it.runIf(process.platform === "linux")("answer null where a name is not UTF-8", () => {
    const { dir, git: gitDir, oid } = repo();
    writeFileSync(Buffer.concat([Buffer.from(join(gitDir, "refs/heads/")), Buffer.from([0xe9])]), `${oid}\n`);

    expect(new GitRepository({ root: dir, env: ENV }).refListSync()).toBeNull();
  });

  it.runIf(gitIs(46)).each([
    ["blocks of 300 bytes", 300, 400, 64],
    ["blocks of 300 bytes, an index of many levels", 300, 5000, 100],
    ["blocks of 512 bytes", 512, 3000, 64],
    ["blocks of 1024 bytes", 1024, 4000, 64],
    ["blocks of 4096 bytes", 4096, 5000, 64],
  ])("find each ref of a reftable by its index: %s", (_, blockSize, count, length) => {
    const { dir, gitDir, tables } = kept(() => {
      const { dir, git: gitDir, oid } = repo("--ref-format=reftable");
      git(dir, "config", "reftable.blockSize", String(blockSize));
      const names = Array.from({ length: count }, (_unused, at) => {
        const hash = createHash("sha256").update(String(at)).digest("hex");
        return `refs/heads/${hash.repeat(2).slice(0, length)}`;
      });
      const input = names.map((name) => `create ${name} ${oid}\n`).join("");
      runGit(dir, ["update-ref", "--stdin"], { env: ENV, input });
      git(dir, "pack-refs", "--all");
      const tables = readFileSync(join(gitDir, "reftable/tables.list"), "utf8").trimEnd().split("\n");
      return { dir, gitDir, tables };
    });
    expect(tables).toHaveLength(1);
    expect(readFileSync(join(gitDir, "reftable", tables[0]!)).readUIntBE(5, 3)).toBe(blockSize);
    const options = { root: dir, env: ENV };

    const listed = gitLists(dir, "refs/")!;
    expect(listed).toHaveLength(count + 1);
    expect(new GitRepository(options).refListSync()).toEqual(listed);
    const asked = listed.map((ref) => ref.name);
    expect(new GitRepository(options).refsSync(asked)).toEqual(listed);
    const absent = asked.flatMap((name) => [name.slice(0, -1), `${name}0`]);
    expect(new GitRepository(options).refsSync(absent)).toEqual(absent.map(() => null));
    const some = asked.filter((_unused, at) => at % Math.ceil(count / 12) === 0);
    for (const prefix of [...some, ...some.map((name) => `${name}/`), asked.at(-2)!, "refs/heads/g", "refs/z"]) {
      expect([prefix, new GitRepository({ ...options }).refListSync({ ...options, prefix })]).toEqual([
        prefix,
        gitLists(dir, prefix),
      ]);
    }
  });

  it.runIf(gitIs(45))(
    "answer null for a reftable cut short, changed, of another version or gone, or a list of tables with no end",
    () => {
      const { dir, git: gitDir } = repo("--ref-format=reftable");
      const list = join(gitDir, "reftable/tables.list");
      const table = join(gitDir, "reftable", readFileSync(list, "utf8").split("\n")[0]!);
      const bytes = readFileSync(table);
      const ask = (): GitRef[] | null => new GitRepository({ root: dir, env: ENV }).refListSync();
      expect(ask()).toEqual(gitLists(dir, "refs/"));

      const changed = (at: number, value: number): Buffer => {
        const copy = Buffer.from(bytes);
        copy[at] = value;
        return copy;
      };
      for (const text of [
        bytes.subarray(0, -1),
        bytes.subarray(0, 40),
        Buffer.alloc(0),
        changed(0, 0x51),
        changed(4, 3),
        changed(bytes.length - 1, bytes.at(-1)! ^ 1),
      ]) {
        rmSync(table, { force: true });
        writeFileSync(table, text);
        expect(oidOf(dir, "main")).toBeNull();
        expect(ask()).toBeNull();
        expect(new GitRepository({ root: dir, env: ENV }).refsSync(["main"])).toBeNull();
      }
      writeFileSync(table, bytes);
      const tables = readFileSync(list, "utf8");
      writeFileSync(list, tables.trimEnd()); // git lists nothing then, yet exits 0: null, as for the others
      expect(oidOf(dir, "main")).toBeNull();
      expect(ask()).toBeNull();
      writeFileSync(list, tables);
      expect(ask()).toEqual(gitLists(dir, "refs/"));

      rmSync(table);
      expect(oidOf(dir, "main")).toBeNull();
      expect(ask()).toBeNull();

      renameSync(list, `${list}.gone`);
      expect(ask()).toEqual(gitLists(dir, "refs/"));
    },
  );
});
