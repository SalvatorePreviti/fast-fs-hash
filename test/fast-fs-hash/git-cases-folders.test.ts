import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync } from "node:fs";

import type { GitFileStatus } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-folders");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

type States = Readonly<Record<string, GitFileStatus>>;

const made = (dir: string, ...names: string[]) =>
  names.forEach((name) => mkdirSync(`${dir}/${name}`, { recursive: true }));

/** Repositories at `names`, those of `born` with a commit. */
function nested(dir: string, names: readonly string[], born: readonly string[] = []): void {
  for (const name of names) {
    cases.git(dir, "init", "-q", name);
  }
  for (const name of born) {
    cases.git(`${dir}/${name}`, "commit", "-q", "--allow-empty", "-m", "m");
  }
}

/** Expects `states`, asked with the ignored told apart and, each ignored one untracked then, without, and the same of
 *  each folder with a `/` at its end. */
async function expectFolders(dir: string, states: States, left: States = {}): Promise<void> {
  const slashed = (all: States): States =>
    Object.fromEntries(
      Object.entries(all).flatMap(([name, state]) => [
        [name, state],
        [`${name}/`, state],
      ]),
    );
  const plain = (all: States): States =>
    Object.fromEntries(Object.entries(all).map(([name, state]) => [name, state === "ignored" ? "untracked" : state]));
  await cases.expectStates(dir, slashed(states), { ignored: true, left: slashed(left) });
  await cases.expectStates(dir, slashed(plain(states)), { left: slashed(plain(left)) });
}

/** Rules of every kind over the folders of the rows. */
const RULES = "out/\n*.log\n/files\nneg/*\n!neg/keep\n";

