import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import type { GitRepository } from "fast-fs-hash";
import { afterAll, afterEach, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-refused", { logs: true });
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
    const dir = cases.kept(() => {
      const dir = realpathSync.native(cases.repo({ "sub/a": "a" })).replaceAll("\\", "/");
      mkdirSync(`${dir}/*`);
      return dir;
    });
    const parent = dir.slice(0, dir.lastIndexOf("/"));
    const name = dir.slice(parent.length + 1);
    const upper = `${parent}/${name.toUpperCase()}`;
    symlinkSync(dir, `${cases.dir}/home/link`, "junction");
    writeFileSync(`${cases.dir}/home/more`, `[safe]\ndirectory = ${dir}\n`);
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
      ...(gitIs(52) // an older one takes the mark for a part of the path
        ? ([
            [`directory = :(optional)${dir}`, true],
            [`directory = :(optional)${dir}/none`, false],
          ] as const)
        : []),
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
    const dir = cases.kept(() => {
      const dir = realpathSync.native(cases.repo({ a: "a" })).replaceAll("\\", "/");
      cases.git(dir, "config", "safe.directory", "*");
      return dir;
    });
    configured("");
    const system = `${cases.dir}/home/system`;
    writeFileSync(system, `[safe]\ndirectory = ${dir}\n`);
    const counted = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory" };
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
    const dir = cases.keptRepo({ a: "a" });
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

  it("is told by SUDO_UID to root alone", async () => {
    const dir = cases.keptRepo({ a: "a" });
    configured("");
    await expectOpened(dir, { ...cases.env, SUDO_UID: "1" }, true);
  });

  it.skipIf(isWindows)("is the user's through as many links to its git directory as git follows", async () => {
    for (const count of [33, 34]) {
      const dir = cases.kept(() => {
        const dir = realpathSync.native(cases.repo({ a: "a" }));
        renameSync(`${dir}/.git`, `${dir}-git`);
        mkdirSync(`${dir}-links`);
        for (let i = 1; i <= 34; ++i) {
          symlinkSync(i === 1 ? `${dir}-git` : String(i - 1), `${dir}-links/${i}`);
        }
        writeFileSync(`${dir}/.git`, `gitdir: ${dir}-links/${count}\n`);
        return dir;
      });
      // git opens the path as written first: macOS follows 32 links there
      await expectOpened(dir, cases.env, count === 33 && process.platform !== "darwin", `${count} links`);
    }
  });

  it("is named by the top of its work tree, by its folder where it has none", async () => {
    const dir = cases.kept(() => {
      const dir = realpathSync.native(cases.repo({ a: "a" })).replaceAll("\\", "/");
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
      return dir;
    });
    const only = (named: string) => configured(`[safe]\ndirectory = ${named}\n`);
    await expectOpened(`${dir}-l`, only(dir), false, "a linked work tree by the main one");
    await expectOpened(`${dir}-l`, only(`${dir}-l`), true, "a linked work tree by itself");
    await expectOpened(`${dir}-b`, only(`${dir}-b`), true, "a bare one by its folder");
    await expectOpened(`${dir}-b/refs`, only(`${dir}-b`), true, "a bare one from below");
    await expectOpened(`${dir}-b/refs`, only("."), false, "a bare one from below by .");
    await expectOpened(`${dir}/.git`, only(dir), false, "from the git directory by the work tree");
    await expectOpened(`${dir}/.git`, only(`${dir}/.git`), true, "from the git directory by it");
    await expectOpened(dir, { ...only(dir), GIT_WORK_TREE: dirname(dir) }, true, "GIT_WORK_TREE elsewhere");
  });

  it("gives no answer at all, and is answered as any other once named", async () => {
    const dir = cases.keptRepo({ a: "a", ".gitignore": "x\n" }, (dir) => cases.puts(dir, { a: "b", x: "" }));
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
      refused.logRecordsSync(),
      refused.worktreesSync(),
      refused.refListSync(),
      refused.shortIdSync(head),
      refused.configSync({ local: true }),
      refused.infoSync(),
    ]).toEqual([["unknown"], [null], [null], ...Array.from({ length: 15 }, () => null)]);
    expect(cases.repository(dir, configured("[safe]\ndirectory = *\n")).statusSync(asked)).toEqual(["modified"]);
  });

  it("is judged again by a kept GitRepository once the user's config or a link it names moves", () => {
    const dir = cases.keptRepo({ a: "a" });
    const aside = cases.keptRepo({ a: "a" });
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
    const dir = cases.kept(() => {
      const inner = cases.repo({ a: "a" });
      const dir = realpathSync.native(cases.repo({ b: "b" })).replaceAll("\\", "/");
      cases.git(dir, "submodule", "--quiet", "add", inner, "m");
      cases.commit(dir);
      cases.puts(dir, { "m/a": "changed" });
      return dir;
    });
    const env = configured(`[safe]\ndirectory = ${dir}\n`);
    const said = await cases.ask(dir, ["status", "--porcelain", "-z", "--no-renames"], env);
    expect(said?.toString()).toBe(" M m\0");
    expect(cases.repository(dir, env).changesSync()?.toString()).toBe(said?.toString());
    expect(cases.repository(dir, env).statusSync([`${dir}/m`])).toEqual(["modified"]);
  });
});

