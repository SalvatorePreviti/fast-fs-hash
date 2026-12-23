import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { inspect } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";

import type { GitConfigEntry, GitRepositoryInfo } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { BOTH_FORMATS } from "./_git-cases";
import { commitFirst } from "./_git-import";
import { gitIs } from "./_git-version";
import { keeper, madeIn } from "./_kept";
import { ordinaryConfig } from "./_ordinary-config";
import { askGit, askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-repository").replaceAll("\\", "/");
const isWindows = process.platform === "win32";

type Env = Record<string, string | undefined>;

/** No config but the repository's and the one of HOME. */
const ENV: Env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  HOME: `${TMP_DIR}/home`,
  XDG_CONFIG_HOME: `${TMP_DIR}/home/xdg`,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
};

const { kept: keep, shared, copied, keepAnswers, answers } = keeper(import.meta.filename);

/** Where git's answer to the question is kept, asked in a kept fixture or in keepAnswers; undefined elsewhere, and for
 *  one that names another file of this run, whose text the question does not hold. */
function keptAt(cwd: string, env: Env, args: readonly string[]) {
  const said = answers(cwd);
  const own = [...new Set([...Object.keys(env), ...Object.keys(ENV)])].filter((name) => env[name] !== ENV[name]).sort();
  const key = said?.asKept(JSON.stringify([cwd, args, own.map((name) => [name, env[name]])]));
  return said === undefined || key === undefined || key.includes(TMP_DIR) ? undefined : { said, key };
}

function git(cwd: string, ...args: string[]): string {
  const at = keptAt(cwd, ENV, args);
  const known = at?.said.get(at.key);
  const out = known?.out ?? runGit(cwd, args, { env: ENV });
  if (known === undefined) {
    at?.said.set(at.key, { code: 0, out, said: "" });
  }
  return out.toString().trim();
}

/** What git prints, its exit code beside it. */
async function said(cwd: string, env: Env, ...args: string[]): Promise<{ code: number; out: string }> {
  const at = keptAt(cwd, env, args);
  let end = at?.said.get(at.key);
  if (end === undefined) {
    // Commands run at once: the index lock of a status would be another's untracked file
    end = await askGit(cwd, args, { env: { ...env, PWD: cwd, GIT_OPTIONAL_LOCKS: "0" } });
    at?.said.set(at.key, end);
  }
  return { code: end.code, out: end.out.toString() };
}

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

let dirSeq = 0;

/** A repository whose every answer names it: a file committed and changed, one staged, one untracked, its own rules. In
 *  a fixture being built a part of it, else a copy of a kept one, for the row to change. */
function repo(name?: string, init: readonly string[] = []): string {
  return madeIn(TMP_DIR) === TMP_DIR
    ? copied(shared(`repo ${name ?? "r"} ${init.join(" ")}`, () => makeRepo(name ?? "r", init)))
    : makeRepo(name ?? `r${dirSeq++}`, init);
}

function makeRepo(name: string, init: readonly string[]): string {
  const dir = `${madeIn(TMP_DIR)}/${name}`;
  git(TMP_DIR, "init", "-q", "-b", name, ...init, dir);
  git(dir, "config", "own.name", name);
  const files = {
    "f.txt": "one\n",
    ".gitattributes": `*.txt mark=${name}\n`,
    ".gitignore": `*.${name}\n`,
    [`sub/in-${name}.txt`]: name,
  };
  for (const [file, text] of Object.entries(files)) {
    put(`${dir}/${file}`, text);
  }
  commitFirst(dir, files, { env: ENV, branch: name, message: name });
  put(`${dir}/staged-${name}`, name);
  git(dir, "add", ".");
  put(`${dir}/f.txt`, `more of ${name}\n`);
  put(`${dir}/new-${name}`, name);
  return dir;
}

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  // Git 3 takes a bare repository found by walking up only where asked to
  put(`${TMP_DIR}/home/.gitconfig`, "[safe]\nbareRepository = all\n");
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

interface Answers {
  readonly config: GitConfigEntry[] | null;
  readonly head: string | null;
  readonly refs: string[] | null;
  readonly worktree: string | null;
  readonly diff: string | null;
  readonly workDiff: string | null;
  readonly shortId: string | null;
  readonly tracked: string | null;
  readonly untracked: string | null;
  readonly attribute: string | null;
  readonly ignored: (boolean | null)[];
  readonly status: string;
}

const NO_ANSWER: Answers = {
  config: null,
  head: null,
  refs: null,
  worktree: null,
  diff: null,
  workDiff: null,
  shortId: null,
  tracked: null,
  untracked: null,
  attribute: null,
  ignored: [null, null],
  status: "unknown",
};

/** A file's state in the work tree against the index, by the lines git status gives it. */
function statusOf(lines: string): string {
  const letter = lines.includes("?? ") ? "?" : lines.slice(1, 2);
  return { "?": "untracked", M: "modified", D: "deleted" }[letter] ?? "clean";
}

/** What git answers in root, for file where a command takes one; the names a rule of A or of B ignores. */
async function gitAnswers(root: string, env: Env, file: string): Promise<Answers> {
  const text = async (...args: string[]): Promise<string | null> => {
    const answer = await said(root, env, ...args);
    return answer.code === 0 ? answer.out : null;
  };
  const ignores = async (name: string): Promise<boolean | null> => {
    const answer = await said(root, env, "check-ignore", "-q", "--no-index", "--", `${dirname(file)}/${name}`);
    return answer.code === 0 ? true : answer.code === 1 ? false : null;
  };
  const [config, head, refs, trees, diff, workDiff, short, tracked, untracked, attribute, status, ...ignored] =
    await Promise.all([
      text("config", "--list", "-z"),
      text("rev-parse", "HEAD"),
      text("for-each-ref", "--format=%(refname)"),
      text("worktree", "list", "--porcelain"),
      text("diff", "--raw", "--no-abbrev", "-z", "--no-renames", "--cached", "HEAD", "--"),
      text("diff", "--raw", "--no-abbrev", "-z", "--no-renames", "HEAD", "--"),
      text("rev-parse", "--short", "HEAD"),
      text("ls-files", "-z", "--full-name", ":/"),
      text("ls-files", "-z", "-o", "--exclude-standard", "--full-name", ":/"),
      text("check-attr", "-z", "mark", "--", file),
      text("status", "--porcelain", "--", file),
      ignores("x.a"),
      ignores("x.b"),
    ]);
  return {
    config:
      config
        ?.split("\0")
        .slice(0, -1)
        .map((line): GitConfigEntry => {
          const end = line.indexOf("\n");
          return end < 0 ? [line, null] : [line.slice(0, end), line.slice(end + 1)];
        }) ?? null,
    head: head?.trim() ?? null,
    refs: refs?.split("\n").slice(0, -1) ?? null,
    worktree: trees === null ? null : trees.slice("worktree ".length, trees.indexOf("\n")),
    diff,
    workDiff,
    shortId: short?.trim() ?? null,
    tracked,
    untracked,
    attribute: attribute?.split("\0")[2] ?? null,
    ignored,
    status: status === null ? "unknown" : statusOf(status),
  };
}

function ownAnswers(root: string, env: Env, file: string, id: string): Answers {
  const repository = new GitRepository({ root, env });
  return {
    config: repository.configSync(),
    head: repository.refsSync(["HEAD"])?.[0]?.oid ?? null,
    refs: repository.refListSync()?.map((ref) => ref.name) ?? null,
    worktree: repository.worktreesSync()?.[0]?.path ?? null,
    diff: repository.diffSync({ from: id, to: { index: true } })?.toString() ?? null,
    workDiff: repository.diffSync({ from: id })?.toString() ?? null,
    shortId: repository.shortIdSync(id),
    tracked: repository.trackedSync()?.toString() ?? null,
    untracked: repository.untrackedSync()?.toString() ?? null,
    attribute: repository.attributeSync([file], "mark")[0]!,
    ignored: repository.isIgnoredSync([`${dirname(file)}/x.a`, `${dirname(file)}/x.b`]),
    status: repository.statusSync([file])[0]!,
  };
}

