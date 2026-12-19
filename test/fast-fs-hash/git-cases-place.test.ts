import { mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { GitRepository, type GitConfigEntry } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";

type Env = NodeJS.ProcessEnv;

const cases = new GitCases("git-cases-place");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

const FILES = {
  ".gitattributes": "d/* k=v\n",
  ".gitignore": "*.log\n",
  "d/x": "1\n",
  "d/y.log": "1\n",
  f: "x\n",
  gone: "1\n",
};

/** What {@link alter} leaves of {@link FILES}, as git status prints it. */
const CHANGES = [" M d/x", " D gone", "?? d/new", "?? new"];

/** Asked below the top. */
const NAMES = ["", "/d", "/d/x", "/d/y.log", "/d/new", "/f", "/gone", "/new", "/z.log", "/none", "/.gitattributes"];

/** Changes the files of {@link FILES} at `top`: one is another, one gone, two new and one ignored. */
function alter(top: string): void {
  cases.puts(top, { "d/x": "changed\n", "d/new": "", new: "", "z.log": "" });
  rmSync(`${top}/gone`);
}

/** A repository whose files are in `top`, beside the folder of its `.git`, as no config says yet. */
function split(): { dir: string; git: string; top: string } {
  const dir = cases.repo(FILES);
  const top = `${dir}-top`;
  mkdirSync(top);
  for (const name of readdirSync(dir)) {
    if (name !== ".git") {
      renameSync(`${dir}/${name}`, `${top}/${name}`);
    }
  }
  alter(top);
  return { dir, git: `${dir}/.git`, top };
}

/** Expects of each method on the work tree `top` what git says, started in `root`; gives what git status prints. */
async function expectTree(root: string, top: string, git: string, env = cases.env): Promise<string[]> {
  const asked = { root, env };
  await cases.expectPlaced(
    root,
    NAMES.map((name) => top + name),
    env,
  );
  if (!root.startsWith(`${top}/`)) {
    await cases.expectUntracked(root, undefined, { env }); // git ls-files lists only what is below where it is started
    await cases.expectTracked(root, {}, { env });
  }
  for (const format of ["raw", "numstat", "hunks"] as const) {
    await cases.expectDiff(git, { format }, asked);
  }
  await cases.expectDiff(git, { to: INDEX }, asked);
  return cases.expectChanges(root, undefined, { env });
}

describe("GitRepository where core.worktree puts the work tree elsewhere than its .git", () => {
  it("answers as git for the files there, wherever in the repository it is asked", async () => {
    const { dir, git, top } = split();
    const named: [value: string, roots: readonly string[]][] = [
      [top, [dir, git, `${git}/refs`]],
      [`../../${basename(top)}`, [dir]], // from the git directory
      [`${top}/`, [dir]],
    ];
    for (const [value, roots] of named) {
      cases.git(git, "config", "core.worktree", value);
      for (const root of roots) {
        expect(await expectTree(root, top, git), `${value} in ${root}`).toEqual(CHANGES);
      }
    }
    const env = { ...cases.env, GIT_DIR: git };
    for (const root of [top, `${top}/d`, cases.dir, dir]) {
      expect(await expectTree(root, top, git, env), root).toEqual(CHANGES);
    }
    expect(cases.repository(top).infoSync()).toBeNull(); // none is found from there
  });

  it("answers for the paths of a work tree named by a link, by either spelling", async () => {
    const { dir, git, top } = split();
    symlinkSync(top, `${top}-l`, "junction");
    cases.git(git, "config", "core.worktree", `${top}-l`);
    expect(await expectTree(dir, top, git)).toEqual(CHANGES);
    expect(await expectTree(dir, `${top}-l`, git)).toEqual(CHANGES);
  });

  it("answers for a work tree above the .git's folder, and below it", async () => {
    for (const below of [false, true]) {
      const outer = cases.repo({ other: "" });
      const { dir, git, top } = split();
      const tree = below ? `${dir}/in` : outer;
      rmSync(tree, { recursive: true, force: true });
      renameSync(top, tree);
      const holding = below ? git : `${outer}/.repo`;
      if (!below) {
        renameSync(git, holding);
        cases.puts(holding, { "info/exclude": ".repo\n" });
      }
      cases.git(holding, "config", "core.worktree", tree);
      expect(await expectTree(holding, tree, holding)).toEqual(CHANGES);
      if (below) {
        expect(await expectTree(dir, tree, git)).toEqual(CHANGES);
        expect(await cases.expectChanges(tree)).toEqual(CHANGES);
      }
    }
  });

  it("answers for dotfiles kept in a bare repository, named by GIT_DIR or by a .git file", async () => {
    const home = cases.repo(FILES);
    const held = `${home}/.dotfiles`;
    renameSync(`${home}/.git`, held);
    cases.puts(held, { "info/exclude": ".dotfiles\n" });
    cases.git(held, "config", "core.bare", "true");
    const env = { ...cases.env, GIT_DIR: held };
    alter(home);
    expect(await expectTree(home, home, held, { ...env, GIT_WORK_TREE: home })).toEqual(CHANGES);
    expect(await expectTree(home, home, held, env)).toEqual([]); // bare: git fails

    cases.git(held, "config", "core.bare", "false");
    cases.git(held, "config", "core.worktree", "..");
    for (const root of [home, `${home}/d`, cases.dir]) {
      expect(await expectTree(root, home, held, env), root).toEqual(CHANGES);
    }
    expect(await expectTree(held, home, held)).toEqual(CHANGES);
    writeFileSync(`${home}/.git`, "gitdir: .dotfiles\n");
    expect(await expectTree(home, home, held)).toEqual(CHANGES);
    expect(await expectTree(`${home}/d`, home, held)).toEqual(CHANGES);
  });

  it("sees the place change, made with or without revalidate", async () => {
    const { dir, git, top } = split();
    const other = `${dir}-other`;
    cases.git(git, "config", "core.worktree", top);
    const held = cases.repository(dir);
    const once = cases.repository(dir);
    const still = new GitRepository({ root: dir, env: cases.env, revalidate: false });
    const names = (repository: GitRepository) =>
      repository.untrackedSync()?.toString().split("\0").slice(0, -1) ?? null;
    expect([names(held), names(still)]).toEqual([
      ["d/new", "new"],
      ["d/new", "new"],
    ]);

    renameSync(top, other); // the folder goes
    expect(await cases.expectChanges(dir)).toEqual([]);
    expect(names(held)).toBeNull();
    cases.git(git, "config", "core.worktree", other); // another is named
    expect(await cases.expectChanges(dir)).toEqual(CHANGES);
    expect(names(held)).toEqual(["d/new", "new"]);
    mkdirSync(top);
    cases.puts(top, { here: "" });
    cases.git(git, "config", "core.worktree", top);
    expect(names(held)).toEqual(["here"]);
    expect(names(once)).toEqual(["here"]);
    still.clear();
    expect(names(still)).toEqual(["here"]);
  });

  it("answers as git where no folder is there: what needs no work tree, or nothing", async () => {
    const { dir, git, top } = split();
    const opened: [value: string, opens: boolean, shown?: string][] = [
      [`${top}/none`, true, `${top}/none`], // an absolute one may miss its last name
      [`${top}/f`, true, `${top}/f`],
      [`${top}/none/more`, false],
      ["../../none", false],
      [`../../${basename(top)}/f`, false],
      ["", false],
    ];
    for (const [value, opens, shown] of opened) {
      const config = `[core]\n\trepositoryformatversion = 0\n\tworktree = ${value}\n`;
      cases.puts(git, { config });
      const repository = cases.repository(dir);
      const says = await cases.ask(dir, ["rev-parse", "--show-toplevel"]);
      expect([says === null, repository.infoSync()?.top], value).toEqual([!opens, shown]);
      if (opens) {
        expect(says!.toString()).toBe(`${shown}\n`);
      }
      expect(await cases.expectChanges(dir), value).toEqual([]);
      await cases.expectUntracked(dir);
      await cases.expectPlaced(dir, [`${top}/f`]);
      await cases.expectRefs(dir, ["HEAD", "main"]);
      expect(repository.configSync(), value).toEqual(await cases.configEntries(dir));
      expect(repository.logSync()?.length, value).toBe(opens ? 1 : undefined);
    }
  });

  it.skipIf(isWindows)("gives the index as git where there is no work tree to look into", async () => {
    const { dir, git, top } = split();
    for (const [key, value] of [
      ["core.worktree", `${top}/none`],
      ["core.bare", "true"],
    ] as const) {
      cases.git(git, "config", key, value);
      for (const root of [dir, git]) {
        expect(await cases.expectTracked(root)).toHaveLength(5);
        await cases.expectTracked(root, { folders: ["d"] });
        await cases.expectUntracked(root); // goes into the work tree: git fails
        expect(cases.repository(root).trackedSync({ unchecked: true })).toBeNull();
        expect(await cases.expectDiff(git, { to: INDEX }, { root })).toBe("");
      }
    }
  });
});

const valuesOf = (entries: readonly GitConfigEntry[] | null, name: string): (string | null)[] =>
  (entries ?? []).filter(([key]) => key === name).map(([, value]) => value);

/** Expects in `root`, in the repository whose top is `top`, what git says by the config it reads; gives its entries. */
async function expectRead(root: string, top: string, env: Env): Promise<GitConfigEntry[] | null> {
  const repository = cases.repository(root, env);
  const entries = await cases.configEntries(root, false, env);
  expect(repository.configSync(), root).toEqual(entries);
  expect(repository.configSync({ local: true }), root).toEqual(await cases.configEntries(root, true, env));
  const short = await cases.ask(root, ["rev-parse", "--short", "HEAD"], env);
  expect(repository.shortIdSync("HEAD"), root).toBe(short && short.toString().trimEnd());
  await expectTree(root, top, `${top}/.git`, env);
  return entries;
}

describe("GitRepository where the environment names the user's files by relative paths", () => {
  it("reads them from the top of the work tree, wherever in it it is asked", async () => {
    const dir = cases.repo(FILES);
    alter(dir);
    cases.puts(dir, {
      ".git/info/exclude": "h/\n/.gitconfig\n",
      "h/.gitconfig": "[by]\nhome = 1\n[core]\nabbrev = 11\n[include]\npath = more\n",
      "h/more": "[by]\nmore = 1\n",
      "h/git/config": "[by]\nxdg = 1\n",
      ".gitconfig": '[includeIf "gitdir:~/"]\npath = h/more\n', // the home's realpath, as its path is relative
      "h/git/ignore": "left\n",
      left: "",
      "h/git/attributes": "f k=xdg\n",
      "h/.config/git/config": "[by]\ndot = 1\n",
      "h/.config/git/attributes": "f k=dot\n",
      "d/h/.gitconfig": "[by]\nbelow = 1\n",
    });
    const rows: readonly [env: Env, hits: readonly string[]][] = [
      [{ HOME: "h" }, ["by.home", "by.more"]],
      [{ HOME: "h", XDG_CONFIG_HOME: undefined }, ["by.dot", "by.home", "by.more"]],
      [{ HOME: "h", XDG_CONFIG_HOME: "h" }, ["by.xdg", "by.home", "by.more"]],
      [{ HOME: "." }, ["by.more"]],
      [{ HOME: "./h/../d/h" }, ["by.below"]],
      [{ HOME: `../${basename(dir)}/h/` }, ["by.home", "by.more"]],
      [{ XDG_CONFIG_HOME: "h" }, ["by.xdg"]],
      [{ GIT_CONFIG_GLOBAL: "h/more" }, ["by.more"]],
      [{ GIT_CONFIG_GLOBAL: "none" }, []],
      [{ GIT_CONFIG_SYSTEM: "h/more", GIT_CONFIG_NOSYSTEM: undefined }, ["by.more"]],
    ];
    for (const [more, hits] of rows) {
      const env = { ...cases.env, ...more };
      for (const root of [dir, `${dir}/d`]) {
        const read = (await expectRead(root, dir, env))?.map(([key]) => key).filter((key) => key.startsWith("by."));
        expect(read, `${JSON.stringify(more)} in ${root}`).toEqual(hits);
      }
    }
    const env = { ...cases.env, XDG_CONFIG_HOME: "h" };
    expect(await cases.expectPlaced(`${dir}/d`, [`${dir}/left`, `${dir}/f`], env)).toEqual({
      [`${dir}/left`]: [true, "unspecified", "ignored"],
      [`${dir}/f`]: [false, "xdg", "clean"],
    });
  });

  it("sees such a file made, changed and removed", async () => {
    const dir = cases.repo(FILES);
    const env = { ...cases.env, HOME: "h" };
    const repository = cases.repository(`${dir}/d`, env);
    for (const text of [undefined, "[a]\nb = 1\n", "[a]\nb = 22\n", undefined]) {
      rmSync(`${dir}/h`, { recursive: true, force: true });
      cases.puts(dir, text === undefined ? {} : { "h/.gitconfig": text });
      expect(repository.configSync(), text).toEqual(await cases.configEntries(`${dir}/d`, false, env));
    }
  });

  it("reads them where git is started when that is outside the work tree, and leaves to git what goes there", async () => {
    const { dir, git, top } = split();
    cases.git(git, "config", "core.worktree", top);
    cases.puts(dir, { "h/.gitconfig": "[by]\nstart = 1\n[core]\nabbrev = 11\n" });
    cases.puts(top, { "h/.gitconfig": "[by]\ntop = 1\n[core]\nabbrev = 12\n" });
    const env = { ...cases.env, HOME: "h" };
    const repository = cases.repository(dir, env);
    expect(repository.configSync()).toContainEqual(["by.start", "1"]);
    expect(repository.configSync()).toEqual(await cases.configEntries(dir, false, env));
    expect(repository.shortIdSync("HEAD")).toHaveLength(11);
    await cases.expectTracked(dir, {}, { env });
    expect([repository.untrackedSync(), repository.statusSync([`${top}/f`])]).toEqual([null, ["unknown"]]);
  });
});

describe("GitRepository where an include hangs on how git names the git directory", () => {
  it.skipIf(isWindows)("takes the name PWD gives the folder git is in, where it is that folder", async () => {
    const dir = cases.repo(FILES);
    const link = `${dir}-l`;
    symlinkSync(dir, link);
    cases.puts(dir, { ".git/name": "[by]\nname = 1\n", ".git/real": "[by]\nreal = 1\n" });
    cases.git(dir, "config", `includeIf.gitdir:${link}/.path`, "name");
    cases.git(dir, "config", `includeIf.gitdir:${dir}/.path`, "real");
    const rows: readonly [root: string, more: Env, named: boolean][] = [
      [link, { PWD: link }, true],
      [dir, { PWD: link }, true],
      [link, { PWD: dir }, false],
      [link, { PWD: undefined }, false],
      [link, { PWD: "" }, false],
      [link, { PWD: cases.dir }, false],
      [link, { PWD: `${link}/none` }, false],
      [link, { PWD: `${link}/d/..` }, true],
      [`${link}/d`, { PWD: `${link}/d` }, false],
      [`${link}/.git`, { PWD: `${link}/.git` }, true],
      [link, { PWD: link, GIT_DIR: ".git" }, true],
      [dir, { GIT_DIR: `${link}/.git` }, true],
      [`${dir}/d`, { GIT_DIR: `${link}/.git`, GIT_WORK_TREE: ".." }, false],
    ];
    for (const [root, more, named] of rows) {
      const env = { ...cases.env, ...more };
      const entries = await cases.configEntries(root, false, env);
      const asked = `${JSON.stringify(more)} in ${root}`;
      expect(cases.repository(root, env).configSync(), asked).toEqual(entries);
      expect([valuesOf(entries, "by.name"), valuesOf(entries, "by.real")], asked).toEqual([named ? ["1"] : [], ["1"]]);
    }
  });

  it.skipIf(isWindows)("takes the branch HEAD comes to through links and symbolic refs", async () => {
    const dir = cases.repo(FILES);
    const git = `${dir}/.git`;
    cases.git(dir, "branch", "other");
    cases.git(dir, "tag", "t");
    for (const branch of ["main", "other", "none", "t", "deep/"]) {
      cases.puts(git, { [`in-${branch.replace("/", "")}`]: `[by]\nbranch = ${branch}\n` });
      cases.git(dir, "config", `includeIf.onbranch:${branch}.path`, `in-${branch.replace("/", "")}`);
    }
    const ref = (name: string, target: string) => cases.git(dir, "symbolic-ref", name, target);
    const rows: readonly [name: string, change: () => void, branch: string[]][] = [
      ["HEAD a link to a branch", () => headLink("refs/heads/other"), ["other"]],
      ["HEAD a link to a tag", () => headLink("refs/tags/t"), []],
      ["HEAD a link to no ref git has", () => headLink("refs/heads/none"), ["none"]],
      ["a branch that is another's name", () => ref("refs/heads/main", "refs/heads/other"), ["other"]],
      ["one leading to a packed branch", () => cases.git(dir, "pack-refs", "--all"), ["other"]],
      ["two of them", () => ref("refs/heads/a", "refs/heads/main"), ["other"]],
      ["one leading to none", () => ref("refs/heads/other", "refs/heads/deep/er"), ["deep/"]],
      ["one leading to itself", () => ref("refs/heads/other", "refs/heads/main"), []],
      ["a broken branch", () => cases.puts(git, { "refs/heads/main": "garbage\n" }), []],
    ];
    const headLink = (target: string) => {
      rmSync(`${git}/HEAD`);
      symlinkSync(target, `${git}/HEAD`);
    };
    const kept = cases.repository(dir);
    for (const [name, change, branch] of rows) {
      change();
      if (name.startsWith("a branch")) {
        rmSync(`${git}/HEAD`);
        cases.puts(git, { HEAD: "ref: refs/heads/main\n" });
      } else if (name === "two of them") {
        cases.puts(git, { HEAD: "ref: refs/heads/a\n" });
      }
      const entries = await cases.configEntries(dir);
      expect([kept.configSync(), cases.repository(dir).configSync()], name).toEqual([entries, entries]);
      expect(valuesOf(entries, "by.branch"), name).toEqual(branch);
    }
  });
});