describe("GitRepository.status of a folder with nothing tracked in it", () => {
  it("is as the files in it are: untracked where git lists one, ignored where the rules leave out each", async () => {
    const states: States = {
      new: "untracked",
      deep: "untracked",
      "deep/a": "untracked",
      link: "untracked",
      mixed: "untracked",
      late: "untracked",
      own: "untracked",
      kept: "untracked",
      out: "ignored",
      "out/in": "ignored",
      files: "ignored",
      neg: "ignored",
      logs: "ignored",
      "logs/deep": "ignored",
      holds: "ignored",
      all: "ignored",
      t: "tracked",
    };
    const dir = cases.keptRepo({ ".gitignore": RULES, "t/t": "1\n" }, (dir) => {
      cases.puts(dir, {
        "new/a": "",
        "deep/a/b/c": "",
        "mixed/a.log": "",
        "mixed/b": "",
        "late/a.log": "",
        "late/out/a": "",
        "late/z/a.log": "",
        "late/z/z": "",
        "own/.gitignore": "*\n!.gitignore\n",
        "own/a": "",
        "kept/.gitignore": "!*.log\n",
        "kept/a.log": "",
        "out/a": "",
        "out/in/a": "",
        "files/a": "",
        "neg/drop": "",
        "logs/a.log": "",
        "logs/deep/a.log": "",
        "holds/out/a": "",
        "all/.gitignore": "*\n",
        "all/a": "",
      });
      made(dir, "link", "mixed/empty", "logs/empty");
      symlinkSync("nowhere", `${dir}/link/l`);
    });
    await expectFolders(dir, states);
  });

  it("is absent where git finds no file in it, ignored or not", async () => {
    const dir = cases.keptRepo({ ".gitignore": RULES, t: "1\n" }, (dir) => {
      made(dir, "empty", "empties/a/b", "x/out", "y/out/in");
      cases.puts(dir, { "bad/.git": "junk\n", "bad2/.git/x": "" });
      if (!isWindows) {
        made(dir, "fifo");
        execFileSync("mkfifo", [`${dir}/fifo/f`]);
      }
    });
    const names = [
      "empty",
      "empties",
      "empties/a",
      "x",
      "x/out",
      "y/out",
      "bad",
      "bad2",
      ...(isWindows ? [] : ["fifo"]),
    ];
    await expectFolders(dir, Object.fromEntries(names.map((name) => [name, "absent"])));
  });

  it("is untracked or ignored where it is another repository or holds one, whose own folders stay git's to tell", async () => {
    const dir = cases.keptRepo({ ".gitignore": RULES, t: "1\n" }, (dir) => {
      nested(dir, ["born", "unborn", "holds/deep/r", "out/r", "r.log", "logs/r.log"], ["born"]);
      cases.puts(dir, { "born/in/a": "", "logs/a.log": "" });
      cases.puts(dir, { "stale/.git/x": "", "stale/a": "" });
    });
    await expectFolders(
      dir,
      {
        born: "untracked",
        unborn: "untracked",
        holds: "untracked",
        "holds/deep": "untracked",
        stale: "untracked",
        out: "ignored",
        "out/r": "ignored",
        "r.log": "ignored",
        logs: "ignored",
      },
      { "born/in": "absent", ".git/refs": "absent" },
    );
  });

  it("is the same whatever status.showUntrackedFiles is, as a file's state", async () => {
    let dir = cases.keptRepo({ ".gitignore": RULES, t: "1\n" }, (dir) => {
      cases.puts(dir, { "new/a": "", "logs/a.log": "" });
      made(dir, "empty");
    });
    for (const value of ["no", "normal", "all"]) {
      dir = cases.next(dir, (dir) => cases.git(dir, "config", "status.showUntrackedFiles", value));
      await expectFolders(dir, { new: "untracked", logs: "ignored", empty: "absent" });
    }
  });

  it("is told of the top too where the index holds nothing", async () => {
    let dir = cases.kept(() => cases.init());
    const expectTop = async (state: GitFileStatus, plain = state) => {
      await cases.expectStates(dir, { ".": state }, { ignored: true });
      await cases.expectStates(dir, { ".": plain });
    };
    await expectTop("absent");
    dir = cases.next(dir, (dir) => cases.puts(dir, { ".gitignore": "*\n" }));
    await expectTop("ignored", "untracked");
    dir = cases.next(dir, (dir) => cases.puts(dir, { "a/.gitignore": "!b\n", "a/b": "" }));
    await expectTop("ignored", "untracked");
    dir = cases.next(dir, (dir) => cases.puts(dir, { ".gitignore": "a\n" }));
    await expectTop("untracked");
  });

  it("is unknown where git dies on a repository in it that no file beside it decides before", async () => {
    const dir = cases.keptRepo({ t: "1\n" }, (dir) => {
      nested(dir, ["holds/own", "beside/own"]);
      cases.puts(dir, { "holds/own/.git/commondir": "", "beside/own/.git/commondir": "", "beside/a": "" });
    });
    for (const name of ["holds", "beside"]) {
      expect(await cases.ask(dir, ["ls-files", "--others", name]), name).toBeNull(); // it cannot read the commondir
    }
    const paths = ["holds", "holds/own", "beside", "beside/own"].map((name) => `${dir}/${name}`);
    expect(cases.repository(dir).statusSync(paths)).toEqual(["unknown", "unknown", "untracked", "unknown"]);
  });

  it("is unknown where git dies on a file of the rules, when what they leave out is asked for", async () => {
    const dir = cases.next(cases.keptRepo({}), (dir) => {
      rmSync(`${dir}/.git/info`, { recursive: true, force: true });
      cases.puts(dir, { ".git/info/exclude/x": "", "new/a": "" });
      mkdirSync(`${dir}/empty`);
    });
    const paths = [dir, `${dir}/new`, `${dir}/empty`];
    const repository = cases.repository(dir);
    expect(await cases.states(dir, ["", "new", "empty"], true)).toBeNull();
    expect(repository.statusSync(paths, { ignored: true })).toEqual(["unknown", "unknown", "unknown"]);
    expect(await cases.states(dir, ["", "new", "empty"])).toEqual(["untracked", "untracked", "absent"]);
    expect(repository.statusSync(paths)).toEqual(["untracked", "untracked", "absent"]);
  });

  it("is told beside a tracked file it took the place of, asked with a / at its end", async () => {
    const dir = cases.keptRepo({ f: "1\n", g: "1\n", ".gitignore": "*.log\n" }, (dir) => {
      rmSync(`${dir}/f`);
      cases.puts(dir, { "f/a": "" });
    });
    await cases.expectStates(dir, { f: "deleted", "f/": "untracked" });
    await cases.expectStates(dir, { g: "clean" }, { left: { "g/": "unknown" } });
  });

  it("is told by a .gitignore the index alone holds above it, and with a name composed or not", async () => {
    const accented = `e${String.fromCodePoint(0x301)}t`;
    const dir = cases.keptRepo({ "in/.gitignore": "*.log\n", "in/t": "1\n" }, (dir) => {
      cases.git(dir, "update-index", "--skip-worktree", "in/.gitignore");
      rmSync(`${dir}/in/.gitignore`);
      cases.puts(dir, { "in/logs/a.log": "", "in/new/a": "", [`in/${accented}/a.log`]: "" });
    });
    await expectFolders(dir, { "in/logs": "ignored", "in/new": "untracked", in: "tracked" });
    const ours = cases.repository(dir).statusSync([`${dir}/in/${accented}`], { ignored: true });
    expect(ours).toEqual(["ignored"]);
  });

  it.skipIf(isWindows || process.getuid?.() === 0)(
    "is unknown where it holds nothing but what may not be listed",
    async () => {
      const dir = cases.repo({ t: "1\n", ".gitignore": "*.log\n" });
      cases.puts(dir, {
        "closed/a": "",
        "holds/in/a": "",
        "beside/in/a": "",
        "beside/z": "",
        "out/in/a": "",
        "out/a.log": "",
      });
      for (const name of ["a", "b", "y", "z"]) {
        mkdirSync(`${dir}/holds/${name}`); // empty, read before or after the closed one
      }
      const closed = ["closed", "holds/in", "beside/in", "out/in"].map((name) => `${dir}/${name}`);
      closed.forEach((path) => chmodSync(path, 0));
      try {
        const left = { closed: "absent", holds: "absent" } as const;
        await cases.expectStates(dir, { beside: "untracked", out: "untracked" }, { left });
        await cases.expectStates(dir, { beside: "untracked", out: "ignored" }, { ignored: true, left });
      } finally {
        closed.forEach((path) => chmodSync(path, 0o755));
      }
    },
  );
});