describe.each(BOTH_FORMATS)("GitRepository: the variables git finds a repository by, %s", (name, init) => {
  // The rows name their paths before the fixture is there: `at` gives the fixture's
  const PARENT = `${TMP_DIR}/variables`;
  let made = "";
  const at = (path: string) => path.replaceAll(PARENT, made);
  const A = `${PARENT}/a`;
  const B = `${PARENT}/b`;
  const LINKED = `${PARENT}/linked`;
  const BARE = `${PARENT}/bare.git`;

  beforeAll(() => {
    made = shared(`variables, ${name}`, () => {
      const parent = madeIn(TMP_DIR);
      const [a, b] = [repo("a", init), repo("b", init)];
      git(a, "worktree", "add", "-q", "-b", "side", `${parent}/linked`);
      git(
        parent,
        "clone",
        "-q",
        "--bare",
        ...init.filter((option) => option.startsWith("--ref")),
        a,
        `${parent}/bare.git`,
      );
      copyFileSync(`${b}/.git/index`, `${a}/.git/other-index`);
      // git diff takes the lock of an index whose stats differ, and writes to its folder by that
      const indexes = [
        `${a}/.git/index`,
        `${a}/.git/other-index`,
        `${a}/.git/worktrees/linked/index`,
        `${b}/.git/index`,
      ];
      indexes.forEach((index) => put(`${index}.lock`, ""));
      put(`${parent}/rules`, "*.b\n");
      put(`${parent}/attrs`, "* mark=every other=1\n");
      put(`${parent}/more`, `[own]\n\tname = more\n[core]\n\texcludesFile = ${parent}/rules\n`);
      return parent;
    });
  });

  type Row = [name: string, root: string, env: Env, top: string, nulls?: readonly (keyof Answers)[]];

  it.each<Row>([
    ["none", A, {}, A],
    ["none, in a linked work tree", LINKED, {}, LINKED],
    ["GIT_DIR of another repository", A, { GIT_DIR: `${B}/.git` }, A],
    ["GIT_DIR, relative", A, { GIT_DIR: "../b/.git" }, A],
    // the index holds a .gitattributes that is not on disk there
    ["GIT_DIR, asked below the top", `${A}/sub`, { GIT_DIR: `${A}/.git` }, `${A}/sub`],
    ["GIT_DIR naming a .git file", A, { GIT_DIR: `${LINKED}/.git` }, A],
    ["GIT_DIR naming a bare repository", A, { GIT_DIR: BARE }, A],
    ["GIT_DIR empty", A, { GIT_DIR: "" }, A, ["config"]],
    ["GIT_DIR naming no repository", A, { GIT_DIR: `${A}/sub` }, A, ["config"]],
    ["GIT_COMMON_DIR, the repository's own", A, { GIT_COMMON_DIR: `${A}/.git` }, A],
    [
      "GIT_COMMON_DIR, another repository's",
      A,
      // with the commit HEAD names, which git status reads
      { GIT_COMMON_DIR: `${B}/.git`, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${A}/.git/objects` },
      A,
    ],
    ["GIT_WORK_TREE", A, { GIT_WORK_TREE: B }, B],
    ["GIT_WORK_TREE, relative", A, { GIT_WORK_TREE: "../b" }, B],
    ["GIT_WORK_TREE of a bare repository", BARE, { GIT_WORK_TREE: A }, A],
    ["GIT_WORK_TREE, asked inside .git", `${A}/.git`, { GIT_WORK_TREE: A }, A],
    ["GIT_WORK_TREE empty", A, { GIT_WORK_TREE: "" }, A, ["config"]],
    ["GIT_DIR and GIT_WORK_TREE", PARENT, { GIT_DIR: `${A}/.git`, GIT_WORK_TREE: B }, B],
    ["GIT_INDEX_FILE", A, { GIT_INDEX_FILE: `${B}/.git/index` }, A],
    ["GIT_INDEX_FILE, relative to the top", A, { GIT_INDEX_FILE: ".git/other-index" }, A],
    ["GIT_INDEX_FILE naming no file", A, { GIT_INDEX_FILE: `${A}/none` }, A],
    ["GIT_OBJECT_DIRECTORY", A, { GIT_OBJECT_DIRECTORY: `${A}/.git/objects` }, A],
    ["GIT_OBJECT_DIRECTORY, relative", A, { GIT_OBJECT_DIRECTORY: ".git/objects" }, A],
    ["GIT_OBJECT_DIRECTORY naming no folder", A, { GIT_OBJECT_DIRECTORY: `${A}/none` }, A, ["config"]],
    ["GIT_CEILING_DIRECTORIES above the top", A, { GIT_CEILING_DIRECTORIES: PARENT }, A],
    [
      "GIT_CONFIG_COUNT with a key no list reads",
      A,
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "User.Name", GIT_CONFIG_VALUE_0: "x" },
      A,
    ],
    [
      "GIT_CONFIG_COUNT with a key of core",
      A,
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.ignoreCase", GIT_CONFIG_VALUE_0: "false" },
      A,
    ],
    ["GIT_CONFIG_PARAMETERS", A, { GIT_CONFIG_PARAMETERS: "'a.b=c'" }, A],
    [
      "GIT_CONFIG_PARAMETERS with rules, attributes and an abbreviation",
      A,
      {
        GIT_CONFIG_PARAMETERS: `'core.excludesFile'='${PARENT}/rules' 'core.attributesFile=${PARENT}/attrs' 'core.abbrev=9'`,
      },
      A,
    ],
    ["GIT_CONFIG_PARAMETERS with an include", A, { GIT_CONFIG_PARAMETERS: `'include.path'='${PARENT}/more'` }, A],
    ["GIT_CONFIG_PARAMETERS with core.bare", A, { GIT_CONFIG_PARAMETERS: "'core.bare'" }, A],
    ["GIT_CONFIG_PARAMETERS git refuses", A, { GIT_CONFIG_PARAMETERS: "a.b=c" }, A],
    ["GIT_CONFIG_COUNT git refuses", A, { GIT_CONFIG_COUNT: "1" }, A],
    [
      "GIT_CONFIG_COUNT with a relative include",
      A,
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "include.path", GIT_CONFIG_VALUE_0: "more" },
      A,
    ],
  ])("answers as git does, or not at all: %s", async (_name, rowRoot, more, top, nulls = []) => {
    const root = at(rowRoot);
    const env = { ...ENV };
    for (const [variable, value] of Object.entries(more)) {
      env[variable] = at(value!);
    }
    const file = `${at(top)}/f.txt`;
    const expected = await gitAnswers(root, env, file);
    const id = expected.head ?? git(at(A), "rev-parse", "HEAD");

    expect(ownAnswers(root, env, file, id)).toEqual({
      ...expected,
      config: expected.config ?? expect.any(Array), // where git fails, what could be read
      ...Object.fromEntries(nulls.map((method) => [method, NO_ANSWER[method]])),
    });
  });

  it("gives no index to list where GIT_INDEX_FILE is empty, and one the caller names", () => {
    const [a, b] = [at(A), at(B)];
    const repository = new GitRepository({ root: a, env: { ...ENV, GIT_INDEX_FILE: "" } });
    const own = `${a}/.git/index`;

    expect([repository.trackedSync(), repository.untrackedSync()]).toEqual([null, null]);
    expect(repository.trackedSync({ indexFile: own })?.toString()).toContain("staged-a\0");
    expect(
      new GitRepository({ root: a, env: { ...ENV, GIT_INDEX_FILE: own } })
        .trackedSync({ indexFile: `${b}/.git/index` })
        ?.toString(),
    ).toContain("staged-b\0");
  });

  it("keeps the index, the refs and the config where GIT_WORK_TREE names no folder", async () => {
    const a = at(A);
    const env = { ...ENV, GIT_WORK_TREE: `${a}/none` };
    const repository = new GitRepository({ root: a, env });

    expect(repository.trackedSync()?.toString()).toBe((await said(a, env, "ls-files", "-z")).out);
    expect(repository.infoSync()).toEqual(await gitInfo(a, env));
    expect([repository.untrackedSync(), repository.statusSync([`${a}/f.txt`])]).toEqual([null, ["unknown"]]);
    expect(new GitRepository({ root: a, env: { ...ENV, GIT_WORK_TREE: "/none/none" } }).configSync()).toBeNull();
    expect(repository.refsSync(["HEAD"])?.[0]?.target).toBe("refs/heads/a");
    expect(repository.configSync({ local: true })).toContainEqual(["own.name", "a"]);
  });
});

/** info() as git rev-parse tells it, null where git fails. */
async function gitInfo(root: string, env: Env): Promise<GitRepositoryInfo | null> {
  const told = await said(
    root,
    env,
    "rev-parse",
    "--absolute-git-dir",
    "--git-common-dir",
    "--is-bare-repository",
    "--show-object-format",
    "--show-toplevel", // last: git fails at it alone where there is none, what it says of the others printed
  );
  const [gitDir, commonDir, bare, objectFormat, top] = told.out.split("\n");
  if (objectFormat === undefined) {
    return null;
  }
  return {
    top: top || null,
    gitDir: gitDir!,
    commonDir: isAbsolute(commonDir!) ? commonDir! : resolve(root, commonDir!).replaceAll("\\", "/"),
    bare: bare === "true",
    objectFormat: objectFormat === "sha256" ? "sha256" : "sha1",
  };
}

describe.each(BOTH_FORMATS)("GitRepository: how a repository is set up, %s", (_name, init) => {
  const SWITCHES = [".git a file", "core.worktree", "core.bare", "GIT_DIR", "GIT_WORK_TREE"];
  const CROSSED = Array.from({ length: 2 ** SWITCHES.length }, (_, bits) =>
    SWITCHES.map((_, i) => (bits & (1 << i)) !== 0),
  );

  it.each(CROSSED.map((on): [string, boolean[]] => [SWITCHES.filter((_, i) => on[i]).join(", ") || "none", on]))(
    "finds what git finds from the top, below it and in the git directory: %s",
    async (_name, on) => {
      const [file, worktree, bare, gitDir, workTree] = on;
      const { dir, found } = keep(() => {
        const dir = `${madeIn(TMP_DIR)}/set`;
        const other = `${dir}-other`;
        const found = file ? `${dir}-git` : `${dir}/.git`;
        git(TMP_DIR, "init", "-q", ...init, ...(file ? [`--separate-git-dir=${found}`] : []), dir);
        mkdirSync(`${dir}/sub`);
        mkdirSync(other);
        if (worktree) {
          git(dir, "config", "core.worktree", relative(found, other).replaceAll("\\", "/"));
        }
        if (bare) {
          git(dir, "config", "core.bare", "true");
        }
        return { dir, found };
      });
      const env = {
        ...ENV,
        GIT_DIR: gitDir ? found : undefined,
        GIT_WORK_TREE: workTree ? `${dir}/sub` : undefined,
      };
      const roots = [dir, `${dir}/sub`, found, `${found}/refs`];

      expect(roots.map((root) => new GitRepository({ root, env }).infoSync())).toEqual(
        await Promise.all(roots.map((root) => gitInfo(root, env))),
      );
    },
  );

  it.each([
    ["neither", "core.bare", "false", false],
    ["core.bare of the main one", "core.bare", "true", false],
    ["core.worktree of the main one", "core.worktree", "../../home", false],
    ["core.bare, under extensions.worktreeConfig", "core.bare", "true", true],
    ["core.worktree, under extensions.worktreeConfig", "core.worktree", "../../../../home", true],
  ])("opens a linked work tree as git does, set in the shared config: %s", async (_name, key, value, own) => {
    const main = keep(() => {
      const main = repo("main", init);
      mkdirSync(`${dirname(main)}/home`);
      git(main, "worktree", "add", "-q", `${main}-linked`);
      git(main, "config", "extensions.worktreeConfig", `${own}`);
      git(main, "config", key, value);
      return main;
    });
    const linked = `${main}-linked`;
    const roots = [linked, `${linked}/sub`, main, `${main}/.git/worktrees/${basename(linked)}`];

    expect(roots.map((root) => new GitRepository({ root, env: ENV }).infoSync())).toEqual(
      await Promise.all(roots.map((root) => gitInfo(root, ENV))),
    );
  });

  it("finds a bare repository from below it too, and fails as git where a moved one is asked", async () => {
    const main = keep(() => {
      const main = repo("main", init);
      git(main, "init", "-q", "--bare", ...init, `${main}-bare`);
      git(main, "init", "-q", ...init, `--separate-git-dir=${main}-git`, `${main}-moved`);
      renameSync(`${main}-git`, `${main}-gone`);
      return main;
    });
    const bare = `${main}-bare`;
    const moved = `${main}-moved`;
    const roots = [main, `${main}/.git/refs`, bare, `${bare}/objects`, moved, TMP_DIR];
    const env = { ...ENV, GIT_CEILING_DIRECTORIES: dirname(TMP_DIR) };
    const infos = roots.map((root) => new GitRepository({ root, env }).infoSync());

    expect(infos).toEqual(await Promise.all(roots.map((root) => gitInfo(root, env))));
    const format = init.includes("--object-format=sha256") ? "sha256" : "sha1";
    expect(infos.map((info) => info?.objectFormat)).toEqual([format, format, format, format, undefined, undefined]);
  });
});

describe("GitRepository: the folders it goes by", () => {
  it("refuses a path in place of the options, or an option it does not know in place of root", () => {
    const refused =
      (options: unknown): (() => unknown) =>
      () =>
        Reflect.construct(GitRepository, [options]);
    expect(refused("/repo")).toThrow(new TypeError("expected options, got a string: give a path as { root: path }"));
    expect(refused({ path: "/repo" })).toThrow(new TypeError("no root given, and no such option: path"));
    expect(refused({ root: undefined, env: {}, dir: "/repo" })).toThrow(
      new TypeError("no root given, and no such option: dir"),
    );
    const shared = { root: "/repo", from: "HEAD" }; // one object for the constructor and a method's options
    expect(new GitRepository(shared).root).toMatch(/\/repo$/);
    expect(new GitRepository({ env: {}, revalidate: false, filters: false }).root).toBe(new GitRepository().root);
  });

  it("reads the folder a .git file or a commondir names as git does, a blank before the line end included", async () => {
    const blank = isWindows ? "-git" : "-blank "; // no name ends in a blank on Windows
    const { main, linked, entry } = copied(
      keep(() => {
        const main = repo();
        const linked = `${main}-linked`;
        git(main, "worktree", "add", "-q", linked);
        for (const name of ["-git", blank]) {
          git(TMP_DIR, "init", "-q", "--bare", `${main}-named${name}`);
        }
        mkdirSync(`${main}-named`);
        return { main, linked, entry: basename(linked) };
      }),
    );
    const commonDirFile = `${main}/.git/worktrees/${entry}/commondir`;
    const named = `${main}-named`;
    const ask = async (root: string) => [
      new GitRepository({ root, env: ENV }).infoSync(),
      await keepAnswers(() => gitInfo(root, ENV)),
    ];
    const found: boolean[] = [];

    for (const name of ["-git", "-git ", "-git\t", "-git/", blank]) {
      for (const end of ["", "\n", "\r\n", "\n\n", " \n \n"]) {
        put(`${named}/.git`, `gitdir: ${named}${name}${end}`);
        const [own, theirs] = await ask(named);
        expect(own, JSON.stringify(name + end)).toEqual(theirs);
        found.push(own !== null);
      }
    }
    expect(found).toContain(true);
    expect(found).toContain(false);
    for (const line of ["../..", "../..\r\n", "../.. \n", "../..\n\n"]) {
      put(commonDirFile, line);
      const [own, theirs] = await ask(linked);
      expect(own, JSON.stringify(line)).toEqual(theirs);
    }
  });

  it("takes the paths of a GIT_WORK_TREE reached by a link as it is spelled, whatever the folder asked is called", async () => {
    const dir = repo("stem");
    const link = `${TMP_DIR}/by-link`;
    symlinkSync(dir, link, "junction");
    const env = { ...ENV, GIT_DIR: `${dir}/.git`, GIT_WORK_TREE: link };
    const file = `${link}/f.txt`;

    for (const root of [`${dir}-sibling`, `${TMP_DIR}/apart`]) {
      mkdirSync(root);
      const theirs = statusOf((await said(root, env, "status", "--porcelain", "--", file)).out);
      expect(new GitRepository({ root, env }).statusSync([file]), root).toEqual([theirs]);
    }
  });

  it.each([
    ["an extension git does not know", "[core]\nrepositoryformatversion = 1\n[extensions]\nlater = true\n"],
    ["a version git does not know", "[core]\nrepositoryformatversion = 9\n"],
    ["a config git cannot parse", "[core\n"],
    ["a core.ignoreCase that is no boolean", "[core]\nignoreCase = maybe\n"],
  ])("has no state and no attribute of any path, where git refuses the repository: %s", async (_name, config) => {
    const dir = keep(() => {
      const dir = repo();
      put(`${dir}/.git/config`, config);
      return dir;
    });
    const repository = new GitRepository({ root: dir, env: ENV });
    const files = [`${dir}/f.txt`, `${dir}/.gitignore`, `${dir}/none`];
    const codes = await Promise.all([said(dir, ENV, "status"), said(dir, ENV, "check-attr", "mark", "--", "f.txt")]);

    expect(codes.map((answer) => answer.code)).toEqual([128, 128]);
    expect(repository.statusSync(files)).toEqual(["unknown", "unknown", "unknown"]);
    expect(repository.statusSync(files, { ignored: true })).toEqual(["unknown", "unknown", "unknown"]);
    expect(repository.attributeSync(files, "mark")).toEqual([null, null, null]);
  });

  it("takes paths by the spelling of the folder asked and by the top's own", () => {
    const dir = repo("spelled");
    const link = `${dir}-link`;
    symlinkSync(dir, link, "junction");
    const repository = new GitRepository({ root: `${link}/sub`, env: ENV });
    const files = [`${link}/f.txt`, `${dir}/f.txt`];

    expect(repository.statusSync(files)).toEqual(["modified", "modified"]);
    expect(repository.attributeSync(files, "mark")).toEqual(["spelled", "spelled"]);
    expect(repository.isIgnoredSync([`${link}/x.spelled`, `${dir}/x.spelled`])).toEqual([true, true]);
    expect(repository.infoSync()?.top).toBe(dir);
  });
});

describe("GitRepository.isIgnored", () => {
  it("answers as git check-ignore --no-index, for what is tracked, missing, a folder or in another repository too", async () => {
    const dir = keep(() => {
      const dir = repo();
      const inner = `${dir}/inner`;
      git(TMP_DIR, "init", "-q", inner);
      put(`${inner}/.gitignore`, "*.in\n");
      put(`${dir}/.gitignore`, "*.log\nbuild/\n/only\nf.txt\n!keep.log\ninner/y.*\n");
      put(`${dir}/sub/.gitignore`, "*.tmp\n!a.log\n");
      put(`${dir}/.git/info/exclude`, "*.excluded\n");
      put(`${dir}/build/keep.log`, "");
      put(`${dir}/sub/build`, "a file");
      return dir;
    });
    const names = [
      "inner/y.in",
      "inner/y.log",
      "inner/y.a",
      "inner",
      "a.log",
      "keep.log",
      "build",
      "build/keep.log",
      "build/deep/x",
      "sub/build",
      "missing/build",
      "missing/build/x",
      "only",
      "sub/only",
      "f.txt",
      "sub/a.log",
      "sub/b.log",
      "sub/a.tmp",
      "a.tmp",
      "x.excluded",
      "sub",
      "none",
      ".git",
      ".git/a.log",
      ".git/config",
    ];
    const listed = await Promise.all(
      names.map(async (name) => (await said(dir, ENV, "check-ignore", "-q", "--no-index", "--", name)).code === 0),
    );
    const repository = new GitRepository({ root: dir, env: ENV });
    const paths = names.map((name) => `${dir}/${name}`);

    expect(repository.isIgnoredSync(paths)).toEqual(listed);
    expect(await repository.isIgnored(paths)).toEqual(listed);
  });

  it("takes a path given with a `/` at its end for a folder, as attribute() does", async () => {
    const dir = keep(() => {
      const dir = repo();
      put(`${dir}/.gitignore`, "gone/\nd/\nf.txt/\nin/d/\nnest/\nplain\nlink/\n");
      put(`${dir}/.gitattributes`, "gone/ mark=1\nd/ mark=2\nf.txt/ mark=3\n/in/d/ mark=4\nplain mark=5\n");
      put(`${dir}/d/x`, "1");
      put(`${dir}/in/d/x`, "1");
      git(dir, "init", "-q", "nest");
      if (!isWindows) {
        symlinkSync("d", `${dir}/link`);
      }
      return dir;
    });
    const names = ["gone", "gone/a", "d", "f.txt", "in/d", "in", "nest", "plain", "missing", "d/x"];
    const asked = names.flatMap((name) => [name, `${name}/`]);
    if (!isWindows) {
      asked.push("link", "link/");
    }
    const theirs = await Promise.all(
      asked.map(async (name) => {
        const [ignored, marked] = await Promise.all([
          said(dir, ENV, "check-ignore", "-q", "--no-index", "--", name),
          said(dir, ENV, "check-attr", "mark", "--", name),
        ]);
        const told = [true, false][ignored.code] ?? null;
        return [name, told, marked.out.trim().slice(`${name}: mark: `.length)];
      }),
    );
    const repository = new GitRepository({ root: dir, env: ENV });
    const paths = asked.map((name) => `${dir}/${name}`);
    const ignored = repository.isIgnoredSync(paths);
    const marks = repository.attributeSync(paths, "mark");

    expect(asked.map((name, i) => [name, ignored[i], marks[i]])).toEqual(theirs);
  });

  it("answers null outside the work tree and beyond a link, by the rules below a file", () => {
    const dir = repo();
    put(`${dir}/.gitignore`, "*.log\n");
    symlinkSync(`${dir}/sub`, `${dir}/link`, "junction");
    const repository = new GitRepository({ root: dir, env: ENV });

    expect(
      repository.isIgnoredSync([`${TMP_DIR}/x.log`, `${dir}/f.txt/x.log`, `${dir}/link/x.log`, `${dir}/link`, dir]),
    ).toEqual([null, true, null, false, false]);
  });
});

/** Last written long enough ago for its stamp to tell a later write. */
function old(file: string): void {
  utimesSync(file, 1_000_000_000, 1_000_000_000);
}

function valueOf(repository: GitRepository, name: string): string | null | undefined {
  return repository
    .configSync()
    ?.filter((entry) => entry[0] === name)
    .at(-1)?.[1];
}

/** Checks that `read` reads its big file once while that stays, and again after each clear(): by processor time, which
 *  other processes add nothing to, of reads enough for the 16 ms steps Windows counts it in. */
function expectKept(repository: GitRepository, read: () => unknown): void {
  const spent = (clears: boolean) => {
    const start = process.cpuUsage();
    for (let i = 0; i < 20; ++i) {
      if (clears) {
        repository.clear();
      }
      read();
    }
    const { user, system } = process.cpuUsage(start);
    return user + system;
  };
  const again = spent(true);
  read(); // kept once read the same twice
  expect(spent(false)).toBeLessThan(again / 4);
}

/** A copy of a repository whose one pack holds a file `b` of `text`, its folder listed long after it changed: kept;
 *  and the file's id. */
const packed = (text: string): readonly [dir: string, id: string] =>
  copied(
    shared(`packed ${text}`, () => {
      const dir = repo();
      put(`${dir}/b`, text);
      git(dir, "add", "b");
      git(dir, "commit", "-qm", "b");
      git(dir, "repack", "-adq");
      utimesSync(`${dir}/.git/objects/pack`, 1e9, 1e9);
      return [dir, git(dir, "rev-parse", "HEAD:b")] as const;
    }),
  );

describe("GitRepository: what it keeps", () => {
  it.runIf(gitIs(52))(
    "judges by the excludes file behind :(optional) anew once it is missing, fails or is there",
    async () => {
      const dir = repo();
      const env = { ...ENV, XDG_CONFIG_HOME: `${dir}-xdg` };
      put(`${dir}-xdg/git/ignore`, "*.log\n");
      put(`${dir}/a.c`, "");
      git(dir, "config", "core.excludesFile", ":(optional)a.c/x");
      await pause(100); // older than their stamps' tick, so nothing is read again but for what moves
      const repository = new GitRepository({ root: dir, env });
      const verdicts = async () => {
        const says = await keepAnswers(() => said(dir, env, "check-ignore", "-q", "x.log"));
        return [says.code > 1 ? null : says.code === 0, ...repository.isIgnoredSync([`${dir}/x.log`])];
      };
      expect(await verdicts(), "through a file: git fails").toEqual([null, null]);
      rmSync(`${dir}/a.c`);
      mkdirSync(`${dir}/a.c`);
      expect(await verdicts(), "missing: the default file").toEqual([true, true]);
      mkdirSync(`${dir}/a.c/x`);
      expect(await verdicts(), "a folder: git fails").toEqual([null, null]);
      rmSync(`${dir}/a.c/x`, { recursive: true });
      expect(await verdicts(), "missing again").toEqual([true, true]);
      put(`${dir}/a.c/x`, "");
      expect(await verdicts(), "there, without a rule").toEqual([false, false]);
      rmSync(`${dir}/a.c`, { recursive: true });
      expect(await verdicts(), "missing with its folder").toEqual([true, true]);
      put(`${dir}/a.c`, "");
      expect(await verdicts(), "through a file again").toEqual([null, null]);
    },
  );

  it("reads each config file again once it is made, changed or removed", () => {
    const dir = repo();
    const home = `${dir}-home`;
    const env = { ...ENV, HOME: home, XDG_CONFIG_HOME: undefined };
    const repository = new GitRepository({ root: dir, env });
    const values = () => ["x.user", "x.xdg", "x.own", "x.included", "x.tree"].map((name) => valueOf(repository, name));
    expect(values()).toEqual([undefined, undefined, undefined, undefined, undefined]);

    put(`${home}/.gitconfig`, "[x]\nuser = 1\n");
    expect(values()).toEqual(["1", undefined, undefined, undefined, undefined]);
    put(`${home}/.config/git/config`, "[x]\nxdg = 1\n");
    expect(values()).toEqual(["1", "1", undefined, undefined, undefined]);
    put(
      `${dir}/.git/config`,
      "[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig = true\n[x]\nown = 1\n[include]\npath = more\n",
    );
    expect(values()).toEqual(["1", "1", "1", undefined, undefined]);
    put(`${dir}/.git/more`, "[x]\nincluded = 1\n");
    expect(values()).toEqual(["1", "1", "1", "1", undefined]);
    put(`${dir}/.git/config.worktree`, "[x]\ntree = 1\n");
    expect(values()).toEqual(["1", "1", "1", "1", "1"]);

    put(`${dir}/.git/more`, "[x]\nincluded = two\n");
    put(`${home}/.gitconfig`, "[x]\nuser = two\n");
    expect(values()).toEqual(["two", "1", "1", "two", "1"]);
    unlinkSync(`${dir}/.git/more`);
    unlinkSync(`${dir}/.git/config.worktree`);
    unlinkSync(`${home}/.gitconfig`);
    expect(values()).toEqual([undefined, "1", "1", undefined, undefined]);
  });

  it("reads the branch an onbranch: condition asks for again", () => {
    const dir = repo();
    git(dir, "config", "includeIf.onbranch:later.path", "more");
    put(`${dir}/.git/more`, "[x]\non = 1\n");
    const repository = new GitRepository({ root: dir, env: ENV });

    expect(valueOf(repository, "x.on")).toBeUndefined();
    git(dir, "checkout", "-q", "-b", "later");
    expect(valueOf(repository, "x.on")).toBe("1");
  });

  it.each(BOTH_FORMATS)(
    "follows HEAD to another branch, to a commit, and where a commit moves it: %s",
    (_name, init) => {
      const dir = repo(undefined, init);
      const repository = new GitRepository({ root: dir, env: ENV });
      const head = () => repository.refsSync(["HEAD"])?.[0];
      const branch = git(dir, "symbolic-ref", "HEAD");
      const first = git(dir, "rev-parse", "HEAD");
      expect(head()).toEqual({ name: "HEAD", oid: first, target: branch });

      git(dir, "checkout", "-q", "-b", "away");
      expect(head()).toEqual({ name: "HEAD", oid: first, target: "refs/heads/away" });
      git(dir, "commit", "-q", "-m", "staged");
      const second = git(dir, "rev-parse", "HEAD");
      expect(second).not.toBe(first);
      expect(head()).toEqual({ name: "HEAD", oid: second, target: "refs/heads/away" });
      git(dir, "checkout", "-q", "--detach");
      expect(head()).toEqual({ name: "HEAD", oid: second, target: null });
      expect(repository.worktreesSync()?.[0]).toMatchObject({ head: second, branch: null, detached: true });
    },
  );

  it("reads every git file the ignore rules come from at each call", () => {
    const dir = repo();
    const home = `${dir}-home`;
    put(`${home}/cfg`, `[core]\n\texcludesFile = ${home}/ign\n`);
    put(`${home}/ign`, "*.tmp\n");
    put(`${dir}/.git/info/exclude`, "*.a\n");
    put(`${dir}/sub/.gitignore`, "*.log\n");
    git(dir, "config", "core.ignoreCase", "false");
    const repository = new GitRepository({ root: dir, env: { ...ENV, GIT_CONFIG_GLOBAL: `${home}/cfg` } });
    const names = ["sub/a.log", "sub/b.md", "c.tmp", "c.txt", "x.a", "x.b", "sub/A.LOG"];
    const ignored = () => {
      const answers = repository.isIgnoredSync(names.map((name) => `${dir}/${name}`));
      return names.filter((_, i) => answers[i]);
    };
    expect(ignored()).toEqual(["sub/a.log", "c.tmp", "x.a"]);

    put(`${dir}/sub/.gitignore`, "*.md\n*.log\n");
    put(`${home}/ign`, "*.txt\n");
    put(`${dir}/.git/info/exclude`, "*.b\n");
    git(dir, "config", "core.ignoreCase", "true");
    expect(ignored()).toEqual(["sub/a.log", "sub/b.md", "c.txt", "x.b", "sub/A.LOG"]);
  });

  it("follows a .git that goes, comes back as a file, or is made nearer", () => {
    const dir = repo("first");
    const second = repo("second");
    const env = { ...ENV, GIT_CEILING_DIRECTORIES: TMP_DIR };
    const repository = new GitRepository({ root: `${dir}/sub`, env });
    const head = () => repository.refsSync(["HEAD"])?.[0]?.target;
    expect(head()).toBe("refs/heads/first");

    renameSync(`${dir}/.git`, `${dir}/was`);
    expect([head(), repository.infoSync()]).toEqual([undefined, null]);
    put(`${dir}/.git`, `gitdir: ${second}/.git\n`);
    expect(head()).toBe("refs/heads/second");
    expect(repository.infoSync()?.gitDir).toBe(`${second}/.git`);
    git(TMP_DIR, "init", "-q", "-b", "nearer", `${dir}/sub`);
    expect(head()).toBe("refs/heads/nearer");
    expect(repository.infoSync()?.top).toBe(`${dir}/sub`);
    rmSync(`${dir}/sub/.git/HEAD`);
    expect(head()).toBe("refs/heads/second");
  });

  // Windows gives no time a write alone moves
  it.skipIf(isWindows)("tells a rewrite of the same size, the same time and the same file", async () => {
    const dir = repo();
    const config = `${dir}/.git/config`;
    const repository = new GitRepository({ root: dir, env: ENV });
    put(config, "[x]\na = 1\n");
    old(config);
    await pause(50); // past the age at which no stamp is trusted
    expect(valueOf(repository, "x.a")).toBe("1");
    const ino = statSync(config).ino;
    put(config, "[x]\na = 2\n");
    old(config);

    expect(statSync(config).ino).toBe(ino);
    expect(valueOf(repository, "x.a")).toBe("2");
  });

  // Windows opens what a mode forbids
  it.skipIf(isWindows || process.getuid?.() === 0)("reads a user's config it could not, once it may", async () => {
    const dir = repo();
    const home = `${dir}-home`;
    const config = `${home}/.gitconfig`;
    put(config, `[x]\na = 1\n[core]\nexcludesFile = ${home}/rules\n`);
    put(`${home}/rules`, "*.mine\n");
    old(config);
    chmodSync(config, 0);
    await pause(50);
    const env = { ...ENV, HOME: home };
    const repository = new GitRepository({ root: dir, env });
    const own = () => [valueOf(repository, "x.a"), repository.isIgnoredSync([`${dir}/x.mine`])[0]];
    const theirs = async () => [
      (await said(dir, env, "config", "x.a")).out.trim() || undefined,
      (await said(dir, env, "check-ignore", "-q", "--no-index", "x.mine")).code === 0,
    ];
    const unread = own();
    expect(unread).toEqual(await theirs());

    chmodSync(config, 0o644);
    expect(own()).toEqual(await theirs());
    expect(own()).not.toEqual(unread);
  });

  it("follows a nearer .git that gains the objects or the refs git passed it for", async () => {
    const dir = repo();
    const inner = `${dir}/sub`;
    git(TMP_DIR, "init", "-q", inner);
    for (const store of ["objects", "refs"]) {
      renameSync(`${inner}/.git/${store}`, `${inner}/.git/was`);
      await pause(50);
      const repository = new GitRepository({ root: inner, env: ENV });
      expect(repository.infoSync(), `without ${store}`).toEqual(await gitInfo(inner, ENV));
      expect(repository.infoSync()?.top).toBe(dir);

      renameSync(`${inner}/.git/was`, `${inner}/.git/${store}`);
      expect(repository.infoSync(), `with ${store}`).toEqual(await gitInfo(inner, ENV));
      expect(repository.infoSync()?.top).toBe(inner);
    }
  });

  it.skipIf(isWindows).each(["ref: refs/heads/other\n", "notes\n"])(
    "reads a HEAD that is a link, from a folder holding a file HEAD: %j",
    (text) => {
      const dir = repo();
      const branch = `${dir}/.git/HEAD`;
      git(dir, "branch", "main2");
      git(dir, "branch", "main3");
      unlinkSync(branch);
      symlinkSync("refs/heads/main2", branch);
      put(`${dir}/docs/HEAD`, text);
      const repository = new GitRepository({ root: `${dir}/docs`, env: ENV });
      const head = () => repository.refsSync(["HEAD"])?.[0]?.target;
      expect(head()).toBe(git(`${dir}/docs`, "symbolic-ref", "HEAD"));

      unlinkSync(branch);
      symlinkSync("refs/heads/main3", branch);
      expect(head()).toBe(git(`${dir}/docs`, "symbolic-ref", "HEAD"));
    },
  );

  it("follows the folder asked behind a link made in its place, and GIT_COMMON_DIR's link turned", async () => {
    const dir = repo();
    const asked = new GitRepository({ root: dir, env: ENV });
    expect(asked.infoSync()?.top).toBe(dir);
    renameSync(dir, `${dir}-moved`);
    symlinkSync(`${dir}-moved`, dir, "junction");
    expect(asked.infoSync()).toEqual(await gitInfo(`${dir}-moved`, ENV));
    expect(asked.infoSync()?.top).toBe(`${dir}-moved`);

    const other = repo();
    const main = repo();
    const common = `${main}-common`;
    symlinkSync(`${main}/.git`, common, "junction");
    const named = new GitRepository({ root: main, env: { ...ENV, GIT_COMMON_DIR: common } });
    expect(named.infoSync()?.gitDir).toBe(`${main}/.git`);
    rmSync(common);
    symlinkSync(`${other}/.git`, common, "junction");
    expect(named.infoSync()).toEqual(await gitInfo(main, { ...ENV, GIT_COMMON_DIR: `${other}/.git` }));
  });

  it.each(["GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"] as const)(
    "reads the objects of the repository %s's link names now, though it kept the packs of the one it named before",
    (variable) => {
      const [one, idOne] = packed("of the first\n");
      const [two, idTwo] = packed("of the second\n");
      const named = (dir: string) => (variable === "GIT_OBJECT_DIRECTORY" ? `${dir}/.git/objects` : `${dir}/.git`);
      const link = `${one}-link`;
      symlinkSync(named(one), link, "junction");
      const repository = new GitRepository({ root: one, env: { ...ENV, [variable]: link } });
      const read = () => repository.readSync([idOne, idTwo])?.map((object) => object && object.data.toString());
      for (let i = 0; i < 3; ++i) {
        expect(read()).toEqual(["of the first\n", null]);
      }
      rmSync(link);
      symlinkSync(named(two), link, "junction");
      expect(read()).toEqual([null, "of the second\n"]);
    },
  );

  it("reads the objects its GIT_OBJECT_DIRECTORY's link names, after their folder moved and the link turned to it", () => {
    const [store, id] = packed("packed\n");
    const link = `${store}-link`;
    symlinkSync(`${store}/.git/objects`, link, "junction");
    const repository = new GitRepository({ root: repo(), env: { ...ENV, GIT_OBJECT_DIRECTORY: link } });
    const read = () => repository.readSync([id])?.map((object) => object && object.data.toString());
    for (let i = 0; i < 3; ++i) {
      expect(read()).toEqual(["packed\n"]);
    }
    renameSync(store, `${store}-moved`);
    rmSync(link);
    symlinkSync(`${store}-moved/.git/objects`, link, "junction");
    expect(read()).toEqual(["packed\n"]);
    expect(read()).toEqual(["packed\n"]);
  });

  it("reads a file that stays once, and again after clear()", async () => {
    const dir = repo();
    put(`${dir}/.git/config`, `[x]\na = 1\n${"# a line no answer holds\n".repeat(400_000)}`);
    await pause(50);
    const repository = new GitRepository({ root: dir, env: ENV });
    expectKept(repository, () => repository.configSync({ local: true }));
  });

  // Windows opens what a mode forbids
  it.skipIf(isWindows || process.getuid?.() === 0)("lists nothing of its own file once that cannot be read", () => {
    const dir = repo();
    const config = `${dir}/.git/config`;
    const repository = new GitRepository({ root: dir, env: ENV });
    expect(repository.configSync({ local: true })).toContainEqual(["own.name", expect.any(String)]);

    chmodSync(config, 0);
    onTestFinished(() => chmodSync(config, 0o644));
    expect(repository.configSync({ local: true })).toEqual([]);
  });

  it("takes process.env as it is at the construction and at clear(), not between", () => {
    const [first, second] = [repo(), repo()];
    for (const name of Object.keys(process.env).filter((key) => key.startsWith("GIT_"))) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("GIT_DIR", `${first}/.git`);
    onTestFinished(() => void vi.unstubAllEnvs());
    const repository = new GitRepository({ root: TMP_DIR });
    const found = () => repository.infoSync()?.gitDir;
    expect(found()).toBe(`${first}/.git`);

    vi.stubEnv("GIT_DIR", `${second}/.git`);
    expect(found()).toBe(`${first}/.git`);
    repository.clear();
    expect(found()).toBe(`${second}/.git`);
  });
});

/** Every method at once, n times. */
function every(repository: GitRepository, dir: string, id: string, n: number): Promise<unknown[]> {
  const files = [`${dir}/f.txt`, `${dir}/.gitignore`];
  return Promise.all(
    Array.from({ length: n }, () => [
      repository.info(),
      repository.config(),
      repository.config({ local: true }),
      repository.refs(["HEAD", "none"]),
      repository.refList(),
      repository.worktrees(),
      repository.status(files),
      repository.attribute(files, "mark"),
      repository.isIgnored(files),
      repository.tracked(),
      repository.untracked(),
      repository.diff({ from: id, to: { index: true } }),
      repository.shortId(id),
      repository.shortIds([id, "none", "HEAD"]),
      repository.resolve(["HEAD", "none"]),
      repository.read(["HEAD:f.txt", "none"]),
      repository.tree("HEAD", { recursive: true }),
      repository.mergeBases("HEAD", id),
      repository.isAncestor("HEAD", id),
      repository.aheadBehind("HEAD", id),
      repository.log(),
      repository.logRecords(),
      repository.mergedInto("HEAD"),
      repository.refsContaining("HEAD"),
    ]).flat(),
  );
}

it("answers each call under an ordinary global config as under none, in an index git status wrote there", async () => {
  const dir = repo();
  const id = git(dir, "rev-parse", "HEAD");
  const own = { ...ENV, GIT_CONFIG_GLOBAL: ordinaryConfig(`${TMP_DIR}/ordinary`) };
  const status = () => {
    runGit(dir, ["status"], { env: { ...own, GIT_OPTIONAL_LOCKS: "1" } });
    expect(readFileSync(`${dir}/.git/index`).includes("UNTR")).toBe(true);
  };
  const asked = async (env: Env) => {
    const repository = new GitRepository({ root: dir, env });
    const [info, _config, ...others] = await every(repository, dir, id, 1);
    return [
      info,
      ...others,
      ...(await Promise.all([
        repository.blobIds([`${dir}/f.txt`]),
        repository.search("f"),
        repository.searchLines("f", { untracked: true }),
        repository.changes(),
        repository.diff(),
        repository.diff({ from: "HEAD", format: "patch" }),
        repository.diffRecords({ from: "HEAD" }),
        repository.writeObjects([{ type: "blob", data: Buffer.from("f") }]),
      ])),
    ];
  };
  status();
  const answered = await asked(own);
  expect(answered).not.toContain(null);
  expect(answered).toEqual(await asked(ENV));

  const repository = new GitRepository({ root: dir, env: own });
  expect(await repository.config()).not.toBeNull();
  expect(await repository.resetWorkTree(id)).toBe(isWindows ? null : true);
  rmSync(`${dir}/.git/index`);
  expect(await repository.writeIndex(id)).toBe(true);
});

describe("GitRepository: onNull", () => {
  /** Each method that may answer null as a whole, asked where there is no repository. */
  const ASKED: Record<string, unknown[]> = {
    info: [],
    tracked: [],
    untracked: [],
    search: ["f"],
    searchLines: ["f"],
    searchLineRecords: ["f"],
    changes: [],
    config: [{ local: true }],
    refs: [["HEAD"]],
    refList: [],
    worktrees: [],
    diff: [],
    diffRecords: [],
    shortId: ["HEAD"],
    shortIds: [["HEAD"]],
    resolve: [["HEAD"]],
    read: [["HEAD"]],
    writeObjects: [[{ type: "blob", data: Buffer.from("f") }]],
    writeIndex: [[]],
    resetWorkTree: ["1".repeat(40)],
    tree: ["HEAD"],
    mergeBases: ["HEAD", "HEAD"],
    mergeTree: ["HEAD", "HEAD"],
    isAncestor: ["HEAD", "HEAD"],
    aheadBehind: ["HEAD", "HEAD"],
    log: [],
    logRecords: [],
    mergedInto: ["HEAD"],
    refsContaining: ["HEAD"],
  };
  const none = () => {
    const root = `${TMP_DIR}/none`;
    mkdirSync(root, { recursive: true });
    return root;
  };

  it("is told once of each call that answers null, and its twin, by the method's name", async () => {
    const byPath = ["status", "attribute", "blobIds", "isIgnored"]; // null is of a path there
    const others = ["constructor", "clear", "dispose", ...byPath];
    const methods = Object.getOwnPropertyNames(GitRepository.prototype).filter((name) => !name.endsWith("Sync"));
    expect(Object.keys(ASKED).sort()).toEqual(methods.filter((name) => !others.includes(name)).sort());
    const told: string[][] = [];
    const repository = new GitRepository({ root: none(), env: ENV, onNull: (...all) => told.push(all) });
    const call = (name: string, args: unknown[]): unknown =>
      Reflect.apply(Reflect.get(repository, name), repository, args);
    for (const [name, args] of Object.entries(ASKED)) {
      expect(call(`${name}Sync`, args), name).toBeNull();
      expect(await call(name, args), name).toBeNull();
      const none = "repository not found, or a file of it too large";
      const reset = isWindows ? "platform Windows" : none;
      const why = name === "resetWorkTree" ? reset : name === "writeIndex" ? none : "unknown";
      expect(told.splice(0)).toEqual([
        [name, why],
        [name, why],
      ]);
    }
  });

  it("is told of no call that answers, nor of one path without an answer", async () => {
    const onNull = vi.fn();
    const dir = repo();
    const repository = new GitRepository({ root: dir, env: ENV, onNull });
    expect(await every(repository, dir, git(dir, "rev-parse", "HEAD"), 1)).not.toContain(null);
    expect(await repository.blobIds([`${dir}/gone`])).toEqual([null]);
    expect(await repository.shortIds(["gone"])).toEqual([null]);
    expect(repository.shortIdsSync(["gone"])).toEqual([null]);
    expect(onNull).not.toHaveBeenCalled();
    expect([await repository.shortId("gone"), repository.shortIdSync("gone")]).toEqual([null, null]); // the call's
    expect(onNull.mock.calls).toEqual([
      ["shortId", "unknown"],
      ["shortId", "unknown"],
    ]);
  });

  it("answers null where it throws or rejects, which the process is warned of", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const asked = (onNull: () => void) => new GitRepository({ root: none(), env: ENV, onNull });
    const thrown = asked(() => {
      throw new Error("mine");
    });
    expect(thrown.infoSync()).toBeNull();
    expect(await thrown.info()).toBeNull();
    expect(await asked(() => Promise.reject(new Error("later"))).info()).toBeNull();
    await pause(0);
    expect(warn.mock.calls.map(([text]) => String(text).split("\n")[0])).toEqual([
      "GitRepository: onNull threw: Error: mine",
      "GitRepository: onNull threw: Error: mine",
      "GitRepository: onNull threw: Error: later",
    ]);

    warn.mockClear();
    const shownByThrowing = {
      [inspect.custom]() {
        throw new Error("not shown");
      },
    };
    expect(asked(() => Promise.reject(shownByThrowing)).infoSync()).toBeNull();
    await pause(0);
    expect(warn.mock.calls).toEqual([["GitRepository: onNull threw what cannot be shown"]]);
  });
});

describe("GitRepository: calls at once", () => {
  it.each(BOTH_FORMATS)(
    "gives many calls at once each its answer, files changing and clear() between: %s",
    async (_name, init) => {
      const dir = repo(undefined, init);
      const id = git(dir, "rev-parse", "HEAD");
      const one = await every(new GitRepository({ root: dir, env: ENV }), dir, id, 1);
      expect(one).not.toContain(null);
      const repository = new GitRepository({ root: dir, env: ENV });
      const config = `${dir}/.git/config`;

      const before = every(repository, dir, id, 20);
      repository.clear();
      const after = every(repository, dir, id, 20);
      for (let i = 0; i < 20; ++i) {
        utimesSync(config, i, i); // moves the stamp, so calls read the config again beside each other
        await new Promise<void>((done) => setImmediate(done));
      }

      const expected = Array.from({ length: 20 }, () => one).flat();
      expect(await before).toEqual(expected);
      expect(await after).toEqual(expected);
    },
  );

  it.each(BOTH_FORMATS)("answers each method on the JS thread as on the pool: %s", async (_name, init) => {
    const dir = repo(undefined, init);
    const id = git(dir, "rev-parse", "HEAD");
    const files = [`${dir}/f.txt`, `${dir}/.gitignore`];
    const repository = new GitRepository({ root: dir, env: ENV });

    expect([
      repository.infoSync(),
      repository.configSync(),
      repository.configSync({ local: true }),
      repository.refsSync(["HEAD", "none"]),
      repository.refListSync(),
      repository.worktreesSync(),
      repository.statusSync(files),
      repository.attributeSync(files, "mark"),
      repository.isIgnoredSync(files),
      repository.trackedSync(),
      repository.untrackedSync(),
      repository.diffSync({ from: id, to: { index: true } }),
      repository.shortIdSync(id),
      repository.shortIdsSync([id, "none", "HEAD"]),
      repository.resolveSync(["HEAD", "none"]),
      repository.readSync(["HEAD:f.txt", "none"]),
      repository.treeSync("HEAD", { recursive: true }),
      repository.mergeBasesSync("HEAD", id),
      repository.isAncestorSync("HEAD", id),
      repository.aheadBehindSync("HEAD", id),
      repository.logSync(),
      repository.logRecordsSync(),
      repository.mergedIntoSync("HEAD"),
      repository.refsContainingSync("HEAD"),
    ]).toEqual(await every(repository, dir, id, 1));
  });

  it("answers in a worker thread, and lets one stop with calls under way", async () => {
    const dir = repo();
    const workerData = { mode: "git-repository", root: dir, env: ENV, calls: 200 };
    const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
    const told = await once(worker, "message");

    expect(told).toEqual([[new GitRepository({ root: dir, env: ENV }).infoSync(), "modified"]]);
    expect(await worker.terminate()).toBe(1);
    expect(new GitRepository({ root: dir, env: ENV }).statusSync([`${dir}/f.txt`])).toEqual(["modified"]);
  });
});

/** Whether git ignores the file, asked in the folder of its repository. */
async function gitIgnores(dir: string, env: Env, file: string): Promise<boolean | null> {
  const answer = await said(dir, env, "check-ignore", "-q", "--no-index", "--", file);
  return [true, false][answer.code] ?? null;
}

describe("GitRepository: the ignore rules it keeps", () => {
  /** Each kind of file they are read from: where it is, and whether its folder is the top of a nested repository. */
  const KINDS: [kind: string, file: (dir: string, home: string) => string, nested: boolean][] = [
    ["the top's .gitignore", (dir) => `${dir}/.gitignore`, false],
    ["a folder's .gitignore", (dir) => `${dir}/in/deep/.gitignore`, false],
    ["info/exclude", (dir) => `${dir}/.git/info/exclude`, false],
    ["the user's ignore file", (_dir, home) => `${home}/git/ignore`, false],
    ["a nested repository's .gitignore", (dir) => `${dir}/in/.gitignore`, true],
  ];

  it.each(KINDS)(
    "sees %s made, changed and removed, and only at clear() unless it revalidates",
    async (_kind, at, nested) => {
      const dir = repo();
      const home = `${dir}-home`;
      const env = { ...ENV, XDG_CONFIG_HOME: home };
      put(`${dir}/in/deep/a.log`, "1");
      rmSync(`${dir}/.gitignore`);
      if (nested) {
        git(dir, "init", "-q", "in");
      }
      const file = at(dir, home);
      rmSync(file, { force: true });
      const asked = `${dir}/in/deep/a.log`;
      const link = `${dir}-link`;
      symlinkSync(dir, link);
      const checking = new GitRepository({ root: dir, env });
      // As kept through the path the revalidating object asks, one state with it, which takes what that one read since,
      // and through a link to it, a state of its own: one copy of each file, one moment per state
      const keepers: [GitRepository, string, boolean][] = [
        [new GitRepository({ root: dir, env, revalidate: false }), asked, true],
        [new GitRepository({ root: link, env, revalidate: false }), `${link}/in/deep/a.log`, false],
      ];

      const seen: (boolean | null)[] = [];
      for (const text of [null, "*.log\n", "*.txt\n", "*.log\n", null]) {
        if (text === null) {
          rmSync(file, { force: true });
        } else {
          put(file, text);
        }
        const theirs = await keepAnswers(() => gitIgnores(dir, env, asked));
        expect(checking.isIgnoredSync([asked]), String(text)).toEqual([theirs]);
        if (!nested) {
          const others = await keepAnswers(() => said(dir, env, "ls-files", "-z", "-o", "--exclude-standard"));
          expect(others.code, String(text)).toBe(0);
          expect(checking.untrackedSync()?.toString(), String(text)).toBe(others.out);
        }
        for (const [keeping, path, shares] of keepers) {
          const label = `${String(text)} from ${path}`;
          const kept = shares ? theirs : (seen.at(-1) ?? theirs);
          expect(keeping.isIgnoredSync([path]), label).toEqual([kept]);
          if (!nested) {
            const lists = keeping.untrackedSync()?.toString().split("\0").includes("in/deep/a.log");
            expect(lists, label).toBe(!kept);
          }
        }
        seen.push(theirs);
        if (!nested) {
          const status = theirs ? "ignored" : "untracked";
          expect(checking.statusSync([asked], { ignored: true }), String(text)).toEqual([status]);
        }
        // A clear() of one forgets for every object on the work tree: both, then each reads
        for (const [keeping] of keepers) {
          keeping.clear();
        }
        for (const [keeping, path] of keepers) {
          expect(keeping.isIgnoredSync([path]), String(text)).toEqual([theirs]);
        }
      }
      expect(seen).toEqual([false, true, false, true, false]);
    },
  );

  it("keeps a folder untracked() listed with no .gitignore as having none until clear(), isIgnored() too", async () => {
    const dir = repo();
    put(`${dir}/in/deep/a.log`, "1");
    const asked = `${dir}/in/deep/a.log`;
    const keeping = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const lists = () => keeping.untrackedSync()?.toString().split("\0").includes("in/deep/a.log");

    expect(lists()).toBe(true);
    put(`${dir}/in/deep/.gitignore`, "*.log\n");
    expect(await gitIgnores(dir, ENV, asked)).toBe(true);
    expect([lists(), keeping.isIgnoredSync([asked])]).toEqual([true, [false]]);
    keeping.clear();
    expect([lists(), keeping.isIgnoredSync([asked])]).toEqual([false, [true]]);
  });

  it("sees another core.excludesFile, and a folder on the way become a repository, a link or ignored", async () => {
    const dir = repo();
    put(`${dir}/.gitignore`, "");
    put(`${dir}/in/.gitignore`, "*.log\n");
    put(`${dir}/in/a.txt`, "1");
    put(`${dir}/more`, "a.txt\n");
    const files = [`${dir}/in/a.txt`, `${dir}/in/a.log`];
    const repository = new GitRepository({ root: dir, env: ENV });
    const same = async () => {
      const theirs = await keepAnswers(() => Promise.all(files.map(async (file) => gitIgnores(dir, ENV, file))));
      expect(repository.isIgnoredSync(files)).toEqual(theirs);
      return theirs;
    };

    expect(await same()).toEqual([false, true]);
    git(dir, "config", "core.excludesFile", `${dir}/more`);
    expect(await same()).toEqual([true, true]);
    put(`${dir}/more`, "in/\n");
    expect(await same()).toEqual([true, true]);
    put(`${dir}/in/.gitignore`, "a.txt\n");
    put(`${dir}/more`, "");
    expect(await same()).toEqual([true, false]);
    git(dir, "init", "-q", "in");
    put(`${dir}/in/.git/info/exclude`, "*.log\n");
    expect(await same()).toEqual([true, false]); // of that repository its .gitignore alone is read
    put(`${dir}/in/.git/config`, "[core\n");
    expect(await same()).toEqual([true, false]);
    renameSync(`${dir}/in`, `${dir}/other`);
    if (!isWindows) {
      symlinkSync("other", `${dir}/in`);
      expect(await same()).toEqual([null, null]);
    }
  });

  it("parses an ignore file once while it stays", async () => {
    const dir = repo();
    put(`${dir}/in/.gitignore`, `*.log\n${"# a line no answer holds\n".repeat(400_000)}`);
    await pause(50);
    const repository = new GitRepository({ root: dir, env: ENV });
    expectKept(repository, () => expect(repository.isIgnoredSync([`${dir}/in/a.log`])).toEqual([true]));
  });

  it("answers calls at once as one after the other", async () => {
    const dir = repo();
    const paths = Array.from(
      { length: 200 },
      (_unused, i) => `${dir}/d${i % 7}/e${i % 3}/${i}.${i % 2 ? "log" : "txt"}`,
    );
    for (let i = 0; i < 7; ++i) {
      put(`${dir}/d${i}/.gitignore`, i % 2 ? "*.log\n" : "*.txt\n");
    }
    for (const revalidate of [true, false]) {
      const repository = new GitRepository({ root: dir, env: ENV, revalidate });
      const answers = await Promise.all(Array.from({ length: 12 }, () => repository.isIgnored(paths)));
      const want = paths.map((_path, i) => (i % 7) % 2 === i % 2);
      expect(answers).toEqual(Array.from({ length: 12 }, () => want));
    }
  });
});

describe("GitRepository: what it takes as read, not to be revalidated", () => {
  it("keeps where the repository is, or that there is none, and its config until clear()", () => {
    const dir = `${TMP_DIR}/later`;
    mkdirSync(dir);
    const repository = new GitRepository({ root: dir, env: ENV, revalidate: false });
    expect(repository.infoSync()).toBeNull();
    git(dir, "init", "-q");
    expect(repository.infoSync()).toBeNull();
    expect(repository.resolveSync(["HEAD"])).toBeNull();
    repository.clear();
    expect(repository.infoSync()?.top).toBe(dir);
    expect(repository.resolveSync(["HEAD"])).toEqual([null]);

    const value = () => repository.configSync()?.find(([key]) => key === "x.a")?.[1];
    expect(value()).toBeUndefined();
    git(dir, "config", "x.a", "1");
    expect(value()).toBeUndefined();
    repository.clear();
    expect(value()).toBe("1");
  });

  it("reads the index, the refs, the attributes files and the files asked about at each call", () => {
    const dir = repo("batch");
    const repository = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const file = `${dir}/f.txt`;
    const answers = () => ({
      status: repository.statusSync([file]),
      tracked: repository.trackedSync()?.toString(),
      head: repository.refsSync(["HEAD"])?.[0],
      mark: repository.attributeSync([file], "mark"),
      folder: repository.isIgnoredSync([`${dir}/kind`]),
    });
    const printed = (...args: string[]) => runGit(dir, args, { env: ENV }).toString();
    const theirs = () => ({
      status: [statusOf(printed("status", "--porcelain", "--", file))],
      tracked: printed("ls-files", "-z"),
      head: {
        name: "HEAD",
        oid: git(dir, "rev-parse", "HEAD"),
        target: git(dir, "symbolic-ref", "HEAD"),
      },
      mark: [git(dir, "check-attr", "mark", "--", "f.txt").slice("f.txt: mark: ".length)],
      folder: [askGitSync(dir, ["check-ignore", "-q", "--no-index", "kind"], { env: ENV }).code === 0],
    });
    put(`${dir}/.git/info/exclude`, "kind/\n");
    const before = answers();
    expect(before).toEqual(theirs());

    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "later");
    git(dir, "checkout", "-q", "-b", "other");
    put(`${dir}/.gitattributes`, "*.txt mark=later\n");
    put(`${dir}/kind/x`, "1");
    const after = answers();
    expect(after).toEqual(theirs());
    for (const key of ["status", "tracked", "head", "mark", "folder"] as const) {
      expect(after[key], key).not.toEqual(before[key]);
    }
  });
});

/** How many mappings of each of `paths` this process holds (macOS: vmmap, uncoalesced; Linux: /proc/self/maps). */
function mapped(paths: readonly string[]): number[] {
  if (process.platform === "darwin") {
    // lsof names each file mapped, once whatever its mappings: where it names none, no second of vmmap to count them
    const names = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(process.pid), "-d", "txt", "-Fn"], {
      encoding: "utf8",
    });
    if (!paths.some((path) => names.includes(path))) {
      return paths.map(() => 0);
    }
  }
  const maps =
    process.platform === "linux"
      ? readFileSync("/proc/self/maps", "utf8")
      : execFileSync("vmmap", ["-noCoalesce", String(process.pid)], { encoding: "utf8", maxBuffer: 1 << 28 });
  const lines = maps.split("\n");
  return paths.map((path) => lines.filter((line) => line.includes(path)).length);
}

describe.runIf(process.platform === "darwin" || process.platform === "linux")("GitRepository's mappings", () => {
  it("holds none after a call of an instance asked once, one per file for one asked again", () => {
    const { dir, covered, later, blobs } = copied(
      keep(() => {
        const dir = `${madeIn(TMP_DIR)}/mappings`;
        mkdirSync(dir);
        git(dir, "init", "-q");
        writeFileSync(`${dir}/a`, "1\n");
        git(dir, "add", "a");
        git(dir, "commit", "-qm", "one");
        git(dir, "repack", "-adq");
        git(dir, "multi-pack-index", "write");
        const packs = () => readdirSync(`${dir}/.git/objects/pack`).filter((file) => file.endsWith(".pack"));
        const [covered] = packs();
        writeFileSync(`${dir}/a`, "2\n");
        git(dir, "commit", "-qam", "two");
        git(dir, "repack", "-dq"); // a pack beside the multi-pack-index
        git(dir, "commit-graph", "write", "--reachable");
        const later = packs().find((pack) => pack !== covered)!; // HEAD's objects
        const blobs = [git(dir, "rev-parse", "HEAD:a"), git(dir, "rev-parse", "HEAD~1:a")];
        return { dir, covered, later, blobs }; // the blobs read by no other call
      }),
    );
    const packFolder = `${dir}/.git/objects/pack`;
    const files = [
      `${dir}/.git/index`,
      `${dir}/.git/objects/info/commit-graph`,
      `${packFolder}/multi-pack-index`,
      `${packFolder}/${covered}`,
      `${packFolder}/${later.replace(/pack$/, "idx")}`,
      `${packFolder}/${later}`,
    ];
    const listedBefore = (seconds: number) => utimesSync(packFolder, seconds, seconds);
    listedBefore(1e9);
    // `absent`: a miss, which lists the packs again within the call
    const ask = (repository: GitRepository, absent: string[] = []) => {
      expect(repository.statusSync([`${dir}/a`])).toEqual(["clean"]);
      expect(repository.logSync({ limit: 1 })).toHaveLength(1);
      const read = repository.readSync([...blobs, ...absent])?.map((object) => object && object.data.toString());
      expect(read).toEqual(["2\n", "1\n", ...absent.map(() => null)]);
    };
    for (let i = 0; i < 50; ++i) {
      const once = new GitRepository({ root: dir, env: ENV }); // let go, so the objects it read are no other's
      ask(once, ["1".repeat(40)]);
      once.dispose();
    }
    expect(mapped(files)).toEqual([0, 0, 0, 0, 0, 0]);
    const kept = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      ask(kept);
    }
    expect(mapped(files)).toEqual([1, 1, 1, 1, 1, 1]);
    // Kept packs are read as mapped, not listed again, while their folder's stamp holds: a pack replaced under its
    // name by zeros, the folder's mtime put back, still reads (pins the keep mechanism, not a git parity claim)
    const moved = `${dir}/moved.pack`;
    renameSync(`${packFolder}/${later}`, moved);
    writeFileSync(`${packFolder}/${later}`, Buffer.alloc(statSync(moved).size));
    listedBefore(1e9);
    ask(kept);
    renameSync(moved, `${packFolder}/${later}`);
    listedBefore(1e9);
    // A pack folder changed in the second before the one it is listed in may change again under that mtime (a file's
    // clock lags by a tick): its packs are not kept. Asked early in a second, so the calls end in it.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 - (Date.now() % 1000));
    listedBefore(Math.floor(Date.now() / 1000) - 0.5);
    for (let i = 0; i < 3; ++i) {
      ask(kept);
    }
    expect(mapped(files)).toEqual([1, 1, 0, 0, 0, 0]);
  });

  it("keeps the packs of an alternate with no multi-pack-index, and reads none of it once the alternates drop it", () => {
    const { other, dir, blob } = copied(
      keep(() => {
        const of = (name: string, file: string) => {
          const dir = `${madeIn(TMP_DIR)}/${name}`;
          mkdirSync(dir);
          git(dir, "init", "-q");
          writeFileSync(`${dir}/${file}`, `${file}\n`);
          git(dir, "add", file);
          git(dir, "commit", "-qm", file);
          git(dir, "repack", "-adq");
          return dir;
        };
        const [other, dir] = [of("alternate", "b"), of("alternated", "a")];
        writeFileSync(`${dir}/.git/objects/info/alternates`, `${other}/.git/objects\n`);
        return { other, dir, blob: git(other, "rev-parse", "HEAD:b") };
      }),
    );
    const alternates = `${dir}/.git/objects/info/alternates`;
    const otherPacks = `${other}/.git/objects/pack`;
    const pack = readdirSync(otherPacks).find((file) => file.endsWith(".pack"))!;
    for (const folder of [`${dir}/.git/objects/pack`, otherPacks]) {
      utimesSync(folder, 1e9, 1e9);
    }
    const read = (repository: GitRepository) =>
      repository.readSync([blob])?.map((object) => object && object.data.toString());
    const kept = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      expect(read(kept)).toEqual(["b\n"]);
    }
    expect(mapped([`${otherPacks}/${pack}`, `${otherPacks}/${pack.replace(/pack$/, "idx")}`])).toEqual([1, 1]);
    unlinkSync(alternates);
    expect(askGitSync(dir, ["cat-file", "-e", blob], { env: ENV }).code).not.toBe(0);
    expect(read(kept)).toEqual([null]);
  });
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "the objects GitRepository objects share: one store per objects folder, alternates included, in the process",
  () => {
    /** A repository with a pack, its index and multi-pack-index, and a commit-graph, the pack folder listed long ago
     *  (keepable); `ask` reads its objects, each of those files mapped where the store keeps them. */
    function objects() {
      const { dir, blob } = copied(
        shared("objects", () => {
          const dir = `${madeIn(TMP_DIR)}/objects`;
          mkdirSync(dir);
          git(dir, "init", "-q");
          writeFileSync(`${dir}/a`, "1\n");
          git(dir, "add", "a");
          git(dir, "commit", "-qm", "one");
          git(dir, "repack", "-adq");
          git(dir, "multi-pack-index", "write");
          git(dir, "commit-graph", "write", "--reachable");
          return { dir, blob: git(dir, "rev-parse", "HEAD:a") };
        }),
      );
      const packFolder = `${dir}/.git/objects/pack`;
      const pack = readdirSync(packFolder).find((file) => file.endsWith(".pack"))!; // its .idx: the midx's, not mapped
      utimesSync(packFolder, 1e9, 1e9);
      const files = [
        `${dir}/.git/objects/info/commit-graph`,
        `${packFolder}/multi-pack-index`,
        `${packFolder}/${pack}`,
      ];
      const ask = (repository: GitRepository) => {
        expect(repository.logSync({ limit: 1 })).toHaveLength(1);
        expect(repository.readSync([blob])?.map((object) => object && object.data.toString())).toEqual(["1\n"]);
      };
      return { dir, files, blob, ask, each: (count: number) => files.map(() => count) };
    }

    it("is one for two objects on one path, and goes with the last of them", () => {
      const { dir, files, ask, each } = objects();
      const first = new GitRepository({ root: dir, env: ENV });
      const second = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        ask(first);
        ask(second);
      }
      expect(mapped(files)).toEqual(each(1));
      first.dispose();
      ask(second);
      expect(mapped(files)).toEqual(each(1));
      second.dispose();
      expect(mapped(files)).toEqual(each(0));
      ask(new GitRepository({ root: dir, env: ENV })); // a store new again: a call alone keeps nothing
      expect(mapped(files)).toEqual(each(0));
    });

    it("is one for a path spelled through a link, a folder below and a linked work tree", () => {
      const { dir, files, ask, each } = objects();
      const link = `${TMP_DIR}/objects-spellings-link`;
      symlinkSync(dir, link);
      mkdirSync(`${dir}/below`);
      const tree = `${TMP_DIR}/objects-spellings-tree`;
      git(dir, "worktree", "add", "-q", "--detach", tree);
      const repositories = [dir, link, `${dir}/below`, tree].map((root) => new GitRepository({ root, env: ENV }));
      for (let i = 0; i < 3; ++i) {
        repositories.forEach(ask);
      }
      expect(mapped(files)).toEqual(each(1));
    });

    it("is emptied by clear() for every object on it", async () => {
      const { dir, files, ask, each } = objects();
      const first = new GitRepository({ root: dir, env: ENV });
      const second = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        ask(first);
        ask(second);
      }
      first.clear();
      expect(mapped(files)).toEqual(each(0));
      for (let i = 0; i < 3; ++i) {
        ask(second);
      }
      expect(mapped(files)).toEqual(each(1));
      // A call of the other asked across clear() answers, and keeps nothing for any after
      ask(first);
      const pending = second.log({ limit: 1 });
      first.clear();
      expect(await pending).toHaveLength(1);
      expect(mapped(files)).toEqual(each(0));
    });

    it("is one for a worker thread and the main thread, and outlives the worker", async () => {
      const { dir, files, blob, ask, each } = objects();
      const main = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        ask(main);
      }
      const workerData = { mode: "git-objects", root: dir, env: ENV, blob };
      const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
      onTestFinished(() => void worker.terminate());
      expect(await once(worker, "message")).toEqual([["1\n"]]);
      expect(mapped(files)).toEqual(each(1));
      expect(await worker.terminate()).toBe(1);
      ask(main);
      expect(mapped(files)).toEqual(each(1));
    });
  },
);

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "the work tree GitRepository objects share: one index and ignore records per work tree, in the process",
  () => {
    /** A work tree whose index is kept once read unchanged twice; `ask` reads it and its ignore rules, the index mapped
     *  where its work tree keeps it. */
    function tree() {
      const dir = copied(
        shared("tree", () => {
          const dir = `${madeIn(TMP_DIR)}/tree`;
          mkdirSync(`${dir}/sub`, { recursive: true });
          git(dir, "init", "-q");
          writeFileSync(`${dir}/a`, "1\n");
          writeFileSync(`${dir}/sub/.gitignore`, "*.log\n");
          git(dir, "add", ".");
          git(dir, "commit", "-qm", "one");
          return dir;
        }),
      );
      const index = `${dir}/.git/index`;
      const ask = (repository: GitRepository) => {
        expect(repository.statusSync([`${dir}/a`])).toEqual(["clean"]);
        expect(repository.isIgnoredSync([`${dir}/sub/x.log`, `${dir}/sub/x.txt`])).toEqual([true, false]);
      };
      return { dir, index, ask };
    }

    it("is one for two objects on one path, and goes with the last of them", () => {
      const { dir, index, ask } = tree();
      const first = new GitRepository({ root: dir, env: ENV });
      const second = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        ask(first);
        ask(second);
      }
      expect(mapped([index])).toEqual([1]);
      first.dispose();
      ask(second);
      expect(mapped([index])).toEqual([1]);
      second.dispose();
      expect(mapped([index])).toEqual([0]);
    });

    it("is one for a path spelled through a link, a folder below and another HOME; a linked work tree's is its own", () => {
      const { dir, index, ask } = tree();
      const link = `${TMP_DIR}/work-spellings-link`;
      symlinkSync(dir, link);
      const linked = `${TMP_DIR}/work-spellings-tree`;
      git(dir, "worktree", "add", "-q", "--detach", linked);
      const roots = [
        { root: dir, env: ENV },
        { root: link, env: ENV },
        { root: `${dir}/sub`, env: ENV },
        { root: dir, env: { ...ENV, HOME: `${dir}/sub` } },
      ];
      const repositories = roots.map((options) => new GitRepository(options));
      const other = new GitRepository({ root: linked, env: ENV });
      const linkedIndex = `${dir}/.git/worktrees/work-spellings-tree/index`;
      for (let i = 0; i < 3; ++i) {
        repositories.forEach(ask);
        expect(other.statusSync([`${linked}/a`])).toEqual(["clean"]);
      }
      expect(mapped([index, linkedIndex])).toEqual([1, 1]);
    });

    it("is emptied by clear() for every object on it", () => {
      const { dir, index, ask } = tree();
      const first = new GitRepository({ root: dir, env: ENV });
      const second = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        ask(first);
        ask(second);
      }
      first.clear();
      expect(mapped([index])).toEqual([0]);
      for (let i = 0; i < 3; ++i) {
        ask(second);
      }
      expect(mapped([index])).toEqual([1]);
    });

    it("is one for a worker thread and the main thread, and outlives the worker", async () => {
      const { dir, index, ask } = tree();
      const main = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        ask(main);
      }
      const workerData = { mode: "git-work-tree", root: dir, env: ENV };
      const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
      onTestFinished(() => void worker.terminate());
      expect(await once(worker, "message")).toEqual([[["clean"], [true, false]]]);
      expect(mapped([index])).toEqual([1]);
      expect(await worker.terminate()).toBe(1);
      ask(main);
      expect(mapped([index])).toEqual([1]);
    });

    /** A work tree whose index holds a NUL in a name, its checksum written again: one git fails on. */
    function damaged(): string {
      const dir = tree().dir;
      const path = `${dir}/.git/index`;
      const bytes = readFileSync(path);
      bytes[bytes.indexOf("sub/.gitignore") + 2] = 0;
      const body = bytes.subarray(0, -20);
      writeFileSync(path, Buffer.concat([body, createHash("sha1").update(body).digest()]));
      return dir;
    }
    /** The path the damage `call` throws names. */
    const damagedPath = (call: () => unknown) => {
      try {
        call();
      } catch (error) {
        if (error instanceof GitRepositoryDamagedError) {
          return error.path;
        }
        throw error;
      }
      return undefined;
    };

    it("names a damaged index as the call asked it, though another object, or another name, kept it", () => {
      const dir = damaged();
      const real = new GitRepository({ root: dir, env: ENV });
      for (let i = 0; i < 3; ++i) {
        expect(damagedPath(() => real.trackedSync())).toBe(`${dir}/.git/index`);
      }
      const link = `${dir}-link`;
      symlinkSync(dir, link);
      const linked = new GitRepository({ root: link, env: { ...ENV, GIT_DIR: `${link}/.git`, GIT_WORK_TREE: link } });
      expect(damagedPath(() => linked.trackedSync())).toBe(`${link}/.git/index`);
      // An index named in place of the work tree's own, kept by this object under another name of the same file
      const named = `${dir}-named`;
      mkdirSync(named);
      copyFileSync(`${dir}/.git/index`, `${named}/idx`);
      linkSync(`${named}/idx`, `${named}/idx2`);
      for (let i = 0; i < 3; ++i) {
        expect(damagedPath(() => real.trackedSync({ indexFile: `${named}/idx` }))).toBe(`${named}/idx`);
      }
      expect(damagedPath(() => real.trackedSync({ indexFile: `${named}/idx2` }))).toBe(`${named}/idx2`);
    });

    it("answers by the work tree the link asked names now: turned to another, or to its tree moved", () => {
      const named = (rule: string) => {
        const dir = tree().dir;
        writeFileSync(`${dir}/sub/.gitignore`, rule);
        return dir;
      };
      const one = named("*.log\n");
      const two = named("*.txt\n");
      const link = `${TMP_DIR}/work-turned-link`;
      symlinkSync(one, link, "junction");
      const repository = new GitRepository({ root: link, env: ENV });
      const ignored = () => repository.isIgnoredSync([`${link}/sub/x.log`, `${link}/sub/x.txt`]);
      for (let i = 0; i < 3; ++i) {
        expect(ignored()).toEqual([true, false]);
      }
      rmSync(link);
      symlinkSync(two, link, "junction");
      expect(ignored()).toEqual([false, true]);
      // The tree moved, its link following it, another tree made where it was
      renameSync(two, `${two}-moved`);
      rmSync(link);
      symlinkSync(`${two}-moved`, link, "junction");
      renameSync(named("*.log\n"), two);
      expect(ignored()).toEqual([false, true]);
    });

    it("has each revalidating object read an edit of a .gitignore the other read, one kept as read at clear()", () => {
      const dir = tree().dir;
      const first = new GitRepository({ root: dir, env: ENV });
      const second = new GitRepository({ root: dir, env: ENV });
      // Asked from a folder below the top: a state of its own on the same work tree
      const kept = new GitRepository({ root: `${dir}/sub`, env: ENV, revalidate: false });
      const ignored = (repository: GitRepository) => repository.isIgnoredSync([`${dir}/sub/x.log`, `${dir}/sub/x.txt`]);
      for (let i = 0; i < 3; ++i) {
        for (const repository of [first, second, kept]) {
          expect(ignored(repository)).toEqual([true, false]);
        }
      }
      writeFileSync(`${dir}/sub/.gitignore`, "*.txt\n");
      expect(ignored(first)).toEqual([false, true]);
      expect(ignored(second)).toEqual([false, true]);
      expect(ignored(kept), "as read").toEqual([true, false]);
      first.clear(); // forgets for every object on the work tree
      expect(ignored(kept), "at another's clear()").toEqual([false, true]);
    });
  },
);

describe("GitRepository objects on one path and environment: one state in the process", () => {
  const value = (repository: GitRepository, key = "x.a") =>
    repository.configSync()?.find(([name]) => name === key)?.[1];

  it("answers a revalidate:false object by one state of a .gitignore in each folder below it, once another read it", () => {
    const dir = repo();
    put(`${dir}/sub/.gitignore`, "*.one\n");
    put(`${dir}/sub/deep/f`, "f");
    const kept = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const fresh = new GitRepository({ root: dir, env: ENV });
    const asked = ["sub/deep/x.one", "sub/deep/x.two", "sub/x.one", "sub/x.two"].map((name) => `${dir}/${name}`);
    expect(kept.isIgnoredSync(asked)).toEqual([true, false, true, false]);
    put(`${dir}/sub/.gitignore`, "*.two\n");
    expect(fresh.isIgnoredSync([`${dir}/sub/x.one`])).toEqual([false]);
    expect(kept.isIgnoredSync(asked)).toEqual([false, true, false, true]);
  });

  it("answers a revalidate:false object with what a revalidating one on its path read since", () => {
    const dir = repo();
    const kept = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const fresh = new GitRepository({ root: dir, env: ENV });
    expect([value(kept), kept.isIgnoredSync([`${dir}/x.log`])]).toEqual([undefined, [false]]);
    git(dir, "config", "x.a", "1");
    put(`${dir}/.gitignore`, "*.log\n");
    expect([value(kept), kept.isIgnoredSync([`${dir}/x.log`])], "as read").toEqual([undefined, [false]]);
    expect([value(fresh), fresh.isIgnoredSync([`${dir}/x.log`])]).toEqual(["1", [true]]);
    expect([value(kept), kept.isIgnoredSync([`${dir}/x.log`])], "as the other read since").toEqual(["1", [true]]);
  });

  type Ask = (repository: GitRepository, dir: string) => unknown;
  const ignored: Ask = (repository, dir) => repository.isIgnoredSync([`${dir}/sub/x.one`]);
  const listed: Ask = (repository) => repository.untrackedSync()?.toString().split("\0").includes("sub/x.one");
  const config: Ask = (repository) => value(repository);
  const top: Ask = (repository) => repository.infoSync() !== null;
  const rule = "sub/.gitignore";
  it.each<[what: string, before: (dir: string) => void, change: (dir: string) => void, Ask, was: unknown, is: unknown]>(
    [
      ["a .gitignore made", () => {}, (dir) => put(`${dir}/${rule}`, "*.one\n"), ignored, [false], [true]],
      [
        "one edited",
        (dir) => put(`${dir}/${rule}`, "*.one\n"),
        (dir) => put(`${dir}/${rule}`, "*.other\n"),
        ignored,
        [true],
        [false],
      ],
      [
        "one removed",
        (dir) => put(`${dir}/${rule}`, "*.one\n"),
        (dir) => rmSync(`${dir}/${rule}`),
        ignored,
        [true],
        [false],
      ],
      ["one made in a folder a walk listed", () => {}, (dir) => put(`${dir}/${rule}`, "*.one\n"), listed, true, false],
      ["the config", () => {}, (dir) => git(dir, "config", "x.a", "1"), config, undefined, "1"],
      ["the repository gone", () => {}, (dir) => renameSync(`${dir}/.git`, `${dir}/was`), top, true, false],
    ],
  )(
    "answers a new revalidate:false object by the disk as it is made, an older one holding what they share: %s",
    (_, before, change, ask, was, is) => {
      const dir = repo();
      put(`${dir}/sub/x.one`, "f");
      put(`${dir}/sub/tracked`, "f");
      git(dir, "add", "sub/tracked");
      before(dir);
      const older = new GitRepository({ root: dir, env: ENV, revalidate: false });
      expect(ask(older, dir)).toEqual(was);
      change(dir);
      expect(ask(older, dir), "as read").toEqual(was);
      const newer = new GitRepository({ root: dir, env: ENV, revalidate: false });
      expect(ask(newer, dir), "a new one").toEqual(is);
      expect(ask(older, dir), "never older than another's").toEqual(is);
    },
  );

  it("reads an index changed since at each call, a new revalidate:false object and an older one", () => {
    const dir = repo();
    const older = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const tracks = (repository: GitRepository) => repository.trackedSync()?.toString().split("\0").includes("new");
    expect(tracks(older)).toBe(false);
    put(`${dir}/new`, "f");
    git(dir, "add", "new");
    const newer = new GitRepository({ root: dir, env: ENV, revalidate: false });
    expect([tracks(newer), tracks(older)]).toEqual([true, true]);
  });

  it("finds at clear() of one object the git on PATH again, though another object holds the state", () => {
    const dir = repo();
    const bin = `${dir}-bin`;
    const env = {
      ...Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== "GIT_CONFIG_NOSYSTEM")),
      PATH: `${bin}:/usr/bin:/bin`,
    };
    const first = new GitRepository({ root: dir, env });
    const other = new GitRepository({ root: dir, env });
    expect([first.configSync(), other.configSync()].map((entries) => entries !== null)).toEqual([true, true]);
    // A script in its place: its system files may lie elsewhere, so the whole config has no answer
    put(`${bin}/git`, '#!/bin/sh\nset -e\nexec /usr/bin/git "$@"\n');
    chmodSync(`${bin}/git`, 0o755);
    first.clear();
    expect([first.configSync(), other.configSync()]).toEqual([null, null]);
  });

  it("has no answer that the system's config may change where the git on PATH does not tell where that is", () => {
    const dir = repo();
    // git scores a text's CRLF as LF, another content's as it is
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\r\n`).join("");
    put(`${dir}/.gitattributes`, "*.x diff=one\n*.y filter=two\n");
    put(`${dir}/a.x`, lines);
    put(`${dir}/f.y`, "one\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "a");
    git(dir, "mv", "a.x", "b.x");
    put(`${dir}/b.x`, `${lines}more\n`);
    git(dir, "commit", "-q", "-a", "-m", "b");
    const branch = git(dir, "symbolic-ref", "--short", "HEAD");
    git(dir, "config", `branch.${branch}.remote`, ".");
    git(dir, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
    put(`${dir}/f.y`, "two\n");
    const bin = `${dir}-bin`;
    put(`${bin}/git`, '#!/bin/sh\nset -e\nexec /usr/bin/git "$@"\n');
    chmodSync(`${bin}/git`, 0o755);
    const answers = (system: Env) => {
      const env = { ...ENV, GIT_CONFIG_NOSYSTEM: undefined, PATH: `${bin}:/usr/bin:/bin`, ...system };
      const repository = new GitRepository({ root: dir, env });
      return {
        shortId: repository.shortIdSync("HEAD"),
        upstream: repository.resolveSync(["@{upstream}"]),
        renamed: repository.diffSync({ from: "HEAD~", to: "HEAD", renames: true })?.includes("b.x") ?? null,
        filtered: repository.statusSync([`${dir}/f.y`]),
      };
    };
    expect(answers({ GIT_CONFIG_NOSYSTEM: "1" })).toEqual({
      shortId: git(dir, "rev-parse", "--short", "HEAD"),
      upstream: [git(dir, "rev-parse", "HEAD")],
      renamed: true,
      filtered: ["modified"],
    });
    expect(answers({})).toEqual({ shortId: null, upstream: [undefined], renamed: null, filtered: ["unknown"] });
    // But for what a length asked, or a core.abbrev read after the system's, decides
    const short = () => {
      const env = { ...ENV, GIT_CONFIG_NOSYSTEM: undefined, PATH: `${bin}:/usr/bin:/bin` };
      const repository = new GitRepository({ root: dir, env });
      return [repository.shortIdSync("HEAD", { length: 9 }), repository.shortIdSync("HEAD")];
    };
    const asked = git(dir, "rev-parse", "--short=9", "HEAD");
    expect(short()).toEqual([asked, null]);
    git(dir, "config", "core.abbrev", "11");
    expect(short()).toEqual([asked, git(dir, "rev-parse", "--short", "HEAD")]);
  });

  it("forgets at clear() of one object for every object on its path and environment, revalidate:false ones too", () => {
    const dir = repo();
    const kept = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const other = new GitRepository({ root: dir, env: ENV, revalidate: false });
    expect([value(kept), value(other)]).toEqual([undefined, undefined]);
    git(dir, "config", "x.a", "1");
    other.clear();
    expect([value(kept), value(other)]).toEqual(["1", "1"]);
  });

  it("keeps for the other object what one let go at dispose(), and reads again once all let go", () => {
    const dir = repo();
    const kept = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const other = new GitRepository({ root: dir, env: ENV, revalidate: false });
    expect([value(kept), value(other)]).toEqual([undefined, undefined]);
    git(dir, "config", "x.a", "1");
    other.dispose();
    expect(value(kept), "kept as read").toBeUndefined();
    kept.dispose();
    expect(value(new GitRepository({ root: dir, env: ENV, revalidate: false })), "read again").toBe("1");
  });

  it("answers by each environment for objects on one path in two", () => {
    const dir = repo();
    put(`${dir}-global`, "[x]\n\tb = 1\n");
    const plain = new GitRepository({ root: dir, env: ENV, revalidate: false });
    const global = new GitRepository({
      root: dir,
      env: { ...ENV, GIT_CONFIG_GLOBAL: `${dir}-global` },
      revalidate: false,
    });
    expect([value(plain, "x.b"), value(global, "x.b"), value(plain, "x.b")]).toEqual([undefined, "1", undefined]);
  });

  it("is one for a worker thread and the main thread, and outlives the worker", async () => {
    const dir = repo();
    const kept = new GitRepository({ root: dir, env: ENV, revalidate: false });
    expect(value(kept)).toBeUndefined();
    git(dir, "config", "x.a", "1");
    const workerData = { mode: "git-config", root: dir, env: ENV, key: "x.a" };
    const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
    onTestFinished(() => void worker.terminate());
    expect(await once(worker, "message"), "the worker's, revalidating").toEqual(["1"]);
    expect(value(kept), "as the worker read since").toBe("1");
    expect(await worker.terminate()).toBe(1);
    git(dir, "config", "x.a", "2");
    expect([value(kept), kept.infoSync()?.top]).toEqual(["1", dir]);
  });
});

describe("GitRepository.dispose", () => {
  const DISPOSED = /^GitRepository is disposed$/;

  it("lets go once, again doing nothing, and every call after throws, an async one rejecting", async () => {
    const dir = repo();
    const repository = new GitRepository({ root: dir, env: ENV });
    expect(repository.statusSync([`${dir}/f.txt`])).toEqual(["modified"]);
    repository.dispose();
    repository.dispose();
    repository[Symbol.dispose]();
    expect(() => repository.statusSync([`${dir}/f.txt`])).toThrow(DISPOSED);
    expect(() => repository.infoSync()).toThrow(DISPOSED);
    expect(() => repository.isIgnoredSync([`${dir}/x`])).toThrow(DISPOSED);
    expect(() => repository.logSync()).toThrow(DISPOSED);
    expect(() => repository.clear()).toThrow(DISPOSED);
    await expect(repository.status([`${dir}/f.txt`])).rejects.toThrow(DISPOSED);
    await expect(repository.refs(["HEAD"])).rejects.toThrow(DISPOSED);
    await expect(repository.read(["HEAD"])).rejects.toThrow(DISPOSED);
    expect(() => repository.diffSync({ from: "" })).toThrow(DISPOSED);
    await expect(repository.diff({ from: "" })).rejects.toThrow(DISPOSED);
  });

  it("ends a call under way with its answer", async () => {
    const dir = repo();
    const repository = new GitRepository({ root: dir, env: ENV });
    const status = repository.status([`${dir}/f.txt`]);
    const tracked = repository.tracked();
    repository.dispose();
    expect(await status).toEqual(["modified"]);
    expect(await tracked).toEqual(new GitRepository({ root: dir, env: ENV }).trackedSync());
  });
});

describe("GitRepository: the memory it tells the GC of", () => {
  // What V8 was told, read with the garbage collected and its deferred finalizers run, so a Buffer swept between two
  // readings moves neither; the process total, as only it shows a report made after dispose() or by the finalizer.
  setFlagsFromString("--expose-gc");
  const collect: () => void = runInNewContext("gc");
  const external = async (): Promise<number> => {
    for (let i = 0; i < 3; ++i) {
      collect();
      await pause(1);
    }
    return binding.externalMemoryForTests();
  };
  /** Readings that are the same but for what the test itself still holds. */
  const SLACK = 16 * 1024;
  const near = (value: number, expected: number, what: string) =>
    expect(Math.abs(value - expected), `${what}: ${value} against ${expected}`).toBeLessThanOrEqual(SLACK);

  /** What `ask` makes the repository keep, told when kept (at least `least` bytes) and all given back at clear() and
   *  dispose(). */
  async function told(dir: string, ask: (repository: GitRepository) => unknown, least: number): Promise<void> {
    const repository = new GitRepository({ root: dir, env: ENV });
    const before = await external();
    for (let i = 0; i < 3; ++i) {
      ask(repository); // kept once read the same twice
    }
    const kept = await external();
    expect(kept - before, "told when kept").toBeGreaterThanOrEqual(least);
    repository.clear();
    near(await external(), before, "given back at clear()");
    for (let i = 0; i < 3; ++i) {
      ask(repository);
    }
    near(await external(), kept, "told again after clear()");
    repository.dispose();
    near(await external(), before, "given back at dispose()");
  }

  /** The patterns in each folder of ignoring(): many, as a file for each costs more than a line. */
  const PATTERNS = 400;

  /** A copy of a repository with 10 folders, each with a .gitignore of its own patterns; their names. */
  const ignoring = () =>
    copied(
      shared("ignoring", () => {
        const dir = repo();
        const folders = Array.from({ length: 10 }, (_, i) => `ignoring-${i}`);
        for (const folder of folders) {
          const patterns = Array.from({ length: PATTERNS }, (_, i) => `*.${folder}-${i}\n`);
          put(`${dir}/${folder}/.gitignore`, patterns.join(""));
        }
        git(dir, "add", ".");
        git(dir, "commit", "-qm", "ignoring");
        return { dir, folders };
      }),
    );

  /** Folders whose records are more than SLACK. */
  const FOLDERS = 400;

  /** A path in each of them. */
  const folderPaths = (dir: string) => Array.from({ length: FOLDERS }, (_, i) => `${dir}/d${i}/x.log`);

  describe("of many folders", () => {
    let dir: string;
    let paths: string[];

    // Each row lets go of what it had kept
    beforeAll(() => {
      dir = repo();
      paths = folderPaths(dir);
      for (let i = 0; i < FOLDERS; ++i) {
        put(`${dir}/d${i}/.gitignore`, "*.log\n");
      }
    });

    it("tells of the ignore rules it keeps of each folder", async () => {
      // A folder's record holds its path's name at least
      await told(dir, (repository) => repository.isIgnoredSync(paths), paths.length * `${dir}/d0`.length);
    });

    it("gives back what a call under way across dispose() read, once, as it ends", async () => {
      const repository = new GitRepository({ root: dir, env: ENV });
      const before = await external();
      const pending = repository.isIgnored(paths);
      repository.dispose();
      expect(await pending).toEqual(paths.map(() => true));
      near(await external(), before, "after the call");
    });

    it("gives back at dispose() at once, and once only when the finalizer then lets go", async () => {
      const before = await external();
      (() => {
        const repository = new GitRepository({ root: dir, env: ENV });
        repository.isIgnoredSync(paths);
        repository.dispose();
        near(binding.externalMemoryForTests(), before, "at dispose(), the object still held");
      })();
      near(await external(), before, "after both");
    });

    it.each([
      ["status", (repository: GitRepository, dir: string) => repository.statusSync([`${dir}/f.txt`]), 20_000 * 24],
      ["isIgnored", (repository: GitRepository, dir: string) => repository.isIgnoredSync(folderPaths(dir)), SLACK + 1],
    ] as const)("keeps what a %s() under way across dispose() holds told until it ends", async (name, keep, least) => {
      const blob = git(dir, "hash-object", "-w", "f.txt");
      const input = Array.from({ length: 20_000 }, (_, i) => `100644 ${blob}\tmany/${i}\n`).join("");
      runGit(dir, ["update-index", "--index-info"], { env: ENV, input });
      const repository = new GitRepository({ root: dir, env: ENV });
      const before = await external();
      for (let i = 0; i < 3; ++i) {
        keep(repository, dir);
      }
      const kept = binding.externalMemoryForTests();
      expect(kept - before, "told when kept").toBeGreaterThanOrEqual(least);
      const call = name === "status" ? repository.status([`${dir}/f.txt`]) : repository.isIgnored(folderPaths(dir));
      repository.dispose();
      near(binding.externalMemoryForTests(), kept, "held by the call right after dispose()");
      await call;
      near(binding.externalMemoryForTests(), before, "given back as the call ends");
    });
  });

  it("tells of the index's parse it keeps", async () => {
    const dir = repo();
    const blob = git(dir, "hash-object", "-w", "f.txt");
    const COUNT = 20_000;
    const lines = Array.from({ length: COUNT }, (_, i) => `100644 ${blob}\tmany/${i}\n`).join("");
    runGit(dir, ["update-index", "--index-info"], { env: ENV, input: lines });
    // An entry's record holds a pointer to its name, another to its id and their sizes: 24 bytes at least
    await told(dir, (repository) => repository.statusSync([`${dir}/f.txt`]), COUNT * 24);
  });

  const COUNT = 2_000;
  /** A config of COUNT entries whose values are 100 `letter`s. */
  const configOf = (dir: string, letter: string) =>
    `[core]\nrepositoryformatversion = 0\n[many]\n${Array.from({ length: COUNT }, (_, i) => `k${i} = ${letter.repeat(100)}\n`).join("")}`;

  it("tells of the config it keeps", async () => {
    const dir = repo();
    put(`${dir}/.git/config`, configOf(dir, "v"));
    await told(dir, (repository) => repository.configSync(), COUNT * 100);
  });

  it("tells once of the settings two objects on one path and environment keep, gives them back with the last", async () => {
    const dir = repo();
    put(`${dir}/.git/config`, configOf(dir, "v"));
    const before = await external();
    const first = new GitRepository({ root: dir, env: ENV });
    first.configSync();
    const one = await external();
    expect(one - before, "told when kept").toBeGreaterThanOrEqual(COUNT * 100);
    const second = new GitRepository({ root: dir, env: ENV });
    second.configSync();
    near(await external(), one, "the second's");
    first.dispose();
    near(await external(), one, "the other holds them");
    second.dispose();
    near(await external(), before, "given back with the last");
  });

  it("is told of the settings once in a worker thread, though two objects there and the main thread hold them", async () => {
    const dir = repo();
    put(`${dir}/.git/config`, configOf(dir, "v"));
    const before = await external();
    const main = new GitRepository({ root: dir, env: ENV });
    main.configSync();
    const told = (await external()) - before;
    expect(told, "told when kept").toBeGreaterThanOrEqual(COUNT * 100);
    const node = Object.keys(createRequire(import.meta.url).cache).find((id) => basename(id) === "fast_fs_hash.node");
    const workerData = { mode: "git-told-config", root: dir, env: ENV, node };
    const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
    onTestFinished(() => void worker.terminate());
    const [inWorker] = await once(worker, "message");
    near(inWorker, told, "told once by the worker's two objects");
    expect(await worker.terminate()).toBe(1);
    near((await external()) - before, told, "the main thread's, past the worker's exit");
    main.dispose();
  });

  it("tells of one copy of a config read again as it is rewritten", async () => {
    const dir = repo();
    put(`${dir}/.git/config`, configOf(dir, "v"));
    const repository = new GitRepository({ root: dir, env: ENV });
    const before = await external();
    repository.configSync();
    const one = await external();
    expect(one - before, "one copy").toBeGreaterThanOrEqual(COUNT * 100);
    for (let i = 1; i <= 4; ++i) {
      put(`${dir}/.git/config`, configOf(dir, "vw"[i % 2]!));
      utimesSync(`${dir}/.git/config`, 1e9 + i, 1e9 + i);
      expect(repository.configSync()?.at(-1)?.[1], `read again ${i}`).toBe("vw"[i % 2]!.repeat(100));
      near(await external(), one, `one copy after rewrite ${i}`);
    }
    repository.dispose();
    near(await external(), before, "given back at dispose()");
  });

  /** The commits of the branch many in a repository's one pack, `walk`ed: what its objects store keeps of them. */
  const COMMITS = 3_000;
  const many = () =>
    copied(
      shared("many", () => {
        const dir = repo();
        const commits = Array.from(
          { length: COMMITS },
          (_, i) => `commit refs/heads/many\ncommitter a <a@b.c> ${1e9 + i} +0000\ndata 0\n\n`,
        );
        runGit(dir, ["fast-import", "--quiet"], { env: ENV, input: commits.join("") });
        git(dir, "repack", "-adq");
        utimesSync(`${dir}/.git/objects/pack`, 1e9, 1e9); // listed long after: keepable
        return dir;
      }),
    );
  const walk = (repository: GitRepository) => expect(repository.logSync({ from: "many" })).toHaveLength(COMMITS);

  it("tells of the objects two objects on one path share once, and gives them back with the last", async () => {
    const dir = many();
    const before = await external();
    const first = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      walk(first);
    }
    const one = await external();
    // A commit's record holds its id and its parent's place: 24 bytes at least
    expect(one - before, "told when kept").toBeGreaterThanOrEqual(COMMITS * 24);
    const second = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      walk(second);
    }
    near(await external(), one, "told once for both");
    first.dispose();
    near(await external(), one, "held by the second");
    second.dispose();
    near(await external(), before, "given back with the last");
  });

  it("tells of the index and ignore records two objects on one work tree share once, gives them back with the last", async () => {
    const { dir, folders } = ignoring();
    const ask = (repository: GitRepository) => {
      expect(repository.isIgnoredSync(folders.map((folder) => `${dir}/${folder}/x.${folder}-3`))).toEqual(
        folders.map(() => true),
      );
      expect(repository.statusSync([`${dir}/${folders[0]}/.gitignore`])).toEqual(["clean"]);
    };
    const before = await external();
    const first = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      ask(first);
    }
    const one = await external();
    // A folder's record holds its patterns: an IgnorePattern each at least
    expect(one - before, "told when kept").toBeGreaterThanOrEqual(folders.length * PATTERNS * 32);
    const second = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      ask(second);
    }
    const two = await external();
    // Each object's own: its folders' frames and keys, a fraction of the records they share
    expect(two - one, "the second's own").toBeLessThan((one - before) / 2);
    first.dispose();
    second.dispose();
    near(await external(), before, "given back with the last");
  });

  it("tells once the ignore records git diff of a work tree elsewhere reads where isIgnored() read them", async () => {
    const { dir, folders } = ignoring();
    for (const folder of folders) {
      put(`${dir}/${folder}/new`, "x");
    }
    // Asked from its git directory, with a HOME that git reads again from the top: diff reads the top's settings apart
    const gitDir = `${dir}-git`;
    renameSync(`${dir}/.git`, gitDir);
    git(gitDir, "config", "core.worktree", dir);
    mkdirSync(`${gitDir}/h`);
    const added = folders
      .map((folder) => `${folder}/new\0`)
      .sort()
      .join("");
    const before = await external();
    const repository = new GitRepository({ root: gitDir, env: { ...ENV, HOME: "h" } });
    for (let i = 0; i < 3; ++i) {
      expect(repository.isIgnoredSync(folders.map((folder) => `${dir}/${folder}/x.${folder}-3`))).toEqual(
        folders.map(() => true),
      );
    }
    const ignored = await external();
    expect(ignored - before, "told when kept").toBeGreaterThanOrEqual(folders.length * PATTERNS * 32);
    for (let i = 0; i < 3; ++i) {
      expect(repository.diffSync({ untracked: true, format: "name-only" })?.toString()).toBe(added);
    }
    // The diff's own frames and keys, a fraction of the records it takes from the work tree
    expect((await external()) - ignored, "the diff's own").toBeLessThan((ignored - before) / 2);
    repository.dispose();
    near(await external(), before, "given back");
  });

  it("gives back at clear() of one of two objects their work tree's index at once, its ignore rules as the other lets them go", async () => {
    const { dir, folders } = ignoring();
    const blob = git(dir, "hash-object", "-w", "f.txt");
    const input = Array.from({ length: 2_000 }, (_, i) => `100644 ${blob}\tmany/${i}\n`).join("");
    runGit(dir, ["update-index", "--index-info"], { env: ENV, input });
    const ignored = (repository: GitRepository) =>
      expect(repository.isIgnoredSync(folders.map((folder) => `${dir}/${folder}/x.${folder}-3`))).toEqual(
        folders.map(() => true),
      );
    const ask = (repository: GitRepository) => {
      ignored(repository);
      expect(repository.statusSync([`${dir}/${folders[0]}/.gitignore`])).toEqual(["clean"]);
    };
    const before = await external();
    const first = new GitRepository({ root: dir, env: ENV });
    // Asked from a folder below the top: a state of its own on the same work tree
    const idle = new GitRepository({ root: `${dir}/${folders[0]}`, env: ENV });
    // Settings read within a tick of the config's change are read again by the next call, which holds the records it
    // asked for alone: asked until each object answers from what it keeps
    await vi.waitFor(
      () => {
        ask(first);
        ask(idle);
        const reads = binding.gitReadsForTests();
        ignored(first);
        ignored(idle);
        expect(binding.gitReadsForTests(), "read again").toBe(reads);
      },
      { timeout: 10_000, interval: 5 },
    );
    const kept = await external();
    first.clear();
    const cleared = await external();
    // An entry of the index parse holds its name's place, its id's and its stat: 30 bytes at least
    expect(kept - cleared, "the index parse given back at once").toBeGreaterThanOrEqual(2_000 * 30);
    // A folder's record holds its patterns: an IgnorePattern each at least, the idle object holding each
    expect(cleared - before, "the records the idle object holds").toBeGreaterThanOrEqual(
      folders.length * PATTERNS * 32,
    );
    ask(idle); // forgets them, reads a fresh set: one set of records, and the work tree's keys of them again
    expect((await external()) - cleared, "one set, not two").toBeLessThan(folders.length * PATTERNS * 32);
    idle.dispose();
    near(await external(), before, "given back as it lets them go");
  });

  it("gives back at clear() at once the ignore rules no other object holds, though another reads the work tree", async () => {
    const { dir, folders } = ignoring();
    const before = await external();
    const status = new GitRepository({ root: dir, env: ENV }); // reads the work tree, none of its ignore rules
    const ask = () => expect(status.statusSync([`${dir}/${folders[0]}/.gitignore`])).toEqual(["clean"]);
    ask();
    const own = await external();
    const other = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      expect(other.isIgnoredSync(folders.map((folder) => `${dir}/${folder}/x.${folder}-3`))).toEqual(
        folders.map(() => true),
      );
    }
    expect((await external()) - own, "told when kept").toBeGreaterThanOrEqual(folders.length * PATTERNS * 32);
    other.clear();
    near(await external(), own, "given back at once");
    ask();
    near(await external(), own, "as the other's next call leaves it");
    expect(own - before, "the other's own").toBeGreaterThanOrEqual(0);
  });

  it("gives back at clear() of one of two objects the objects they share, at once", async () => {
    const dir = many();
    const before = await external();
    const first = new GitRepository({ root: dir, env: ENV });
    const second = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      walk(first);
      walk(second);
    }
    expect((await external()) - before, "told when kept").toBeGreaterThanOrEqual(COMMITS * 24);
    first.clear();
    near(await external(), before, "given back at clear()");
  });

  it("gives back the objects of a store it reads no more, as its alternates change", async () => {
    const dir = many();
    const other = repo();
    const before = await external();
    const repository = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      walk(repository);
    }
    expect((await external()) - before, "told when kept").toBeGreaterThanOrEqual(COMMITS * 24);
    put(`${dir}/.git/objects/info/alternates`, `${other}/.git/objects\n`);
    walk(repository); // another store, of which one call alone keeps nothing
    near(await external(), before, "the store read before given back");
  });

  it("is told of once in a worker thread too, though the main thread kept it", async () => {
    const dir = many();
    const before = await external();
    const main = new GitRepository({ root: dir, env: ENV });
    for (let i = 0; i < 3; ++i) {
      walk(main);
    }
    const told = (await external()) - before;
    expect(told, "told when kept").toBeGreaterThanOrEqual(COMMITS * 24);
    // The addon this thread loaded, a Debug build too
    const node = Object.keys(createRequire(import.meta.url).cache).find((id) => basename(id) === "fast_fs_hash.node");
    expect(node, "the addon this thread loaded").toMatch(/[/\\]fast_fs_hash\.node$/);
    const workerData = { mode: "git-told", root: dir, env: ENV, from: "many", node };
    const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
    onTestFinished(() => void worker.terminate());
    const [[walked, inWorker]] = await once(worker, "message");
    expect(walked).toBe(COMMITS);
    near(inWorker, told, "told by the worker's one call, of what the main thread kept"); // alone, a call keeps none
  });
});