describe("safe.bareRepository", () => {
  it("turns down a repository found by its own folder, but for a .git and what lies in one", async () => {
    const { dir, linked } = cases.kept(() => {
      const dir = cases.repo({ a: "a" });
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}.git`);
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}/.git/modules/m`);
      const linked = cases.git(`${dir}-l`, "rev-parse", "--absolute-git-dir");
      return { dir, linked };
    });
    const by = (value: string): Env => ({
      ...cases.env,
      GIT_CONFIG_PARAMETERS: `'safe.barerepository${value}'`,
    });
    for (const bare of [`${dir}-b`, `${dir}-b/objects`, `${dir}.git`]) {
      await expectOpened(bare, by("=explicit"), false, bare);
      await expectOpened(bare, by("=all"), true, bare);
      await expectOpened(bare, { ...by("=explicit"), GIT_DIR: "." }, !bare.endsWith("objects"), bare);
    }
    for (const within of [`${dir}/.git`, `${dir}/.git/refs`, linked, `${dir}/.git/modules/m`]) {
      await expectOpened(within, by("=explicit"), true, within);
      await expectOpened(within, by("=bogus"), false, within);
    }
    const unknown = ["=", "=Explicit", "=true"];
    for (const value of unknown) {
      await expectOpened(`${dir}-b`, by(value), false, value);
    }
    for (const value of ["", ...unknown]) {
      await expectOpened(dir, by(value), true, value);
      await expectOpened(`${dir}-l`, by(value), true, value);
    }
    await expectOpened(
      `${dir}-b`,
      {
        ...cases.env,
        GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit' 'safe.bareRepository=all'",
      },
      true,
      "the last one",
    );
  });

  it("turns down a bare repository for a key of no value, where git crashes", () => {
    const dir = cases.keptRepo({ a: "a" }, (dir) => cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`));
    const env = { ...cases.env, GIT_CONFIG_PARAMETERS: "'safe.barerepository'" };
    const repository = cases.repository(`${dir}-b`, env);
    expect([repository.infoSync(), repository.refsSync(["HEAD"]), repository.configSync()]).toEqual([null, null, null]);
  });

  it("is not read from the repository's own config, and from the user's again once that moves", async () => {
    const dir = cases.keptRepo({ a: "a" }, (dir) => {
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
      cases.git(`${dir}-b`, "config", "safe.bareRepository", "explicit");
    });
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

describe("a config value git refuses", () => {
  type Asked = readonly [
    git: readonly string[],
    ours: (repository: GitRepository, dir: string) => unknown,
    input?: string,
    also?: readonly string[], // another command of git the answer is of
  ];

  /** Each question, as git and as GitRepository are asked it. */
  const QUESTIONS: Readonly<Record<string, Asked>> = {
    info: [["rev-parse", "--show-toplevel"], (git) => git.infoSync()],
    worktrees: [["worktree", "list"], (git) => git.worktreesSync()],
    refList: [["for-each-ref"], (git) => git.refListSync()],
    refs: [["rev-parse", "HEAD"], (git) => git.refsSync(["HEAD"])],
    resolve: [["rev-parse", "--verify", "HEAD~1"], (git) => git.resolveSync(["HEAD~1"])],
    shortId: [["rev-parse", "--short", "HEAD"], (git) => git.shortIdSync(git.resolveSync(["HEAD"])?.[0] ?? "")],
    read: [["cat-file", "--batch"], (git) => git.readSync(["HEAD"]), "HEAD\n"],
    tree: [["ls-tree", "HEAD"], (git) => git.treeSync("HEAD")],
    mergeBases: [["merge-base", "--all", "HEAD", "HEAD~1"], (git) => git.mergeBasesSync("HEAD", "HEAD~1")],
    isAncestor: [["merge-base", "--is-ancestor", "HEAD~1", "HEAD"], (git) => git.isAncestorSync("HEAD~1", "HEAD")],
    aheadBehind: [["rev-list", "--count", "HEAD...HEAD~1"], (git) => git.aheadBehindSync("HEAD", "HEAD~1")],
    mergedInto: [["for-each-ref", "--merged", "HEAD"], (git) => git.mergedIntoSync("HEAD")],
    containing: [["for-each-ref", "--contains", "HEAD~1"], (git) => git.refsContainingSync("HEAD~1")],
    log: [["log", "--format=%H"], (git) => git.logSync()],
    local: [["config", "--local", "--list"], (git) => git.configSync({ local: true })],
    config: [["config", "--list"], (git) => git.configSync()],
    ignored: [["check-ignore", "--no-index", "x.o"], (git, dir) => git.isIgnoredSync([`${dir}/x.o`])[0]],
    tracked: [["ls-files"], (git) => git.trackedSync()],
    others: [["ls-files", "-o"], (git) => git.untrackedSync({ excludeStandard: false })],
    untracked: [["ls-files", "-o", "--exclude-standard"], (git) => git.untrackedSync()],
    attribute: [["check-attr", "k", "a"], (git, dir) => git.attributeSync([`${dir}/a`], "k")[0]],
    status: [
      ["diff", "--name-status"],
      (git, dir) => git.statusSync([`${dir}/a`])[0],
      "",
      ["ls-files", "-o", "--exclude-standard"],
    ],
    changes: [["status", "--porcelain"], (git) => git.changesSync()],
    diffTrees: [["diff", "--raw", "HEAD~1", "HEAD"], (git) => git.diffSync({ from: "HEAD~1", to: "HEAD" })],
    diffIndex: [["diff", "--raw", "--cached", "HEAD"], (git) => git.diffSync({ from: "HEAD", to: { index: true } })],
    diff: [["diff", "--raw", "HEAD"], (git) => git.diffSync()],
    moved: [["diff", "--color-moved", "HEAD"], (git) => git.diffRecordsSync({ moved: true })],
  };
  const ALL = Object.keys(QUESTIONS);
  const but = (...names: string[]) => ALL.filter((name) => !names.includes(name));
  const DIFFS = ["log", "status", "changes", "diffTrees", "diffIndex", "diff", "moved"];
  const COMPARES = DIFFS.filter((name) => name !== "log");
  const WALKS = ["tree", "mergeBases", "isAncestor", "aheadBehind", "mergedInto", "containing"];
  const OPENS = but("local", "config");
  const INDEX = ["tracked", "others", "untracked", "attribute", "status", "changes", "diffIndex", "diff", "moved"];
  const SETTINGS = but("local", "config", "ignored");
  const REVISIONS = ["refs", "resolve", "shortId", "read", ...WALKS, ...DIFFS.filter((name) => name !== "status")];
  const HOOKS = ALL.filter((name) =>
    [...WALKS, ...DIFFS, "resolve", "local", "ignored", "untracked", "attribute"].includes(name),
  );

  /** The questions answered whatever value git refuses, but of the keys the answer rests on: those. */
  const NAMES = ["core.ignoreCase", "core.precomposeUnicode"];
  const ATTRIBUTE = [
    ...NAMES,
    "core.commitGraph",
    "core.useReplaceRefs",
    "core.maxTreeDepth",
    "core.attributesFile",
    "attr.tree",
  ];
  const FILES = [...ATTRIBUTE, "core.sparseCheckout", "core.sparseCheckoutCone", "sparse.expectFilesOutsideOfPatterns"];
  const STATUS = [
    ...FILES,
    "core.autocrlf",
    "core.fileMode",
    "core.symlinks",
    "core.trustCtime",
    "core.checkStat",
    "core.useNanosec",
    "diff.orderFile",
  ];
  const RULED = [...STATUS, "core.excludesFile"];
  const DIFF = [...RULED, "diff.submodule", "diff.autoRefreshIndex"];
  const RESTS: Readonly<Record<string, readonly string[]>> = {
    ignored: NAMES, // x.o is ignored by .gitignore, whatever core.excludesFile holds
    tracked: FILES,
    others: FILES,
    untracked: ["core.excludesFile", ...FILES],
    attribute: ATTRIBUTE,
    status: STATUS,
    diffTrees: [...DIFF, "core.hooksPath"], // HEAD~1 is asked for as resolve asks for it
    diffIndex: DIFF,
    diff: DIFF,
    moved: [...DIFF, "core.whitespace"],
    changes: [
      ...RULED,
      "diff.ignoreSubmodules",
      "diff.renames",
      "diff.renameLimit",
      "status.renames",
      "status.renameLimit",
      "status.showUntrackedFiles",
    ],
  };
  /** Those of `names`, on which git fails for a value of `key`, that GitRepository gives no answer to either: config
   *  gives the entries all the same. */
  const unanswered = (names: readonly string[], key: string) =>
    names.filter((name) => !["config", "local"].includes(name) && (!(name in RESTS) || RESTS[name].includes(key)));

  /** The names of the questions git fails on, and those GitRepository gives no answer to, of `asked`. */
  async function refused(dir: string, asked: readonly string[] = ALL, env: Env = cases.env): Promise<string[][]> {
    const repository = cases.repository(dir, env);
    const said = await cases.keepAnswers(() =>
      Promise.all(
        asked.map(async (name) => {
          const [git, , input, also] = QUESTIONS[name];
          const answer = await cases.ask(dir, git, env, input);
          return also && answer !== null ? cases.ask(dir, also, env) : answer;
        }),
      ),
    );
    const none = (answer: unknown) =>
      answer === null || answer === "unknown" || (Array.isArray(answer) && (answer[0] ?? null) === null);
    return [
      asked.filter((_, i) => said[i] === null),
      asked.filter((name) => none(QUESTIONS[name][1](repository, dir))),
    ];
  }

  /** A repository with two commits. */
  const committed = (): string =>
    cases.shared("two commits", () => {
      const dir = cases.repo({ a: "a\n", ".gitattributes": "* k\n", ".gitignore": "*.o\n" });
      cases.commit(dir);
      cases.puts(dir, { a: "b\n" });
      cases.commit(dir);
      return dir;
    });

  /** A copy of {@link committed}, and how to write its config: its own lines, then `text`. */
  function configured(): [dir: string, write: (text: string) => void] {
    const dir = cases.copied(committed());
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    return [dir, (text) => writeFileSync(`${dir}/.git/config`, own + text)];
  }

  /** `key` set to `value`, undefined being a bare one, as a config file has it. */
  function entry(key: string, value: string | undefined): string {
    const [, section, sub, name] = /^([^.]+)(?:\.(.+))?\.([^.]+)$/.exec(key)!;
    const said = value === undefined ? "" : ` = "${value.replaceAll("\n", "\\n")}"`;
    return `[${section}${sub === undefined ? "" : ` "${sub}"`}]\n${name}${said}\n`;
  }

  type Row = readonly [
    key: string,
    by: readonly string[],
    bad: readonly (string | undefined)[],
    good: readonly (string | undefined)[],
  ];

  it.each<[kind: string, rows: readonly Row[]]>([
    [
      "a boolean",
      [
        ["core.fileMode", OPENS, ["maybe", "1 ", "99999999999"], [undefined, "", "YES", "010", "-1", "1k"]],
        ["core.ignoreCase", OPENS, ["maybe"], ["off"]],
        ["core.precomposeUnicode", OPENS, ["maybe"], ["no"]],
        ["core.sparseCheckout", OPENS, ["maybe"], ["no"]],
        ["core.sparseCheckoutCone", OPENS, ["maybe"], ["no"]],
        ["sparse.expectFilesOutsideOfPatterns", OPENS, ["maybe"], ["no"]],
        ["core.symlinks", OPENS, ["maybe"], ["yes"]],
        ["core.trustCtime", OPENS, ["maybe"], ["no"]],
        ["core.useReplaceRefs", SETTINGS, ["maybe"], ["no"]],
        ["diff.autoRefreshIndex", DIFFS, ["maybe"], ["no"]],
        ["index.threads", INDEX, ["maybe"], ["2", "true"]],
        // Any command of an older git ends by it
        ...(gitIs(51)
          ? ([["core.preloadIndex", ["status", "changes", "diff", "moved"], ["maybe"], ["no"]]] as const)
          : []),
        ["status.short", ["changes"], ["maybe"], ["no"]],
        ["column.ui", ["changes"], ["dens", undefined], ["nodense, auto"]],
        ["status.renames", ["changes"], ["maybe"], ["copy"]],
        ["advice.statusHints", OPENS, ["maybe"], []],
        ["advice.unheardOf", [], [], ["maybe"]],
        ["core.autocrlf", OPENS, ["inputs"], ["INPUT"]],
        ["core.safecrlf", OPENS, ["warns"], ["Warn"]],
        ["branch.autoSetupMerge", OPENS, ["Always"], ["always", "simple"]],
        ["color.advice", OPENS, ["maybe"], ["NEVER"]],
        ["index.sparse", SETTINGS, ["maybe"], ["no"]],
        ["core.commitGraph", SETTINGS, ["maybe"], ["no"]],
        ["core.warnAmbiguousRefs", REVISIONS, ["maybe"], ["no"]],
        ["diff.x.binary", [...DIFFS, "read"], ["maybe"], ["AUTO"]],
        ["diff.noPrefix", DIFFS, ["maybe"], ["no"]],
        ["diff.renames", DIFFS, ["maybe"], ["Copies"]],
        ["diff.colorMoved", DIFFS, ["Zebra"], ["zebra", undefined]],
        ["color.ui", DIFFS, ["maybe"], ["Always"]],
        ["status.showUntrackedFiles", ["changes"], ["Normal"], ["normal", "0"]],
        ["remote.x.promisor", COMPARES, ["maybe"], [undefined, "no"]],
        ["remote.promisor", COMPARES, ["maybe"], ["no"]],
        ["diff.color.binary", [...DIFFS, "read"], ["maybe"], ["auto"]],
        ["log.follow", ["log"], ["maybe"], ["no", ...(gitIs(98) ? ["merges"] : [])]],
        ...(gitIs(98)
          ? ([
              ["core.useNanosec", OPENS, ["maybe"], ["yes", undefined]],
              ["advice.historyUpdateRefs", OPENS, ["maybe"], ["no"]],
            ] as const)
          : []),
      ],
    ],
    [
      "a date format or a commit format of git log",
      [
        [
          "log.date",
          ["log"],
          [undefined, "nosuch", "ISO", "", "format", "iso-locals", "local-default", "relative-local-x"],
          ["iso", "relative-local", "format:%Y", "format-local:%Y", "auto:nosuch", "local", "iso8601-strict", "rfc"],
        ],
        ["log.date", ["log"], [], ["iso-strict-local", "short", "human", "unix-local", "raw", "default-local", "unix"]],
        [
          "format.pretty",
          ["log"],
          [undefined, "nosuch", "onelinex", "o line"],
          ["oneline", "Oneline", "onel", "%H", "format:x", "tformat:x", "", "f", "mboxrd", "reference", "e"],
        ],
      ],
    ],
    [
      "a number",
      [
        ["core.abbrev", OPENS, ["3", "maybe"], ["4", "AUTO", "no"]],
        ["core.compression", OPENS, ["10", "-2", ""], ["9", "-1"]],
        ["pack.packSizeLimit", OPENS, ["-1", "1t"], ["1g", "0x10"]],
        ["index.version", SETTINGS, ["", "1.5"], ["4"]],
        ["core.packedGitLimit", SETTINGS, ["-1"], ["1m"]],
        ["diff.context", DIFFS, ["-1", "2147483648"], ["1g"]],
        ["diff.renameLimit", DIFFS, ["x"], ["-5"]],
        ["status.renameLimit", ["changes"], ["x"], ["5"]],
        ["core.maxTreeDepth", SETTINGS, ["x"], ["100"]],
      ],
    ],
    [
      "a word",
      [
        ["core.checkStat", OPENS, ["min", undefined], ["MINIMAL"]],
        ["core.disambiguate", OPENS, ["tag"], ["Tree"]],
        ["push.default", OPENS, ["Simple", ""], ["simple"]],
        ["fetch.negotiationAlgorithm", SETTINGS, ["skip"], ["Skipping"]],
        ["diff.algorithm", DIFFS, ["fast", undefined], ["Patience"]],
        ["diff.ignoreSubmodules", DIFFS, ["None"], ["dirty"]],
        ["diff.wsErrorHighlight", DIFFS, ["all new"], ["all,new,", ""]],
        [
          "diff.colorMovedWs",
          DIFFS,
          ["x", undefined, "ignore-all-space,allow-indentation-change", "", "no,x"],
          ["no, ignore-all-space", ",no", "x,no,ignore-all-space"],
        ],
        [
          "core.whitespace",
          OPENS,
          [undefined, "tab-in-indent,indent-with-non-tab", "tab,indent", "-indent,tab,ind"],
          ["tab-in-indent,-indent", "junk", "tabwidth=99", "tab , indent", "-,tab,indent", "-tab,indent", ""],
        ],
      ],
    ],
    [
      "a colour",
      [
        ["color.advice.hint", OPENS, ["rd", undefined], ["red"]],
        [
          "color.diff.old",
          DIFFS,
          ["red blue green", "#12", "256", "-2", "Bold"],
          ["brightRED -1 no-ul nobold", "#abc #A1b2C3", "reset", ""],
        ],
        ["diff.color.new", DIFFS, ["rd"], []],
        ["color.diff.unheardOf", [], [], ["rd"]],
        ["color.status.added", ["changes"], ["rd"], ["normal"]],
        ["color.grep.match", ["log"], ["rd"], ["white"]],
        ["color.grep.unheardOf", ["log"], ["white"], []],
        ["color.grep.x.match", ["log"], ["white"], []],
      ],
    ],
    [
      "a path or a text",
      [
        ["core.excludesFile", OPENS, [undefined, "~nouser-x/y"], ["none", ":(optional)none"]],
        ["core.attributesFile", OPENS, [undefined, "~nouser-x/y"], ["none"]],
        ["attr.tree", OPENS, [undefined], []],
        ["diff.orderFile", DIFFS, [undefined], []],
        ["diff.submodule", DIFFS, [undefined], ["log"]],
        ["core.hooksPath", HOOKS, [undefined, "~nouser-x/y"], ["none"]],
        // Never a true value: git would start a daemon that outlives the folder
        ["core.fsmonitor", INDEX, ["~nouser-x/y"], ["no"]],
        ["user.name", OPENS, [undefined], [""]],
        ["core.commentChar", OPENS, ["", "a\nb", undefined], ["ab"]],
        ["diff.external", DIFFS, [undefined], []],
        ["diff.x.textconv", [...DIFFS, "read"], [undefined], []],
        ["diff.color.xfuncname", [...DIFFS, "read"], [undefined], []],
        ["remote.x.partialCloneFilter", COMPARES, [undefined], [""]],
      ],
    ],
  ])("of %s ends what reads it, but what does not rest on it, and nothing else", async (_, rows) => {
    const [dir, write] = configured();
    const answers = (names: readonly string[]) => names.map((name) => QUESTIONS[name][1](cases.repository(dir), dir));
    const right = Object.keys(RESTS);
    const sound = answers(right);
    // One good value of each key at a time: of some the last alone counts
    for (let i = 0; rows.some(([, , , good]) => i < good.length); ++i) {
      const text = rows.map(([key, , , good]) => (i < good.length ? entry(key, good[i]) : "")).join("");
      write(text);
      expect(await refused(dir), text).toEqual([[], []]);
    }
    for (const [key, by, bad] of rows) {
      const names = ALL.filter((name) => by.includes(name));
      for (const [i, value] of bad.entries()) {
        write(entry(key, value));
        const asked = i === 0 ? ALL : names.slice(-3);
        const ends = asked.filter((name) => names.includes(name));
        expect(await refused(dir, asked), `${key} = ${value}`).toEqual([ends, unanswered(ends, key)]);
        const given = right.filter((name) => !unanswered(names, key).includes(name));
        expect(answers(given), `${key} = ${value}`).toEqual(sound.filter((__, at) => given.includes(right[at])));
      }
    }
  });

  it("counts at each entry or at the last one alone, as git reads the key", async () => {
    const [dir, write] = configured();
    const rows: readonly (readonly [text: string, by: readonly string[], key?: string])[] = [
      ["[core]\nfileMode = maybe\nfileMode = true\n", OPENS],
      ["[core]\nfileMode = maybe\nfileMode\n", OPENS],
      ["[core]\nexcludesFile\nexcludesFile = none\n", OPENS],
      ["[core]\nexcludesFile = none\nexcludesFile\n", OPENS, "core.excludesFile"],
      ["[diff]\nignoreSubmodules = x\nignoreSubmodules = all\n", DIFFS],
      ["[index]\nsparse = maybe\nsparse = true\n", []],
      ["[index]\nsparse = true\nSparse = maybe\n", SETTINGS],
      ["[index]\nsparse = maybe\n[core]\nfileMode = true\n", SETTINGS],
      ['[index "x"]\nsparse = maybe\n', []],
      ["[diff.x]\nbinary = maybe\n", [...DIFFS, "read"]],
      ['[diff "x.y"]\nbinary = maybe\nbinary = true\n', [...DIFFS, "read"]],
      ["[diff]\nrenames = true\nrenames = maybe\n", DIFFS.filter((name) => name !== "changes")],
      ["[status]\nrenames = true\n[diff]\nrenames = maybe\n", DIFFS.filter((name) => name !== "changes")],
      ["[diff]\nrenames = maybe\nrenames = true\n", DIFFS],
      ["[diff]\nrenameLimit = -1\nrenameLimit = maybe\n", DIFFS, "diff.renameLimit"],
      ["[diff]\nrenameLimit = 5\nrenameLimit = maybe\n", DIFFS.filter((name) => name !== "changes")],
      ['[remote "x"]\npromisor = maybe\npromisor = true\n', COMPARES],
      ["[log]\ndate = nosuch\ndate = iso\n", []],
      ["[log]\ndate = iso\ndate = nosuch\n", ["log"]],
      ["[log]\ndate\ndate = iso\n", ["log"]],
      ["[format]\npretty = nosuch\npretty = short\n", []],
      ["[format]\npretty\npretty = short\n", ["log"]],
      ["[format]\npretty = mine\n[pretty]\nmine = %H\n", []],
      ["[format]\npretty = mi\n[pretty]\nmine = short\nmore = nosuch\n", []],
      ["[format]\npretty = mo\n[pretty]\nmine = short\nmore = nosuch\n", ["log"]],
      ["[format]\npretty = loop\n[pretty]\nloop = loop\n", ["log"]],
      ["[format]\npretty = mine\n[pretty]\nmine = %H\nother\n", ["log"]],
      ["[format]\npretty = %H\n[pretty]\nother\n", []],
      ["[format]\npretty = medium\n[pretty]\nmedium = nosuch\nm = short\n", []],
      ["[format]\npretty = Mine\n[pretty]\nMINE = %H\n", []],
    ];
    // `key`: whose last value is refused, where an answer rests on it
    for (const [text, by, key = ""] of rows) {
      write(text);
      const names = ALL.filter((name) => by.includes(name));
      expect(await refused(dir), text).toEqual([names, unanswered(names, key)]);
    }
  });

  it("counts wherever git finds it", async () => {
    const [dir, write] = configured();
    const bad = "[core]\nfileMode = maybe\n";
    const last = "[index]\nsparse = maybe\n";
    cases.puts(dir, { ".git/bad": bad, ".git/good": "[index]\nsparse = true\n" });
    // What GitRepository reads the repository's own files for alone sees no file they include, nor the user's
    const whole = ["shortId", "ignored", "tracked", "others", "untracked", "attribute", ...COMPARES];

    write("[include]\npath = bad\n");
    expect(await refused(dir, whole), "included").toEqual([whole, unanswered(whole, "core.fileMode")]);
    write(`${last}[include]\npath = good\n`);
    expect(await refused(dir), "a good one included after").toEqual([[], []]);
    for (const include of ["[include]\npath = none\n", '[includeIf "gitdir:/nowhere/"]\npath = good\n']) {
      write(`${last}${include}`);
      expect(await refused(dir), include).toEqual([SETTINGS, unanswered(SETTINGS, "index.sparse")]);
      write(`[core]\nhooksPath\n${include}`);
      expect(await refused(dir), include).toEqual([HOOKS, unanswered(HOOKS, "core.hooksPath")]);
    }
    write("");
    writeFileSync(global, bad);
    expect(await refused(dir, whole), "the user's, set right by the repository's").toEqual([
      whole,
      unanswered(whole, ""),
    ]);
    // Where a line does not parse, config gives what it could read and the ignore rules rest on no key the file names;
    // the rest still reads the repository's own files alone (README)
    const parsed = ALL.filter((name) => whole.includes(name) && name !== "ignored");
    writeFileSync(global, "[core\n");
    expect(await refused(dir), "a line of the user's that does not parse").toEqual([ALL, parsed]);
    rmSync(global);
    const { GIT_CONFIG_NOSYSTEM: _, ...system } = cases.env;
    expect(await refused(dir, ALL, { ...system, GIT_CONFIG_SYSTEM: `${dir}/.git/bad` }), "the system's").toEqual([
      OPENS,
      unanswered(
        ALL.filter((name) => whole.includes(name)),
        "",
      ),
    ]);
    cases.puts(dir, { ".git/good-log": "[log]\ndate = iso\n" });
    write("[log]\ndate = nosuch\n[include]\npath = good-log\n");
    expect(await refused(dir), "a last log.date fixed by an include").toEqual([[], []]);
    write("[format]\npretty = mine\n");
    expect(await refused(dir), "format.pretty naming no format").toEqual([["log"], ["log"]]);
    writeFileSync(global, "[pretty]\nmine = %H\n");
    expect(await refused(dir), "format.pretty naming the user's").toEqual([[], []]);
    rmSync(global);

    const command = (key: string, value: string): Env => ({
      ...cases.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: key,
      GIT_CONFIG_VALUE_0: value,
    });
    expect(await refused(dir, ALL, command("core.fileMode", "maybe")), "the environment's").toEqual([
      OPENS,
      unanswered(OPENS, "core.fileMode"),
    ]);
    expect(await refused(dir, ALL, { ...cases.env, GIT_CONFIG_PARAMETERS: "'core.checkstat'" }), "-c").toEqual([
      OPENS,
      unanswered(OPENS, "core.checkStat"),
    ]);
    write(last);
    expect(await refused(dir, ALL, command("index.sparse", "true")), "a good one of it").toEqual([[], []]);

    write("[extensions]\nworktreeConfig = true\n");
    cases.git(dir, "worktree", "add", "-q", `${dir}-linked`);
    writeFileSync(`${dir}/.git/worktrees/${dir.slice(dir.lastIndexOf("/") + 1)}-linked/config.worktree`, bad);
    expect(await refused(`${dir}-linked`), "a linked work tree's").toEqual([OPENS, unanswered(OPENS, "core.fileMode")]);
    expect(await refused(dir), "another work tree's").toEqual([[], []]);
  });

  it("of the user's ends a branch's upstream, and no name read without it", async () => {
    const { dir, id } = cases.kept(() => {
      const dir = committed();
      cases.git(dir, "branch", "up");
      cases.git(dir, "branch", "-q", "--set-upstream-to=up");
      const id = cases.git(dir, "rev-parse", "HEAD").trim();
      return { dir, id };
    });
    expect(cases.repository(dir).resolveSync(["@{u}", "HEAD"])).toEqual([id, id]);
    writeFileSync(global, "[core]\nfileMode = maybe\n");
    expect(await cases.ask(dir, ["rev-parse", "--verify", "@{u}"])).toBeNull();
    expect(cases.repository(dir).resolveSync(["@{u}", "HEAD"])).toEqual([undefined, id]);
  });

  it("of the user's ends what reads the whole config anyway: named folders of a tree on macOS, work trees ordered by core.ignoreCase", async () => {
    const dir = cases.kept(() => {
      const dir = committed();
      cases.git(dir, "worktree", "add", "-q", `${dir}-B`);
      cases.git(dir, "worktree", "add", "-q", `${dir}-a`); // its name sorts before -B but by bytes
      return dir;
    });
    for (const text of ["[core\n", "[core]\nprecomposeUnicode = maybe\n", "[push]\ndefault = foo\n"]) {
      writeFileSync(global, text);
      const repository = cases.repository(dir);
      expect(await cases.ask(dir, ["worktree", "list"]), text).toBeNull();
      expect(repository.worktreesSync(), text).toBeNull();
      expect(await cases.ask(dir, ["ls-tree", "HEAD", "a"]), text).toBeNull();
      // git for macOS composes the names by the whole config; elsewhere the user's file is not read for it, a cost
      // held for now
      expect(repository.treeSync("HEAD", { folders: ["a"] }) === null, text).toBe(process.platform === "darwin");
    }
    rmSync(global);
    expect(cases.repository(dir).worktreesSync()).toHaveLength(3);
    expect(cases.repository(dir).treeSync("HEAD", { folders: ["a"] })).not.toBeNull();
  });

  it("of a nested repository ends no answer about the paths in it", async () => {
    const dir = cases.copied(
      cases.kept(() => {
        const dir = committed();
        cases.git(dir, "init", "-q", "nested");
        cases.puts(dir, { "nested/.gitignore": "*.o\n" });
        return dir;
      }),
    );
    const own = readFileSync(`${dir}/nested/.git/config`, "utf8");
    const ignored = () => cases.repository(dir).isIgnoredSync([`${dir}/nested/x.o`]);
    const nobody = "~no-user-of-this-name/x";
    for (const [key, value] of [
      ["core.fileMode", "maybe"],
      ["advice.rmHints", "maybe"],
      ["core.abbrev", "maybe"],
      ["core.attributesFile", nobody],
      ["core.ignoreCase", "maybe"],
      ["core.excludesFile", nobody],
    ] as const) {
      writeFileSync(`${dir}/nested/.git/config`, own + entry(key, value));
      const said = await cases.keepAnswers(() => cases.ask(dir, ["check-ignore", "--no-index", "nested/x.o"]));
      expect(said, key).not.toBeNull();
      expect(ignored(), key).toEqual([true]);
    }
  });

  it("counts in a boolean of the environment too, where git asks for it", async () => {
    const dir = cases.kept(() => {
      const dir = committed();
      cases.puts(dir, { a: "c\n" });
      return dir;
    });
    const across = { ...cases.env, GIT_DISCOVERY_ACROSS_FILESYSTEM: "08" };
    expect(await refused(dir, ALL, across), "looking for a .git").toEqual([ALL, ALL]);
    expect(await refused(dir, ALL, { ...across, GIT_DIR: ".git" }), "told where it is").toEqual([[], []]);
    const reading = ["attribute", "status", "changes", "diff", "moved"];
    const system = { ...cases.env, GIT_ATTR_NOSYSTEM: "1kb" };
    expect(await refused(dir, ALL, system), "attributes").toEqual([reading, reading]);
  });

  it("is seen by a kept GitRepository once it is written, and once it is gone", () => {
    const [dir, write] = configured();
    const repository = cases.repository(dir);
    const answers = () => [repository.infoSync() !== null, repository.trackedSync() !== null];
    expect(answers()).toEqual([true, true]);
    write("[core]\nignoreCase = maybe\n");
    expect(answers()).toEqual([false, false]);
    write("");
    expect(answers()).toEqual([true, true]);
  });
});

describe("a damaged file", () => {
  const mark = String.fromCodePoint(0xfeff); // a byte order mark

  /** What expectPlaced says of `names`, in one line each. */
  async function placed(dir: string, names: readonly string[]): Promise<string[]> {
    const rows = await cases.expectPlaced(
      dir,
      names.map((name) => `${dir}/${name}`),
    );
    return Object.values(rows).map((row, i) => `${names[i]} ${row.join(" ")}`);
  }

  it("of rules has each line end at its first NUL", async () => {
    const dir = cases.keptRepo({ "x/y": "", z: "" }, (dir) => {
      cases.puts(dir, { a: "", b: "", c: "", d: "", aq: "" });
      writeFileSync(`${dir}/.gitignore`, "a\0q\n\0b\nc\0\r\n");
      writeFileSync(`${dir}/.git/info/exclude`, "d\0\n");
      writeFileSync(`${dir}/.gitattributes`, "a k=1\0 k=2\nb k\0=3\n\0c k\nd\0 k\naq k=4\0\r\n");
    });
    expect(await placed(dir, ["a", "b", "c", "d", "aq"])).toEqual([
      "a true 1 ignored",
      "b false set untracked",
      "c true unspecified ignored",
      "d true unspecified ignored",
      "aq false 4 untracked",
    ]);
  });

  it("of attributes the index alone has ends at its first NUL, and starts with its byte order mark", async () => {
    for (const [text, says] of [
      ["a k=1\0\nb k=2\n", "1 unspecified"],
      ["a k=1\n\0b k=2\nb k=3\n", "1 unspecified"],
      [`${mark}a k=1\nb k=2\r\n`, "unspecified 2"],
    ] as const) {
      const dir = cases.keptRepo({ ".gitattributes": text, a: "", b: "" }, (dir) => rmSync(`${dir}/.gitattributes`));
      const states = await cases.expectAttributes(dir, ["a", "b"]);
      expect(Object.values(states).join(" "), JSON.stringify(text)).toBe(says);
    }
  });

  it("of rules is left out from 100 MiB on, and ends what reads it where it is no .gitignore", async () => {
    const LIMIT = 100 * 1024 * 1024;
    const kept = cases.keptRepo({ ".gitattributes": "a k=index\n", tracked: "" }, (dir) =>
      cases.puts(dir, { a: "", b: "", ".git/info/exclude": "", ".gitignore": "" }),
    );
    const dir = cases.copied(kept);
    const sized = async (name: string, text: string, size: number) => {
      const whole = readFileSync(`${dir}/${name}`);
      writeFileSync(`${dir}/${name}`, text);
      truncateSync(`${dir}/${name}`, size); // NULs, which take no place on a disk
      const says = await cases.keepAnswers(() => placed(dir, ["a", "b"]));
      writeFileSync(`${dir}/${name}`, whole);
      return says;
    };
    expect(await sized(".gitignore", "a\n", LIMIT - 1)).toEqual([
      "a true index ignored",
      "b false unspecified untracked",
    ]);
    expect(await sized(".gitignore", "a\n", LIMIT)).toEqual([
      "a false index untracked",
      "b false unspecified untracked",
    ]);
    expect(await sized(".gitattributes", "b k=own\n", LIMIT - 1)).toEqual([
      "a false unspecified untracked",
      "b false own untracked",
    ]);
    expect(await sized(".gitattributes", "b k=own\n", LIMIT)).toEqual([
      "a false index untracked",
      "b false unspecified untracked",
    ]);
    expect(await sized(".git/info/exclude", "a\n", LIMIT)).toEqual(["a  index unknown", "b  unspecified unknown"]);
  }, 60_000);

  /** Expects git's answer of each ref alone and of each list, and gives whether git has one: 1 or 0 of a name, how many
   *  of a list, - where it fails. */
  async function asked(dir: string, names: readonly string[], prefixes: readonly string[], title: string) {
    const idOf = async (name: string) => {
      const said = await cases.ask(dir, ["rev-parse", "--verify", "-q", "--end-of-options", name]);
      return said?.toString().trim() || null;
    };
    const [ids, lists] = await cases.keepAnswers(async () => [
      await Promise.all(names.map(idOf)),
      await Promise.all(prefixes.map((prefix) => cases.refList(dir, prefix))),
    ]);
    const ours = names.map((name) => cases.repository(dir).resolveSync([name])?.[0] ?? null);
    const listed = prefixes.map((prefix) => cases.repository(dir).refListSync({ prefix }));
    expect([ours, listed], title).toEqual([ids, lists]);
    return [ids.map((id) => (id ? 1 : 0)).join(""), lists.map((list) => list?.length ?? "-").join("")].join(" ");
  }

  it("of packed refs fails what meets the damage, and nothing else", async () => {
    const kept = cases.kept(() => {
      const dir = cases.init();
      const id = cases.commit(dir);
      cases.git(dir, "checkout", "-q", "--detach");
      rmSync(`${dir}/.git/refs/heads/main`);
      return { dir, id };
    });
    const { dir, id } = cases.copied(kept);
    const sorted = "# pack-refs with: peeled fully-peeled sorted ";
    const [a, b, t] = [`${id} refs/heads/a`, `${id} refs/heads/b`, `${id} refs/tags/t`];
    const peeled = `^${id}`;
    const rows: readonly (readonly [lines: readonly string[], says: string])[] = [
      [[sorted, a, b, t, peeled], "111 321"],
      [[sorted, a, b, peeled, peeled, t], "111 --1"],
      [[sorted, peeled, a, b, t], "111 321"],
      [[sorted, a, b, t, `${peeled} `], "111 ---"],
      [[sorted, a, b, t, peeled.slice(0, -1)], "111 ---"],
      [[sorted, "# more", a, b, t], "111 321"],
      [[sorted, a, "# more", b, t], "111 --1"],
      [[sorted, a, "", b, t], "111 --1"],
      [[sorted, a.slice(2), b, t], "011 211"],
      [[sorted, a.replace(" ", "\t"), b.replace(" ", "x"), t], "111 --1"],
      [[sorted, a, `z${b.slice(1)}`, t], "101 --1"],
      [[sorted, a, `${id} refs/heads/a..b`, b, t], "111 321"],
      [[sorted, a, `${id} refs/heads/a/../b`, b, t], "111 --1"],
      [[sorted, a, `${id} refs/heads/a\0`, b, t], "111 --1"],
      [[sorted, a, b, t, `${id} zed`], "111 321"],
      [[sorted, a, b, t, `${id} z..d`], "111 -2-"],
      [[sorted, a, b, t, id], "000 ---"],
      [[sorted, a, b, `${peeled}\t`, t], "111 --1"],
      [[sorted, a, b.replace(" ", "  "), t], "001 101"],
      [[`${sorted}\r`, `${a}\r`, `${b}\r`, `${t}\r`], "000 000"],
      [[a, b, t, id, t], "000 ---"],
      [["# pack-refs with: sorted", b, a, t], "101 321"],
      [["# pack-refs with: peeled", b, a, t], "111 321"],
      [["# pack-refs with:", a, b, t], "000 ---"],
    ];
    const names = ["refs/heads/a", "refs/heads/b", "refs/tags/t"];
    const prefixes = ["refs/", "refs/heads/", "refs/tags/"];
    const says: [readonly string[], string][] = [];
    for (const [lines] of rows) {
      writeFileSync(`${dir}/.git/packed-refs`, `${lines.join("\n")}\n`, "latin1");
      says.push([lines, await asked(dir, names, prefixes, lines.join("\n"))]);
    }
    expect(says).toEqual(rows);
  });

  it("where a packed ref's folder should be hides the ref from its name, not from the list", async () => {
    const kept = cases.kept(() => {
      const dir = cases.init();
      const id = cases.commit(dir);
      cases.git(dir, "branch", "a/b/c");
      cases.git(dir, "branch", "d");
      cases.git(dir, "pack-refs", "--all");
      rmSync(`${dir}/.git/refs/heads`, { recursive: true });
      return { dir, id };
    });
    const { dir, id } = cases.copied(kept);
    const names = ["refs/heads/a/b/c", "a/b/c", "refs/heads/d", "refs/heads/a"];
    const prefixes = ["refs/heads/", "refs/heads/a/b/c", "refs/heads/d", "refs/heads/a", "refs/heads/a/b/"];
    expect(await asked(dir, names, prefixes, "no folder")).toBe("1110 31111");
    mkdirSync(`${dir}/.git/refs/heads/d`, { recursive: true });
    expect(await asked(dir, names, prefixes, "folders")).toBe("1110 31111");
    writeFileSync(`${dir}/.git/refs/heads/a`, `${id}\n`);
    expect(await asked(dir, names, prefixes, "a file above")).toBe("0011 41121");
  });

  it.skipIf(isWindows)("that is a link leading nowhere hides a packed ref too", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.commit(dir);
      cases.git(dir, "branch", "a");
      cases.git(dir, "pack-refs", "--all");
      mkdirSync(`${dir}/.git/refs/heads`, { recursive: true });
      symlinkSync("nowhere", `${dir}/.git/refs/heads/a`);
      return dir;
    });
    expect(await asked(dir, ["refs/heads/a", "main"], ["refs/heads/", "refs/heads/a"], "a link")).toBe("01 21");
  });

  it.skipIf(isWindows)("that is a link to a name is read by that name, and listed as its folder lists it", async () => {
    const kept = cases.kept(() => {
      const dir = cases.init();
      cases.commit(dir);
      cases.git(dir, "branch", "a");
      cases.commit(dir);
      cases.git(dir, "pack-refs", "--all");
      mkdirSync(`${dir}/.git/refs/heads`, { recursive: true });
      return dir;
    });
    const dir = cases.copied(kept);
    const names = ["refs/heads/a", "refs/heads/b"];
    const prefixes = ["refs/heads/", "refs/heads/a", "refs/heads/b", "refs/heads/a/"];
    for (const [to, said] of [
      ["refs/heads/main", "11 2100"], // as core.preferSymlinkRefs writes a symbolic ref
      ["refs/heads/none", "00 2100"],
      ["a", "00 2100"], // a to itself, b to it
    ] as const) {
      for (const name of names) {
        rmSync(`${dir}/.git/${name}`, { force: true });
        symlinkSync(to, `${dir}/.git/${name}`);
      }
      expect(await asked(dir, names, prefixes, to)).toBe(said);
    }
  });

  it.skipIf(isWindows)("of packed refs is none where a name is too long for a file's: git lists it alone", async () => {
    const { dir, name } = cases.kept(() => {
      const dir = cases.init();
      const id = cases.commit(dir);
      const name = `refs/heads/${"l".repeat(256)}`;
      writeFileSync(`${dir}/.git/packed-refs`, `# pack-refs with: peeled fully-peeled sorted \n${id} ${name}\n`);
      return { dir, name };
    });
    expect(await asked(dir, [name], ["refs/heads/", name, `${name}/`], "too long")).toBe("0 210");
  });

  it.runIf(gitIs(52))("of reftables has each name end its line", async () => {
    const kept = cases.kept(() => {
      const dir = cases.init("--ref-format=reftable");
      cases.commit(dir);
      return dir;
    });
    const dir = cases.copied(kept);
    const list = `${dir}/.git/reftable/tables.list`;
    const text = readFileSync(list, "utf8");
    expect(await asked(dir, ["refs/heads/main"], ["refs/"], "whole")).toBe("1 1");
    writeFileSync(list, text.trimEnd());
    expect(await asked(dir, ["refs/heads/main"], [], "cut")).toBe("0 ");
    expect(cases.repository(dir).refListSync()).toBeNull(); // git says no error, and lists no ref
  });
});

