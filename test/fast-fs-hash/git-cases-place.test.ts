import { mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";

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
