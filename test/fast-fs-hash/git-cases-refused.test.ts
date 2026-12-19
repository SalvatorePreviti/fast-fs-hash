import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { afterAll, afterEach, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-refused");
const isWindows = process.platform === "win32";
/** The user's config, none between two tests. */
const global = `${cases.dir}/home/.gitconfig`;

afterEach(() => rmSync(global, { force: true }));
afterAll(() => cases.clean());

type Env = typeof cases.env;

/** Expects GitRepository to find a repository from `root` where git does, and to answer nothing else where not. */
async function expectOpened(root: string, env: Env, opens: boolean, title = ""): Promise<void> {
  const said = await cases.ask(root, ["rev-parse", "--absolute-git-dir"], env);
  const repository = cases.repository(root, env);
  const info = repository.infoSync();
  const ours = [info?.gitDir ?? null, repository.refsSync(["HEAD"]) !== null, repository.configSync() !== null];
  const dir = said?.toString().trimEnd() ?? null;
  expect(ours, title).toEqual([dir, dir !== null, dir !== null]);
  expect(dir !== null, `${title}: git`).toBe(opens);
}

describe("a repository of another owner", () => {
  const other: Env = { ...cases.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };

  /** The environment with `text` as the user's config. */
  function configured(text: string): Env {
    writeFileSync(global, text);
    return other;
  }

  it("is answered where safe.directory names it, read as git reads it", async () => {
    const dir = realpathSync.native(cases.repo({ "sub/a": "a" })).replaceAll("\\", "/");
    const parent = dir.slice(0, dir.lastIndexOf("/"));
    const name = dir.slice(parent.length + 1);
    const upper = `${parent}/${name.toUpperCase()}`;
    symlinkSync(dir, `${cases.dir}/home/link`, "junction");
    writeFileSync(`${cases.dir}/home/more`, `[safe]\ndirectory = ${dir}\n`);
    mkdirSync(`${dir}/*`);
    const rows: readonly (readonly [text: string, opens: boolean])[] = [
      ["", false],
      [`directory = ${dir}`, true],
      [`directory = ${dir}/`, true],
      [`directory = ${dir}/.`, true],
      [`directory = ${dir}/sub/..`, true],
      [`directory = ${dir}/.git`, false],
      [`directory = ${dir}/*`, false],
      [`directory = ${dir}/sub`, false],
      [`directory = ${parent}`, false],
      [`directory = ${parent}/*`, true],
      [`directory = ${parent}/*/`, false],
      [`directory = ${parent}/**`, false],
      ["directory = /*", true],
      ["directory = *", true],
      [`directory = ${name}`, false],
      ["directory = ./", false],
      ["directory = ~/link", true],
      ["directory = ~/none", false],
      ["directory = ~/none/none", false],
      [`directory = :(optional)${dir}`, true],
      [`directory = :(optional)${dir}/none`, false],
      [`directory = ${upper}`, false],
      ["directory", false],
      ["directory =", false],
      [`directory = ${dir}\ndirectory =`, false],
      ["directory = *\ndirectory", false],
      [`directory =\ndirectory = ${dir}`, true],
      [`directory = ${dir}\ndirectory = /elsewhere`, true],
      [`directory = ~no-such-user-x/y\ndirectory = ${dir}`, false],
      [`directory = ${dir}\ndirectory = ~no-such-user-x/y`, false],
      [`Directory = ${dir}`, true],
      [`bareRepository = explicit\ndirectory = ${dir}`, true],
      [`bareRepository = bogus\ndirectory = ${dir}`, true],
      ["[include]\npath = more", true],
      [`[includeIf "gitdir:${dir}/"]\npath = more`, false],
      ['[includeIf "gitdir:**"]\npath = more', false],
      ['[includeIf "onbranch:main"]\npath = more', false],
    ];
    for (const [text, opens] of rows) {
      if (isWindows && text.includes("~no-such-user")) {
        continue;
      }
      await expectOpened(dir, configured(`[safe]\n${text}\n`), opens, text);
    }
    await expectOpened(dir, configured("[safe]\ndirectory = .\n"), true, "git started in its top");
    await expectOpened(`${dir}/sub`, other, false, "git started below its top");
    await expectOpened(`${dir}/sub`, configured(`[safe]\ndirectory = ${dir}\n`), true, "from below");
    await expectOpened(dir, configured(`[safe]\ndirectory = ${dir}\n[a\n`), false, "a config git cannot parse");
  });

  it("is judged by the system's and the user's config and the environment's, never by its own", async () => {
    const dir = realpathSync.native(cases.repo({ a: "a" })).replaceAll("\\", "/");
    configured("");
    const system = `${cases.dir}/home/system`;
    writeFileSync(system, `[safe]\ndirectory = ${dir}\n`);
    const counted = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory" };
    cases.git(dir, "config", "safe.directory", "*");
    await expectOpened(dir, other, false, "its own config");
    await expectOpened(dir, { ...other, ...counted, GIT_CONFIG_VALUE_0: dir }, true, "GIT_CONFIG_COUNT");
    await expectOpened(dir, { ...other, GIT_CONFIG_PARAMETERS: `'safe.directory=${dir}'` }, true, "git -c");
    await expectOpened(dir, { ...other, GIT_CONFIG_GLOBAL: system }, true, "GIT_CONFIG_GLOBAL");
    const named = { ...other, GIT_CONFIG_NOSYSTEM: undefined, GIT_CONFIG_SYSTEM: system };
    await expectOpened(dir, named, true, "GIT_CONFIG_SYSTEM");
    await expectOpened(dir, { ...named, GIT_CONFIG_PARAMETERS: "'safe.directory'" }, false, "taken back by git -c");
    await expectOpened(dir, { ...named, GIT_CONFIG_NOSYSTEM: "1" }, false, "GIT_CONFIG_NOSYSTEM");
  });

  it("is never asked for its owner where GIT_DIR names it, and by what git takes for true", async () => {
    const dir = cases.repo({ a: "a" });
    configured("");
    await expectOpened(dir, { ...other, GIT_DIR: ".git" }, true, "GIT_DIR");
    const rows: readonly (readonly [value: string, opens: boolean])[] = [
      ["", true],
      ["0", true],
      ["false", true],
      ["No", true],
      ["1", false],
      ["yes", false],
      ["2", false],
      ["maybe", false],
    ];
    for (const [value, opens] of rows) {
      await expectOpened(dir, { ...cases.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: value }, opens, value);
    }
    await expectOpened(dir, { ...cases.env, GIT_DIR: ".git", GIT_TEST_ASSUME_DIFFERENT_OWNER: "maybe" }, true);
  });

  it("is named by the top of its work tree, by its folder where it has none", async () => {
    const dir = realpathSync.native(cases.repo({ a: "a" })).replaceAll("\\", "/");
    cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
    cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
    const only = (named: string) => configured(`[safe]\ndirectory = ${named}\n`);
    await expectOpened(`${dir}-l`, only(dir), false, "a linked work tree by the main one");
    await expectOpened(`${dir}-l`, only(`${dir}-l`), true, "a linked work tree by itself");
    await expectOpened(`${dir}-b`, only(`${dir}-b`), true, "a bare one by its folder");
    await expectOpened(`${dir}-b/refs`, only(`${dir}-b`), true, "a bare one from below");
    await expectOpened(`${dir}-b/refs`, only("."), false, "a bare one from below by .");
    await expectOpened(`${dir}/.git`, only(dir), false, "from the git directory by the work tree");
    await expectOpened(`${dir}/.git`, only(`${dir}/.git`), true, "from the git directory by it");
    await expectOpened(dir, { ...only(dir), GIT_WORK_TREE: cases.dir }, true, "GIT_WORK_TREE elsewhere");
  });

  it("gives no answer at all, and is answered as any other once named", async () => {
    const dir = cases.repo({ a: "a", ".gitignore": "x\n" });
    cases.puts(dir, { a: "b", x: "" });
    const refused = cases.repository(dir, configured(""));
    const head = cases.git(dir, "rev-parse", "HEAD");
    const asked = [`${dir}/a`];
    expect([
      refused.statusSync(asked),
      refused.isIgnoredSync(asked),
      refused.attributeSync(asked, "text"),
      refused.trackedSync(),
      refused.untrackedSync(),
      refused.changesSync(),
      refused.diffSync(),
      refused.diffSync({ from: head, to: head }),
      refused.resolveSync(["HEAD"]),
      refused.readSync([head]),
      refused.treeSync(head),
      refused.logSync(),
      refused.worktreesSync(),
      refused.refListSync(),
      refused.shortIdSync(head),
      refused.configSync({ local: true }),
      refused.infoSync(),
    ]).toEqual([["unknown"], [null], [null], ...Array.from({ length: 14 }, () => null)]);
    expect(cases.repository(dir, configured("[safe]\ndirectory = *\n")).statusSync(asked)).toEqual(["modified"]);
  });

  it("is judged again by a kept GitRepository once the user's config or a link it names moves", () => {
    const dir = cases.repo({ a: "a" });
    const aside = cases.repo({ a: "a" });
    const link = `${cases.dir}/home/moving`;
    symlinkSync(dir, link, "junction");
    const repository = cases.repository(dir, configured("[safe]\ndirectory = ~/moving\n"));
    const opens = () => [repository.infoSync() !== null, repository.trackedSync() !== null];
    expect(opens()).toEqual([true, true]);
    rmSync(link);
    symlinkSync(aside, link, "junction");
    expect(opens(), "the link leads elsewhere").toEqual([false, false]);
    configured("[safe]\ndirectory = *\n");
    expect(opens(), "named by the config").toEqual([true, true]);
    configured("");
    expect(opens(), "no longer named").toEqual([false, false]);
  });

  it("leaves a submodule's changes to the superproject's, as git asks no owner of it", async () => {
    const inner = cases.repo({ a: "a" });
    const dir = realpathSync.native(cases.repo({ b: "b" })).replaceAll("\\", "/");
    cases.git(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", inner, "m");
    cases.commit(dir);
    cases.puts(dir, { "m/a": "changed" });
    const env = configured(`[safe]\ndirectory = ${dir}\n`);
    const said = await cases.ask(dir, ["status", "--porcelain", "-z", "--no-renames"], env);
    expect(said?.toString()).toBe(" M m\0");
    expect(cases.repository(dir, env).changesSync()?.toString()).toBe(said?.toString());
    expect(cases.repository(dir, env).statusSync([`${dir}/m`])).toEqual(["modified"]);
  });
});

describe("safe.bareRepository", () => {
  it("turns down a repository found by its own folder, but for a .git and what lies in one", async () => {
    const dir = cases.repo({ a: "a" });
    cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
    cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
    cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}.git`);
    cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}/.git/modules/m`);
    const linked = cases.git(`${dir}-l`, "rev-parse", "--absolute-git-dir");
    const by = (value: string): Env => ({ ...cases.env, GIT_CONFIG_PARAMETERS: `'safe.barerepository${value}'` });
    for (const bare of [`${dir}-b`, `${dir}-b/objects`, `${dir}.git`]) {
      await expectOpened(bare, by("=explicit"), false, bare);
      await expectOpened(bare, by("=all"), true, bare);
      await expectOpened(bare, { ...by("=explicit"), GIT_DIR: "." }, !bare.endsWith("objects"), bare);
    }
    for (const within of [`${dir}/.git`, `${dir}/.git/refs`, linked, `${dir}/.git/modules/m`]) {
      await expectOpened(within, by("=explicit"), true, within);
      await expectOpened(within, by("=bogus"), false, within);
    }
    for (const value of ["", "=", "=Explicit", "=true"]) {
      await expectOpened(`${dir}-b`, by(value), false, value);
      await expectOpened(dir, by(value), true, value);
      await expectOpened(`${dir}-l`, by(value), true, value);
    }
    await expectOpened(
      `${dir}-b`,
      { ...cases.env, GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit' 'safe.bareRepository=all'" },
      true,
      "the last one",
    );
  });

  it("is not read from the repository's own config, and from the user's again once that moves", async () => {
    const dir = cases.repo({ a: "a" });
    cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
    cases.git(`${dir}-b`, "config", "safe.bareRepository", "explicit");
    writeFileSync(global, "");
    await expectOpened(`${dir}-b`, cases.env, true);
    const repository = cases.repository(`${dir}-b`);
    expect(repository.infoSync()).not.toBeNull();
    writeFileSync(global, "[safe]\nbareRepository = explicit\n");
    expect(repository.infoSync()).toBeNull();
    writeFileSync(global, "");
    expect(repository.infoSync()).not.toBeNull();
  });
});