describe("core.maxTreeDepth", () => {
  /** Each question that walks trees, as git and as GitRepository are asked it. */
  const WALKS: Readonly<Record<string, readonly [git: readonly string[], ours: (git: GitRepository) => unknown]>> = {
    tree: [["ls-tree", "HEAD"], (git) => git.treeSync("HEAD")],
    "tree d/e/": [["ls-tree", "HEAD", "d/e/"], (git) => git.treeSync("HEAD", { folders: ["d/e/"] })],
    "tree -r": [["ls-tree", "-r", "HEAD"], (git) => git.treeSync("HEAD", { recursive: true })],
    "diff trees": [["diff", "--raw", "HEAD~1", "HEAD"], (git) => git.diffSync({ from: "HEAD~1", to: "HEAD" })],
    "diff index": [
      ["diff", "--raw", "--cached", "HEAD~1"],
      (git) => git.diffSync({ from: "HEAD~1", to: { index: true } }),
    ],
    "diff HEAD~1": [["diff", "--raw", "HEAD~1"], (git) => git.diffSync({ from: "HEAD~1" })],
    changes: [["status", "--porcelain"], (git) => git.changesSync()],
  };

  it("counts from every home git reads it in, but the user's for tree(), as the repository's files alone are read", async () => {
    const kept = cases.keptRepo({ a: "a\n", "d/e/f": "1\n" }, (dir) => {
      cases.puts(dir, { "d/e/f": "2\n" });
      cases.commit(dir);
      cases.puts(dir, { "d/e/f": "3\n" });
      cases.git(dir, "add", "d/e/f");
    });
    const dir = cases.copied(kept);
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const limit = `${cases.dir}/home/depth-config`; // in the home, whose files are a part of each question kept
    const homes: Readonly<Record<string, (depth: string) => Env>> = {
      "the repository's": (depth) => {
        writeFileSync(`${dir}/.git/config`, `${own}[core]\nmaxTreeDepth = ${depth}\n`);
        return cases.env;
      },
      "the user's": (depth) => {
        writeFileSync(global, `[core]\nmaxTreeDepth = ${depth}\n`);
        return cases.env;
      },
      "the environment's": (depth) => ({
        ...cases.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.maxTreeDepth",
        GIT_CONFIG_VALUE_0: depth,
      }),
      "-c": (depth) => ({ ...cases.env, GIT_CONFIG_PARAMETERS: `'core.maxtreedepth'='${depth}'` }),
      "the system's": (depth) => {
        writeFileSync(limit, `[core]\nmaxTreeDepth = ${depth}\n`);
        const { GIT_CONFIG_NOSYSTEM: _, ...env } = cases.env;
        return { ...env, GIT_CONFIG_SYSTEM: limit };
      },
      "an include of the repository's": (depth) => {
        writeFileSync(limit, `[core]\nmaxTreeDepth = ${depth}\n`);
        writeFileSync(`${dir}/.git/config`, `${own}[include]\npath = ${limit}\n`);
        return cases.env;
      },
      "config.worktree": (depth) => {
        writeFileSync(`${dir}/.git/config`, `${own}[extensions]\nworktreeConfig = true\n`);
        writeFileSync(`${dir}/.git/config.worktree`, `[core]\nmaxTreeDepth = ${depth}\n`);
        return cases.env;
      },
      "the environment's, included where a remote's URL matches": (depth) => {
        writeFileSync(limit, `[core]\nmaxTreeDepth = ${depth}\n`);
        writeFileSync(`${dir}/.git/config`, `${own}[remote "origin"]\nurl = https://x.example/y\n`);
        return {
          ...cases.env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "includeIf.hasconfig:remote.*.url:https://x.example/**.path",
          GIT_CONFIG_VALUE_0: limit,
        };
      },
    };
    const wrong: string[] = [];
    for (const [home, set] of Object.entries(homes)) {
      for (const depth of ["-1", "0", "1", "2"]) {
        const env = set(depth);
        const repository = cases.repository(dir, env);
        const walks = Object.entries(WALKS);
        const ends = await cases.keepAnswers(async () =>
          walks.map(([, [args]]) => cases.askSync(dir, args, env).code !== 0),
        );
        for (const [i, [name, [, ours]]] of walks.entries()) {
          const fails = ends[i]!;
          // What reads the repository's own files alone does not see the user's (README, "Of the config")
          const unseen =
            ["the user's", "the system's", "an include of the repository's"].includes(home) && name.startsWith("tree");
          if ((ours(repository) === null) !== (fails && !unseen)) {
            wrong.push(`${home} ${depth}: ${name}`);
          }
        }
        writeFileSync(`${dir}/.git/config`, own);
        rmSync(global, { force: true });
        rmSync(`${dir}/.git/config.worktree`, { force: true });
      }
    }
    expect(wrong).toEqual([]);
  });
});
