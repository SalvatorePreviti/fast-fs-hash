import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";

import { GitRepository, type GitConfigEntry } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";
import { gitIs } from "./_git-version";
import { runGit } from "./_run-git";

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

/** Asked below the top, itself the first. */
const NAMES = ["", "d", "d/x", "d/y.log", "d/new", "f", "gone", "new", "z.log", "none", ".gitattributes"];

const pathsIn = (top: string): string[] => NAMES.map((name) => (name === "" ? top : `${top}/${name}`));

/** Changes the files of {@link FILES} at `top`: one is another, one gone, two new and one ignored. */
function alter(top: string): void {
  cases.puts(top, { "d/x": "changed\n", "d/new": "", new: "", "z.log": "" });
  rmSync(`${top}/gone`);
}

interface Split {
  readonly dir: string;
  readonly git: string;
  readonly top: string;
}

/** A repository whose files are in `top`, beside the folder of its `.git`, as no config says yet. */
function split(): Split {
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

/** {@link split}, which every row only reads or copies. */
const splitOnce = (): Split => cases.shared("split", split);

/** What `change` makes of {@link split}, its `core.worktree` naming `top`. */
const splitTo = (change: (made: Split) => void = () => {}): Split =>
  cases.kept(() => {
    const made = split();
    cases.git(made.git, "config", "core.worktree", made.top);
    change(made);
    return made;
  });

/** Expects of each method on the work tree `top` what git says, started in `root`; gives what git status prints. */
async function expectTree(root: string, top: string, git: string, env = cases.env): Promise<string[]> {
  const asked = { root, env };
  const [changes] = await Promise.all([
    cases.expectChanges(root, undefined, { env }),
    cases.expectBelow(root, top, NAMES, env),
    cases.expectForms(git, {}, [{ format: "raw" }, { format: "numstat" }, { format: "hunks" }], asked),
    cases.expectDiff(git, { to: INDEX }, asked),
    // git ls-files lists only what is below where it is started
    ...(root.startsWith(`${top}/`)
      ? []
      : [cases.expectUntracked(root, undefined, { env }), cases.expectTracked(root, {}, { env })]),
  ]);
  return changes;
}

describe("GitRepository where core.worktree puts the work tree elsewhere than its .git", () => {
  it("answers as git for the files there, wherever in the repository it is asked", async () => {
    const named: [value: (made: Split) => string, roots: (made: Split) => readonly string[]][] = [
      [({ top }) => top, ({ dir, git }) => [dir, git, `${git}/refs`]],
      [({ top }) => `../../${basename(top)}`, ({ dir }) => [dir]], // from the git directory
      [({ top }) => `${top}/`, ({ dir }) => [dir]],
    ];
    let made = splitOnce();
    for (const [valueOf, rootsOf] of named) {
      made = cases.next(made, (made) => cases.git(made.git, "config", "core.worktree", valueOf(made)));
      const { git, top } = made;
      const value = valueOf(made);
      await Promise.all(
        rootsOf(made).map(async (root) => {
          expect(await expectTree(root, top, git), `${value} in ${root}`).toEqual(CHANGES);
          const pathspecs = [`${top}/f*`, `${top}/d`];
          const some = await cases.expectChanges(root, undefined, { pathspecs });
          expect(some, `${value} in ${root}`).toEqual([" M d/x", "?? d/new"]);
          await cases.expectDiff(root, { pathspecs });
        }),
      );
    }
    const { dir, git, top } = made;
    const env = { ...cases.env, GIT_DIR: git };
    await Promise.all(
      [top, `${top}/d`, dirname(dir), dir].map(async (root) => {
        expect(await expectTree(root, top, git, env), root).toEqual(CHANGES);
      }),
    );
    expect(cases.repository(top).infoSync()).toBeNull(); // none is found from there
  });

  it("answers for the paths of a work tree named by a link, by either spelling", async () => {
    const { dir, git, top } = splitTo(({ git, top }) => {
      symlinkSync(top, `${top}-l`, "junction");
      cases.git(git, "config", "core.worktree", `${top}-l`);
    });
    expect(await expectTree(dir, top, git)).toEqual(CHANGES);
    expect(await expectTree(dir, `${top}-l`, git)).toEqual(CHANGES);
  });

  it.skipIf(isWindows)("takes no path beside the top that starts with its name, asked by either spelling", async () => {
    const dir = cases.keptRepo(FILES, (dir) => {
      alter(dir);
      cases.puts(`${dir}2`, { f: "", "z.log": "" });
      cases.puts(cases.dir, { [`${basename(dir)}X`]: "" });
      symlinkSync(dir, `${dir}-l`);
    });
    const beside = [`${dir}2/f`, `${dir}2/z.log`, `${dir}X`];
    const below = [`${dir}/z.log`, `${dir}/d/x`];
    for (const root of [dir, `${dir}-l`]) {
      // git refuses each one outside: "is outside repository"
      for (const path of beside) {
        expect(await cases.ask(root, ["check-ignore", "--", path]), path).toBeNull();
        expect(await cases.ask(root, ["check-attr", "k", "--", path]), path).toBeNull();
      }
      expect(String(await cases.ask(root, ["check-ignore", "--", ...below]))).toBe(`${below[0]}\n`);
      expect(String(await cases.ask(root, ["check-attr", "k", "--", ...below]))).toBe(
        `${below[0]}: k: unspecified\n${below[1]}: k: v\n`,
      );
      const repository = cases.repository(root);
      const paths = [...beside, ...below];
      expect(repository.isIgnoredSync(paths), root).toEqual([null, null, null, true, false]);
      expect(repository.attributeSync(paths, "k"), root).toEqual([null, null, null, "unspecified", "v"]);
      expect(repository.statusSync(paths), root).toEqual(["unknown", "unknown", "unknown", "untracked", "modified"]);
    }
  });

  it("answers for a work tree above the .git's folder, and below it", async () => {
    for (const below of [false, true]) {
      const { dir, git, tree, holding } = cases.kept(() => {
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
        return { dir, git, tree, holding };
      });
      expect(await expectTree(holding, tree, holding)).toEqual(CHANGES);
      if (below) {
        expect(await expectTree(dir, tree, git)).toEqual(CHANGES);
        expect(await cases.expectChanges(tree)).toEqual(CHANGES);
      }
    }
  });

  it("answers for dotfiles kept in a bare repository, named by GIT_DIR or by a .git file", async () => {
    const heldIn = (home: string) => `${home}/.dotfiles`;
    const envOf = (home: string) => ({ ...cases.env, GIT_DIR: heldIn(home) });
    let home = cases.kept(() => {
      const home = cases.repo(FILES);
      const held = heldIn(home);
      renameSync(`${home}/.git`, held);
      cases.puts(held, { "info/exclude": ".dotfiles\n" });
      cases.git(held, "config", "core.bare", "true");
      alter(home);
      return home;
    });
    expect(await expectTree(home, home, heldIn(home), { ...envOf(home), GIT_WORK_TREE: home })).toEqual(CHANGES);
    expect(await expectTree(home, home, heldIn(home), envOf(home))).toEqual([]); // bare: git fails

    home = cases.next(home, (home) => {
      cases.git(heldIn(home), "config", "core.bare", "false");
      cases.git(heldIn(home), "config", "core.worktree", "..");
    });
    await Promise.all(
      [home, `${home}/d`, dirname(home)].map(async (root) => {
        expect(await expectTree(root, home, heldIn(home), envOf(home)), root).toEqual(CHANGES);
      }),
    );
    expect(await expectTree(heldIn(home), home, heldIn(home))).toEqual(CHANGES);
    home = cases.next(home, (home) => writeFileSync(`${home}/.git`, "gitdir: .dotfiles\n"));
    const held = heldIn(home);
    expect(await expectTree(home, home, held)).toEqual(CHANGES);
    expect(await expectTree(`${home}/d`, home, held)).toEqual(CHANGES);
  });

  it("sees the place change, made with or without revalidate", async () => {
    const { dir, git, top } = cases.copied(splitOnce());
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
    expect(await cases.keepAnswers(() => cases.expectChanges(dir))).toEqual([]);
    expect(names(held)).toBeNull();
    cases.git(git, "config", "core.worktree", other); // another is named
    expect(await cases.keepAnswers(() => cases.expectChanges(dir))).toEqual(CHANGES);
    expect(names(held)).toEqual(["d/new", "new"]);
    mkdirSync(top);
    cases.puts(top, { here: "" });
    cases.git(git, "config", "core.worktree", top);
    expect(names(held)).toEqual(["here"]);
    expect(names(once)).toEqual(["here"]);
    expect([still.infoSync()?.top, names(still)]).toEqual([top, ["here"]]); // the place it knows, the files there now
    cases.git(git, "config", "core.worktree", other);
    expect([names(still), names(held)]).toEqual([["here"], ["d/new", "new"]]);
    cases.git(git, "config", "core.worktree", top);
    still.clear();
    expect(names(still)).toEqual(["here"]);
  });

  it("answers as git where no folder is there: what needs no work tree, or nothing", async () => {
    const { dir, git, top } = cases.copied(splitOnce());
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
      await cases.keepAnswers(async () => {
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
        const listed = [
          ["core.repositoryformatversion", "0"],
          ["core.worktree", value],
        ];
        expect(repository.configSync({ local: true }), value).toEqual(listed);
        expect(repository.configSync(), value).toEqual((await cases.configEntries(dir)) ?? listed);
        expect(repository.logSync()?.length, value).toBe(opens ? 1 : undefined);
      });
    }
  });

  it.skipIf(isWindows)("gives the index as git where there is no work tree to look into", async () => {
    let made = splitOnce();
    for (const [key, valueOf] of [
      ["core.worktree", ({ top }: Split) => `${top}/none`],
      ["core.bare", () => "true"],
    ] as const) {
      made = cases.next(made, (made) => cases.git(made.git, "config", key, valueOf(made)));
      const { dir, git } = made;
      await Promise.all(
        [dir, git].map(async (root) => {
          expect(await cases.expectTracked(root)).toHaveLength(5);
          await cases.expectTracked(root, { folders: ["d"] });
          await cases.expectUntracked(root); // goes into the work tree: git fails
          expect(cases.repository(root).trackedSync({ unchecked: true })).toBeNull();
          expect(await cases.expectDiff(git, { to: INDEX }, { root })).toBe("");
        }),
      );
    }
  });

  it.skipIf(isWindows)("answers as git for a work tree at /, asked of the repository's own files", async () => {
    // A system's configuration kept in a repository; nothing here lists the whole of /
    const envOf = (dir: string) => ({ ...cases.env, GIT_DIR: `${dir}/.git`, GIT_WORK_TREE: "/" });
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, FILES);
      runGit("/", ["add", "--", dir], { env: envOf(dir) });
      runGit("/", ["commit", "-q", "-m", "c"], { env: envOf(dir) });
      alter(dir);
      return dir;
    });
    const env = envOf(dir);
    const repository = cases.repository(dir, env);
    const git = async (...args: string[]) => String(await cases.ask("/", args, env));
    const zeroEnded = (lines: readonly string[]) => lines.map((line) => `${line}\0`).join("");
    const name = dir.slice(1);
    const changes = CHANGES.map((line) => `${line.slice(0, 3)}${name}/${line.slice(3)}`);
    const told = changes.slice(0, 2); // " M", " D"
    const others = [`${name}/d/new`, `${name}/new`];
    const diff = zeroEnded(["M", `${name}/d/x`, "D", `${name}/gone`]);
    expect([
      await git("status", "--porcelain", "-z", "-uno"),
      await git("status", "--porcelain", "-z", "--", `${dir}/`),
      await git("ls-files", "-z", "--others", "--exclude-standard", "--", `${dir}/`),
      await git("diff", "--name-status", "-z"),
      await git("check-attr", "k", "--", `${dir}/d/x`, `${dir}/f`),
      await git("check-ignore", "--", `${dir}/z.log`, `${dir}/f`),
    ]).toEqual([
      zeroEnded(told),
      zeroEnded(changes),
      zeroEnded(others),
      diff,
      `${dir}/d/x: k: v\n${dir}/f: k: unspecified\n`,
      `${dir}/z.log\n`,
    ]);
    expect([
      String(repository.changesSync({ untracked: "no" })),
      String(repository.changesSync({ folders: [name] })),
      String(repository.untrackedSync({ folders: [name] })),
      String(repository.diffSync({ format: "name-status" })),
    ]).toEqual([zeroEnded(told), zeroEnded(changes), zeroEnded(others), diff]);
    const paths = ["d/x", "f", "new", "z.log", "gone"].map((each) => `${dir}/${each}`);
    expect(repository.statusSync(paths, { ignored: true })).toEqual([
      "modified",
      "clean",
      "untracked",
      "ignored",
      "deleted",
    ]);
    expect(repository.attributeSync(paths.slice(0, 2), "k")).toEqual(["v", "unspecified"]);
    expect(repository.isIgnoredSync([paths[3], paths[1]])).toEqual([true, false]);
  });

  it.skipIf(isWindows)(
    "answers as git at / for pathspecs, object modes, a revision from a folder, numstat and a filter's GIT_PREFIX",
    async () => {
      const dir = cases.init();
      const env = { ...cases.env, GIT_DIR: `${dir}/.git`, GIT_WORK_TREE: "/" };
      cases.puts(dir, { ...FILES, ".gitattributes": "d/* k=v\np filter=x\n", p: "" });
      runGit(dir, ["config", "filter.x.clean", 'printf %s "$GIT_PREFIX"; cat >/dev/null'], { env });
      runGit("/", ["add", "--", dir], { env });
      utimesSync(`${dir}/p`, 1_000_000_000, 1_000_000_000); // older than the index: not racily clean
      runGit(`${dir}/d`, ["add", "--", `${dir}/p`], { env }); // its blob: the prefix of d, cleaned again
      runGit("/", ["commit", "-q", "-m", "c"], { env });
      alter(dir);
      const name = dir.slice(1);
      const ask = async (cwd: string, ...args: string[]) => String(await cases.ask(cwd, args, env));
      const zeroEnded = (lines: readonly string[]) => lines.map((line) => `${line}\0`).join("");
      const repository = cases.repository(dir, env);
      const below = cases.repository(`${dir}/d`, env);

      const inD = zeroEnded([` M ${name}/d/x`, `?? ${name}/d/new`]);
      const numstat = zeroEnded([`1\t1\t${name}/d/x`, `0\t1\t${name}/gone`]);
      const modes = `${dir}/d/x: builtin_objectmode: 100644\n${dir}/d: builtin_objectmode: 040000\n`;
      const x = (await ask("/", "rev-parse", `HEAD:${name}/d/x`)).trim();
      expect([
        await ask("/", "status", "--porcelain", "-z", "--", `${dir}/d`),
        await ask("/", "diff", "--numstat", "-z", "--", `${dir}/d`, `${dir}/gone`), // p: the filter's own row below
        await ask("/", "check-attr", "builtin_objectmode", "--", `${dir}/d/x`, `${dir}/d`),
        (await ask(`${dir}/d`, "rev-parse", "HEAD:./x")).trim(),
      ]).toEqual([inD, numstat, modes, x]);
      expect([
        String(repository.changesSync({ pathspecs: [`${dir}/d`] })),
        String(repository.diffSync({ format: "numstat", pathspecs: [`${dir}/d`, `${dir}/gone`] })),
      ]).toEqual([inD, numstat]);
      expect(repository.attributeSync([`${dir}/d/x`, `${dir}/d`], "builtin_objectmode")).toEqual(["100644", "040000"]);
      expect(below.resolveSync(["HEAD:./x"])).toEqual([x]);

      // Its stamp moved, git cleans p again: with the prefix of where it is started
      utimesSync(`${dir}/p`, 2_000_000_000, 2_000_000_000);
      expect([
        await ask(`${dir}/d`, "status", "--porcelain", "-z", "--", `${dir}/p`),
        await ask(dir, "status", "--porcelain", "-z", "--", `${dir}/p`),
      ]).toEqual(["", zeroEnded([` M ${name}/p`])]);
      const of = (asked: GitRepository) => String(asked.changesSync({ untracked: "no", pathspecs: [`${dir}/p`] }));
      expect([of(below), of(repository)]).toEqual(["", zeroEnded([` M ${name}/p`])]);
    },
  );
});

const valuesOf = (entries: readonly GitConfigEntry[] | null, name: string): (string | null)[] =>
  (entries ?? []).filter(([key]) => key === name).map(([, value]) => value);

/** Expects in `root`, in the repository whose top is `top`, what git says by the config it reads; gives its entries. */
async function expectRead(root: string, top: string, env: Env): Promise<GitConfigEntry[] | null> {
  const repository = cases.repository(root, env);
  const [entries, local, short] = await Promise.all([
    cases.configEntries(root, false, env),
    cases.configEntries(root, true, env),
    cases.ask(root, ["rev-parse", "--short", "HEAD"], env),
    expectTree(root, top, `${top}/.git`, env),
  ]);
  expect(repository.configSync(), root).toEqual(entries);
  expect(repository.configSync({ local: true }), root).toEqual(local);
  expect(repository.shortIdSync("HEAD"), root).toBe(short && short.toString().trimEnd());
  return entries;
}

describe("GitRepository where the environment names the user's files by relative paths", () => {
  it("reads them from the top of the work tree, wherever in it it is asked", async () => {
    const dir = cases.keptRepo(FILES, (dir) => {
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
    await Promise.all(
      rows.map(async ([more, hits]) => {
        const env = { ...cases.env, ...more };
        await Promise.all(
          [dir, `${dir}/d`].map(async (root) => {
            const read = (await expectRead(root, dir, env))?.map(([key]) => key).filter((key) => key.startsWith("by."));
            expect(read, `${JSON.stringify(more)} in ${root}`).toEqual(hits);
          }),
        );
      }),
    );
    const env = { ...cases.env, XDG_CONFIG_HOME: "h" };
    expect(await cases.expectPlaced(`${dir}/d`, [`${dir}/left`, `${dir}/f`], env)).toEqual({
      [`${dir}/left`]: [true, "unspecified", "ignored"],
      [`${dir}/f`]: [false, "xdg", "clean"],
    });
  });

  it("sees such a file made, changed and removed", async () => {
    const dir = cases.copied(cases.keptRepo(FILES));
    const env = { ...cases.env, HOME: "h" };
    const repository = cases.repository(`${dir}/d`, env);
    for (const text of [undefined, "[a]\nb = 1\n", "[a]\nb = 22\n", undefined]) {
      rmSync(`${dir}/h`, { recursive: true, force: true });
      cases.puts(dir, text === undefined ? {} : { "h/.gitconfig": text });
      const entries = await cases.keepAnswers(() => cases.configEntries(`${dir}/d`, false, env));
      expect(repository.configSync(), text).toEqual(entries);
    }
  });

  it("reads them where git is started when that is outside the work tree, from the top where git goes", async () => {
    const attributes = "h/.config/git/attributes";
    const { dir, top } = splitTo(({ dir, top }) => {
      cases.puts(dir, {
        "h/.gitconfig": "[by]\nstart = 1\n[core]\nabbrev = 11\nexcludesFile = ex\n",
        ex: "by-start\n",
        [attributes]: "f k=start\n",
      });
      cases.puts(top, {
        "h/.gitconfig": "[by]\ntop = 1\n[core]\nabbrev = 12\nexcludesFile = ex\n",
        ex: "by-top\n",
        [attributes]: "f k=top\n",
        "by-start": "",
        "by-top": "",
      });
    });
    const env = { ...cases.env, HOME: "h", XDG_CONFIG_HOME: undefined };
    const repository = cases.repository(dir, env);
    expect(repository.configSync()).toContainEqual(["by.start", "1"]);
    expect(repository.configSync()).toEqual(await cases.configEntries(dir, false, env));
    expect(repository.shortIdSync("HEAD")).toHaveLength(11);
    await cases.expectTracked(dir, {}, { env });
    // git ls-files reads the config and its excludes where it starts, git status where it goes
    const listed = await cases.expectUntracked(dir, undefined, { env });
    expect(listed[0]).toContain("by-top");
    expect(listed[0]).not.toContain("by-start");
    const changes = await cases.expectChanges(dir, undefined, { env });
    expect(changes).toContain("?? by-start");
    expect(changes).not.toContain("?? by-top");
    expect(repository.statusSync([`${top}/f`])).toEqual(["clean"]);
    const modes = await cases.attributes(dir, [`${top}/f`], "builtin_objectmode", env);
    expect(modes).toEqual(["100644"]);
    expect(repository.attributeSync([`${top}/f`], "builtin_objectmode")).toEqual(modes);
    expect(await cases.expectPlaced(dir, [`${top}/by-top`, `${top}/f`], env)).toEqual({
      [`${top}/by-top`]: [true, "unspecified", "ignored"],
      [`${top}/f`]: [false, "top", "clean"],
    });
  });

  it("diffs the work tree from outside it by the config read where git starts, and the files read from the top", async () => {
    const attributes = "h/.config/git/attributes";
    let made = splitTo(({ dir, top }) => {
      cases.puts(dir, {
        "h/.gitconfig": "[diff]\norderFile = order-1\n",
        [attributes]: "d/x -diff\n",
        "order-1": "f\ngone\nd/x\n",
        "order-2": "gone\nd/x\nf\n",
      });
      cases.puts(top, {
        f: "y\n",
        "h/.gitconfig": "[diff]\norderFile = order-2\n",
        [attributes]: "f -diff\n",
        "order-1": "gone\nf\nd/x\n",
        "order-2": "f\nd/x\ngone\n",
      });
    });
    const askedIn = ({ dir }: Split) => ({
      root: dir,
      env: { ...cases.env, HOME: "h", XDG_CONFIG_HOME: undefined },
    });
    const forms = [{ format: "name-only" }, { format: "numstat" }] as const;
    // git diff reads the config before it goes to the top, and the files the config names once there
    const [names, counts] = await cases.expectForms(made.git, {}, forms, askedIn(made));
    expect(names).toBe("gone\0f\0d/x\0");
    expect(counts).toBe("0\t1\tgone\0-\t-\tf\0" + "1\t1\td/x\0");
    // git diff --cached goes to no top: all from where it starts, the .gitattributes there too
    made = cases.next(made, ({ dir, top }) => {
      cases.git(dir, "add", "-u");
      cases.puts(dir, { ".gitattributes": "gone -diff\n" });
      cases.puts(top, { ".gitattributes": `${FILES[".gitattributes"]}f -diff\n` });
    });
    const [staged, stagedCounts] = await cases.expectForms(made.git, { to: INDEX }, forms, askedIn(made));
    expect(staged).toBe("f\0gone\0d/x\0");
    expect(stagedCounts).toBe("1\t1\tf\0-\t-\tgone\0-\t-\td/x\0");
    // the work tree side reads the top's
    const [work] = await cases.expectForms(made.git, {}, [{ format: "numstat" }], askedIn(made));
    expect(work).toBe("0\t1\tgone\0-\t-\tf\0" + "1\t1\td/x\0" + "1\t0\t.gitattributes\0");
    const plain = "1\t1\td/x\0" + "1\t1\tf\0-\t-\tgone\0"; // nothing relative: no order, no user's attributes
    expect(await cases.expectDiff(made.git, { to: INDEX, format: "numstat" }, { root: made.dir })).toBe(plain);
    // between two revisions too
    made = cases.next(made, ({ dir }) => cases.git(dir, "commit", "-q", "-m", "c2"));
    const revisions = { from: "HEAD~1", to: "HEAD", format: "numstat" } as const;
    expect(await cases.expectDiff(made.git, revisions, askedIn(made))).toBe(stagedCounts);
    expect(await cases.expectDiff(made.git, revisions, { root: made.dir })).toBe(plain);
  });

  it("pairs git status' renames from outside the work tree by the driver its config at the top names", async () => {
    const binary = '[diff "d"]\n\tbinary = true\n';
    let dir = cases.kept(() => {
      const dir = cases.init();
      const top = `${dir}-top`;
      cases.git(dir, "config", "core.worktree", top);
      const lines = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");
      cases.puts(top, { ".gitattributes": "*.txt diff=d\n", "a.txt": lines });
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-q", "-m", "c");
      cases.git(dir, "mv", "a.txt", "b.txt");
      cases.puts(top, { "b.txt": lines.replaceAll("\n", "\r\n") }); // like a.txt as text, nothing alike as binary
      cases.git(dir, "add", "-A");
      // git status goes to the top first, and reads the user's config named from there
      cases.puts(top, { "h/.gitconfig": binary });
      cases.puts(dir, { "h/.gitconfig": "" });
      return dir;
    });
    const asked = { env: { ...cases.env, HOME: "h", XDG_CONFIG_HOME: undefined }, renames: true };
    expect(await cases.expectChanges(dir, undefined, asked)).toEqual(["D  a.txt", "A  b.txt", "?? h/.gitconfig"]);
    dir = cases.next(dir, (dir) => {
      cases.puts(`${dir}-top`, { "h/.gitconfig": "" });
      cases.puts(dir, { "h/.gitconfig": binary });
    });
    expect(await cases.expectChanges(dir, undefined, asked)).toEqual(["R  b.txt", "a.txt", "?? h/.gitconfig"]);
  });

  it("reads a staged file's blob where git diff --cached, started outside the work tree, finds no file", async () => {
    const { dir, top } = cases.kept(() => {
      const dir = cases.init();
      const top = `${dir}-top`;
      cases.git(dir, "config", "core.worktree", top);
      cases.puts(top, { a: "one\n" });
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-q", "-m", "c");
      cases.puts(top, { a: "one\ntwo\n" });
      cases.git(dir, "add", "-A");
      utimesSync(`${top}/a`, 1_600_000_000, 1_600_000_000);
      cases.git(dir, "update-index", "--refresh");
      cases.git(dir, "config", "core.checkStat", "minimal"); // its time and size alone
      // of the stat its entry has: git reads the file in the blob's place where it finds it (reuse_worktree_file)
      writeFileSync(`${top}/a`, "ONE\nTWO\n");
      utimesSync(`${top}/a`, 1_600_000_000, 1_600_000_000);
      return { dir, top };
    });
    const staged = { to: INDEX, format: "numstat" } as const;
    expect(await cases.expectDiff(dir, staged)).toBe("1\t0\ta\0"); // from where it starts, outside the top
    const inTop = { root: top, env: { ...cases.env, GIT_DIR: `${dir}/.git` } };
    expect(await cases.expectDiff(top, staged, inTop)).toBe("2\t1\ta\0");
  });

  it("takes a relative index from where it is asked to list it, from the top to look at the tree", async () => {
    const { dir, top } = splitTo();
    const env = { ...cases.env, GIT_INDEX_FILE: ".git/index" };
    const repository = cases.repository(dir, env);
    const listed = await cases.ask(dir, ["ls-files", "-z", "--others", "--exclude-standard"], env);
    expect(listed?.toString()).toBe("d/new\0new\0");
    expect(repository.untrackedSync()).toEqual(listed);
    await cases.expectTracked(dir, {}, { env });
    expect(await cases.expectChanges(dir, undefined, { env })).toContain("?? f");
    expect(repository.statusSync([`${top}/f`])).toEqual(["untracked"]);
  });

  it("takes a relative core.excludesFile from where it is asked to list, from the top to look at the tree", async () => {
    const made = cases.next(splitOnce(), ({ dir, git, top }) => {
      cases.puts(dir, { ex: "new\n" });
      cases.puts(top, { ex: "d/new\n", "sub/ex": "" });
      cases.git(git, "config", "core.excludesFile", "ex");
    });
    const named = { ...cases.env, GIT_WORK_TREE: made.top };
    const namedThere = { ...named, GIT_DIR: made.git };
    const listed = (names: string[]) => expect.arrayContaining([names]);
    expect(await cases.expectUntracked(made.dir, undefined, { env: named })).toEqual(listed(["ex", "sub/ex"]));
    expect(await cases.expectChanges(made.dir, undefined, { env: named })).toContain("?? new");
    expect(await cases.expectUntracked(made.top, undefined, { env: namedThere })).toEqual(
      listed(["ex", "new", "sub/ex"]),
    );
    const { dir, git, top } = cases.next(made, ({ git, top }) => cases.git(git, "config", "core.worktree", top));
    expect(await cases.expectUntracked(dir)).toEqual(listed(["ex", "sub/ex"]));
    expect(await cases.expectUntracked(git)).toEqual(listed(["d/new", "ex", "new", "sub/ex"])); // no ex there
    const changes = await cases.expectChanges(dir);
    expect([changes.includes("?? new"), changes.includes("?? d/new")]).toEqual([true, false]);
    await cases.expectIgnored(dir, pathsIn(top));
  });
});

describe("GitRepository where an include hangs on how git names the git directory", () => {
  it.skipIf(isWindows)("takes the name PWD gives the folder git is in, where it is that folder", async () => {
    const linkedTo = (change: (dir: string) => void = () => {}) =>
      cases.keptRepo(FILES, (dir) => {
        symlinkSync(dir, `${dir}-l`);
        cases.puts(dir, { ".git/name": "[by]\nname = 1\n", ".git/real": "[by]\nreal = 1\n" });
        cases.git(dir, "config", `includeIf.gitdir:${dir}-l/.path`, "name");
        cases.git(dir, "config", `includeIf.gitdir:${dir}/.path`, "real");
        change(dir);
      });
    const dir = linkedTo();
    const link = `${dir}-l`;
    const rows: readonly [root: string, more: Env, named: boolean][] = [
      [link, { PWD: link }, true],
      [dir, { PWD: link }, true],
      [link, { PWD: dir }, false],
      [link, { PWD: undefined }, false],
      [link, { PWD: "" }, false],
      [link, { PWD: dirname(dir) }, false],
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
    const moved = linkedTo((dir) => {
      renameSync(`${dir}/.git`, `${dir}-git`);
      symlinkSync(`${dir}-git`, `${dir}/.git`);
    });
    for (const root of [moved, `${moved}/d`]) {
      const entries = await cases.configEntries(root);
      expect(cases.repository(root).configSync(), root).toEqual(entries);
      expect(valuesOf(entries, "by.real"), root).toEqual(["1"]); // by the link, as git found it
    }
  });

  it.skipIf(isWindows)(
    "takes the include of PWD's name of the folder from a work tree elsewhere by the name git has there",
    async () => {
      const dir = cases.keptRepo(FILES, (dir) => {
        symlinkSync(dir, `${dir}-l`);
        cases.puts(dir, {
          new: "",
          other: "",
          ".git/name": `[core]\n\texcludesFile = ${dir}/.git/skip\n`,
          ".git/skip": "new\n",
        });
        cases.puts(`${dir}-top`, { ...FILES, new: "", other: "" });
        cases.git(dir, "config", `includeIf.gitdir:${dir}-l/.path`, "name");
      });
      const top = `${dir}-top`;
      const link = `${dir}-l`;
      const here = { ...cases.env, PWD: link };
      const elsewhere = { ...here, GIT_WORK_TREE: top };
      for (const env of [here, elsewhere]) {
        const entries = await cases.configEntries(link, false, env);
        expect(cases.repository(link, env).configSync()).toEqual(entries);
        expect(valuesOf(entries, "core.excludesfile")).toEqual([`${dir}/.git/skip`]);
      }
      const status = ["status", "--porcelain", "-z"];
      const says = [await cases.ask(link, status, here), await cases.ask(link, status, elsewhere)];
      expect(says.map(String)).toEqual(["?? other\0", "?? new\0?? other\0"]); // there git takes no include
      const ours = [here, elsewhere].map((env) => cases.repository(link, env).changesSync());
      expect(ours.map(String)).toEqual(says.map(String));
    },
  );

  it.skipIf(isWindows)(
    "takes the include of PWD's name for git diff of a work tree elsewhere, as it starts",
    async () => {
      const dir = cases.keptRepo(FILES, (dir) => {
        symlinkSync(dir, `${dir}-l`);
        cases.puts(`${dir}-top`, FILES);
        alter(`${dir}-top`);
        cases.puts(dir, { ".git/name": `[diff]\n\torderFile = ${dir}/.git/order\n`, ".git/order": "gone\nd/x\n" });
        cases.git(dir, "config", `includeIf.gitdir:${dir}-l/.path`, "name");
      });
      const top = `${dir}-top`;
      const link = `${dir}-l`;
      const asked = { root: link, env: { ...cases.env, PWD: link, GIT_WORK_TREE: top } };
      // git status takes no include there, git diff reads its config before it goes
      const [names] = await cases.expectForms(link, {}, [{ format: "name-only" }, { format: "numstat" }], asked);
      expect(names).toBe("gone\0d/x\0");
    },
  );

  it.skipIf(isWindows)("takes a condition from the config's own folder by the folder links lead to alone", async () => {
    const taken = (name: string) => `[includeIf "${name}"]\npath = ${name.replaceAll(/\W/g, "-")}\n`;
    const files = (...names: string[]) =>
      Object.fromEntries(names.map((name) => [name.replaceAll(/\W/g, "-"), `[by]\nname = ${name}\n`]));
    const usersIn = (beside: string) => ["gitdir:./work/", "gitdir/i:./WORK/", `gitdir:${beside}/work/`];
    const ownIn = (dir: string) => ["gitdir:./", "gitdir:./**", "gitdir/i:./", `gitdir:${dir}/`];
    const dir = cases.keptRepo({ ...FILES, "below/in/f": "" }, (dir) => {
      const beside = `${dir}-beside`;
      mkdirSync(beside);
      symlinkSync(dir, `${beside}/work`);
      const user = usersIn(beside);
      cases.puts(beside, { user: user.map(taken).join(""), ...files(...user) });
      const own = ownIn(dir);
      cases.puts(dir, files(...own));
      const local = readFileSync(`${dir}/.git/config`, "utf8");
      cases.puts(`${dir}/.git`, { config: local + own.map(taken).join(""), ...files(...own) });
    });
    const beside = `${dir}-beside`;
    const [user, own] = [usersIn(beside), ownIn(dir)];
    const linked = `${beside}/work`;
    const rows: readonly [root: string, more: Env, names: string[]][] = [
      [linked, { PWD: linked }, [user[2]!, own[3]!]],
      [dir, { PWD: linked }, [user[2]!, own[3]!]],
      [`${linked}/.git`, { PWD: `${linked}/.git` }, [user[2]!, own[3]!]],
      [dir, {}, [own[3]!]],
      [`${dir}/.git`, {}, [own[3]!]],
      [`${dir}/.git`, { GIT_DIR: "." }, [own[3]!]],
      [dir, { GIT_DIR: ".git/." }, [own[3]!]],
    ];
    for (const [root, more, names] of rows) {
      const env = { ...cases.env, GIT_CONFIG_GLOBAL: `${beside}/user`, ...more };
      const entries = await cases.configEntries(root, false, env);
      const asked = `${JSON.stringify(more)} in ${root}`;
      expect(cases.repository(root, env).configSync(), asked).toEqual(entries);
      expect(valuesOf(entries, "by.name"), asked).toEqual(names);
    }
  });

  it.skipIf(isWindows)("takes the branch HEAD comes to through links and symbolic refs", async () => {
    const made = cases.keptRepo(FILES, (dir) => {
      cases.git(dir, "branch", "other");
      cases.git(dir, "tag", "t");
      for (const branch of ["main", "other", "none", "t", "deep/"]) {
        cases.puts(dir, { [`.git/in-${branch.replace("/", "")}`]: `[by]\nbranch = ${branch}\n` });
        cases.git(dir, "config", `includeIf.onbranch:${branch}.path`, `in-${branch.replace("/", "")}`);
      }
    });
    const dir = cases.copied(made);
    const git = `${dir}/.git`;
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
      const entries = await cases.keepAnswers(() => cases.configEntries(dir));
      expect([kept.configSync(), cases.repository(dir).configSync()], name).toEqual([entries, entries]);
      expect(valuesOf(entries, "by.branch"), name).toEqual(branch);
    }
  });

  it.skipIf(isWindows).each(["sha1", "sha256"])("takes a branch by what its file holds, with %s", async (hash) => {
    const made = cases.kept(() => {
      const dir = cases.repo(FILES, `--object-format=${hash}`, ...(gitIs(45) ? ["--ref-format=files"] : []));
      const linked = `${dir}-linked`;
      cases.git(dir, "worktree", "add", "-q", linked);
      cases.puts(`${dir}/.git`, { "on-main": "[on]\nmain = 1\n" });
      cases.git(dir, "config", "includeIf.onbranch:main.path", "on-main");
      return { dir, linked, branch: basename(linked) };
    });
    const { dir, linked, branch } = cases.copied(made);
    const file = `${dir}/.git/refs/heads/main`;
    const id = readFileSync(file, "utf8").trim();
    const held = (text: string) => () => cases.puts(`${dir}/.git`, { "refs/heads/main": text });
    const rows: readonly [name: string, put: () => void, taken: boolean][] = [
      ["more after the id", held(`${id} x\n`), true],
      ["no space after it", held(`${id}x\n`), false],
      ["a NUL after it", held(`${id}\0x\n`), true],
      ["an id of SHA-1's length", held("1".repeat(40)), hash === "sha1"],
      ["an id of SHA-256's length", held("1".repeat(64)), hash === "sha256"],
      ["a link to no file", () => symlinkSync("none", file), true],
      ["a link to itself", () => symlinkSync("main", file), false],
      ["a link to a file of an id", () => symlinkSync("../../ORIG_HEAD", file), true],
      ["a folder", () => mkdirSync(file), true],
    ];
    cases.puts(`${dir}/.git`, { ORIG_HEAD: id });
    const kept = cases.repository(dir);
    for (const [name, put, taken] of rows) {
      rmSync(file, { recursive: true });
      put();
      const entries = await cases.keepAnswers(() => cases.configEntries(dir));
      expect([kept.configSync(), cases.repository(dir).configSync()], name).toEqual([entries, entries]);
      expect(valuesOf(entries, "on.main"), name).toEqual(taken ? ["1"] : []);
      if (!name.includes("SHA-1")) {
        await cases.keepAnswers(() => cases.expectWorktrees(dir)); // with SHA-256 git shows half an id of that one
      }
    }
    rmSync(file, { recursive: true });
    held(id)();
    for (const [target, taken] of [
      ["main-worktree/HEAD", ["1"]],
      [`worktrees/${branch}/HEAD`, []], // its own, without an end
    ] as const) {
      cases.puts(`${dir}/.git`, { [`refs/heads/${branch}`]: `ref: ${target}\n` });
      const entries = await cases.keepAnswers(() => cases.configEntries(linked));
      expect(cases.repository(linked).configSync(), target).toEqual(entries);
      expect(valuesOf(entries, "on.main"), target).toEqual(taken);
    }
  });
});

describe("GitRepository.config where GIT_CONFIG names a file", () => {
  it("lists that file alone, following no include, up to a line git fails on", async () => {
    const dir = cases.keptRepo(FILES, (dir) =>
      cases.puts(dir, {
        own: "[own]\na = 1\nb\n[include]\npath = more\n[core]\nbare = maybe\nrepositoryFormatVersion = 9\n",
        more: "[more]\na = 1\n",
        bad: "[own]\na = 1\n[own\n",
        none: "",
        "-": "[dash]\na = 1\n",
        "d/own": "[below]\na = 1\n",
      }),
    );
    const counted = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "e.nv", GIT_CONFIG_VALUE_0: "1" };
    const rows: readonly [root: string, env: Env, lists: number, fails?: true][] = [
      [dir, { GIT_CONFIG: "own" }, 5],
      [dir, { GIT_CONFIG: `${dir}/own` }, 5],
      [`${dir}/d`, { GIT_CONFIG: "own" }, 1],
      [`${dir}/d`, { GIT_CONFIG: "../more" }, 1],
      [`${dir}/.git`, { GIT_CONFIG: "../more" }, 1],
      [dir, { ...counted, GIT_CONFIG: "more" }, 1],
      [dir, { GIT_CONFIG: "none" }, 0],
      [dir, { GIT_CONFIG: "./-" }, 1],
      [dir, { GIT_CONFIG: isWindows ? "none" : "/dev/null" }, 0],
      [dir, { GIT_CONFIG: "missing" }, 0, true],
      [dir, { GIT_CONFIG: "" }, 0, true],
      [dir, { GIT_CONFIG: "d" }, 0, true],
      [dir, { GIT_CONFIG: "~/own" }, 0, true],
      [dir, { GIT_CONFIG: "bad" }, 1, true],
      [dir, { GIT_CONFIG: "more", GIT_CONFIG_COUNT: "x" }, 1, true],
      [dir, { GIT_CONFIG: "more", GIT_CONFIG_GLOBAL: `${dir}/bad` }, 1, true],
      [dir, { GIT_CONFIG: "more", GIT_CONFIG_GLOBAL: `${dir}/own` }, 1],
    ];
    for (const [root, more, lists, fails] of rows) {
      const env = { ...cases.env, ...more };
      const repository = cases.repository(root, env);
      const asked = `${JSON.stringify(more)} in ${root}`;
      const says = await cases.configEntries(root, false, env);
      expect(says === null, asked).toBe(fails === true);
      expect(repository.configSync(), asked).toEqual(says ?? expect.any(Array));
      expect(repository.configSync(), asked).toHaveLength(lists);
      // git refuses the two together
      const own = cases.repository(root, { ...env, GIT_CONFIG: undefined }).configSync({ local: true });
      expect([await cases.configEntries(root, true, env), repository.configSync({ local: true })]).toEqual([null, own]);
      expect(own).toContainEqual(["core.repositoryformatversion", "0"]);
      expect(repository.shortIdSync("HEAD")).toBe(
        cases.repository(root, { ...env, GIT_CONFIG: undefined }).shortIdSync("HEAD"), // git config alone reads it
      );
    }
    const input = { ...cases.env, GIT_CONFIG: "-" }; // what git is given to read, not the file of that name
    expect(await cases.ask(dir, ["config", "--list", "-z"], input, "[in]\nput = 1\n")).toEqual(
      Buffer.from("in.put\n1\0"),
    );
    expect(cases.repository(dir, input).configSync()).toBeNull();
  });
});

describe("GitRepository where the environment names another repository's parts", () => {
  interface Pair {
    readonly own: string;
    readonly other: string;
  }

  /** Two repositories with a linked work tree each, of other files, commits, branches and config, which every row only
   *  reads or copies. */
  const pair = (...format: string[]): Pair => cases.shared(`pair ${format.join(" ")}`, () => paired(format));

  const paired = (format: readonly string[] = []): Pair => {
    const [own, other] = [cases.repo(FILES, ...format), cases.repo({ ...FILES, f: "other\n" }, ...format)];
    for (const [i, dir] of [own, other].entries()) {
      cases.git(dir, "branch", `only-${i}`);
      cases.git(dir, "worktree", "add", "-q", `${dir}-linked`);
      cases.git(dir, "update-ref", "refs/worktree/w", "HEAD");
      cases.git(dir, "config", "by.name", String(i));
      cases.puts(dir, { ".git/on-main": "[on]\n\tmain = 1\n" });
      cases.git(dir, "config", "includeIf.onbranch:main.path", "on-main");
      alter(dir);
    }
    // each with the objects of both, as git status fails on a HEAD whose commit is missing
    cases.git(own, "fetch", "-q", other, "main");
    cases.git(other, "fetch", "-q", own, "main");
    cases.git(other, "checkout", "-q", "-b", "side");
    cases.puts(other, { ".git/info/exclude": "new\n", ".git/info/attributes": "f k=other\n" });
    return { own, other };
  };

  /** {@link pair} with no include of the first's that hangs on the branch. */
  const withoutInclude = () =>
    cases.next(pair(), ({ own }) => cases.git(own, "config", "--unset", "includeIf.onbranch:main.path"));

  /** Expects every method's answer in `root` to be git's; gives the names of the refs it lists. */
  const expectAll = async (root: string, top: string, env: Env): Promise<string[]> => {
    const repository = cases.repository(root, env);
    const names = ["HEAD", "main", "side", "only-0", "only-1", "main-worktree/HEAD", "refs/worktree/w"];
    const ask = (...args: string[]) => cases.ask(root, args, env);
    const [listed, compared, entries, log] = await Promise.all([
      cases.expectRefs(root, names, ["refs/worktree/", "refs/"], env),
      ask("diff-files", "--name-only"),
      cases.configEntries(root, false, env),
      ask("log", "--format=%H"),
      cases.expectIgnored(root, pathsIn(top), env),
      cases.expectAttributes(top, NAMES.slice(1), "k", env),
      cases.expectForms(top, {}, [{ format: "raw" }, { format: "numstat" }], { root, env }),
      cases.expectUntracked(top, undefined, { env }),
      cases.expectTracked(top, {}, { env }),
      cases.expectChanges(root, undefined, { env }),
      cases.expectWorktrees(root, env),
    ]);
    expect(repository.statusSync([`${top}/f`])).toEqual([compared ? "clean" : "unknown"]);
    expect(repository.configSync()).toEqual(entries);
    expect(repository.logSync()).toEqual(log && log.toString().split("\n").slice(0, -1));
    return listed.map((ref) => ref.name);
  };

  it("reads the config, objects and excludes of GIT_COMMON_DIR, the index and refs of the .git", async () => {
    const { own, other } = pair();
    for (const common of [`${other}/.git`, `../${basename(other)}/.git`, `${own}/.git`, ".git/../.git"]) {
      const env = { ...cases.env, GIT_COMMON_DIR: common };
      expect(await expectAll(own, own, env), common).toContain("refs/heads/only-0");
      const by = common.includes(basename(other)) ? "1" : "0";
      const entries = await cases.configEntries(own, false, env);
      expect([valuesOf(entries, "by.name"), valuesOf(entries, "on.main")], common).toEqual([[by], ["1"]]);
    }
    const env = { ...cases.env, GIT_COMMON_DIR: `${other}/.git` };
    expect(await expectAll(`${own}-linked`, `${own}-linked`, env)).toContain("refs/heads/only-0");
    expect(await expectAll(own, own, { ...env, GIT_DIR: `${own}/.git` })).toContain("refs/heads/only-0");
    for (const gone of [`${own}/none`, "d"]) {
      const none = { ...env, GIT_COMMON_DIR: gone };
      expect([await cases.ask(own, ["ls-files"], none), cases.repository(own, none).trackedSync()]).toEqual([
        null,
        null,
      ]);
    }
  });

  it.runIf(gitIs(45))("reads the reftables of the .git, but a linked work tree's of GIT_COMMON_DIR", async () => {
    const { own, other } = pair("--ref-format=reftable");
    const heads = [own, other].map((dir) => `worktrees/${basename(dir)}-linked/HEAD`);
    for (const [common, finds] of [
      [`${other}/.git`, [false, true]],
      [`${own}/.git`, [true, false]],
    ] as const) {
      const env = { ...cases.env, GIT_COMMON_DIR: common };
      expect(await expectAll(own, own, env), common).toContain("refs/heads/only-0");
      await cases.expectRefs(own, heads, [], env);
      const found = cases.repository(own, env).refsSync(heads);
      expect(found?.map(Boolean), common).toEqual(finds);
    }
  });

  it.runIf(gitIs(56))("takes the branch by the format told, whatever HEAD's file says", async () => {
    const { own } = cases.copied(pair("--ref-format=reftable"));
    const held = cases.repository(own);
    for (const [head, backend] of [
      ["ref: refs/heads/.invalid\n", undefined],
      ["ref: refs/heads/.invalid\n", "files"],
      ["ref: refs/heads/only-0\n", undefined],
    ] as const) {
      cases.puts(own, { ".git/HEAD": head });
      const env = backend ? { ...cases.env, GIT_REFERENCE_BACKEND: backend } : cases.env;
      const entries = await cases.keepAnswers(() => cases.configEntries(own, false, env));
      expect(cases.repository(own, env).configSync(), `${head}${backend}`).toEqual(entries);
      expect(valuesOf(entries, "on.main"), `${head}${backend}`).toEqual(backend ? [] : ["1"]);
      if (!backend) {
        expect(held.configSync(), head).toEqual(entries);
      }
    }
  });

  it.runIf(gitIs(45))(
    "answers as before the first commit where reftables are told and the refs are files",
    async () => {
      const added = cases.next(pair(), ({ own }) => {
        cases.puts(own, { new: "1\n" });
        cases.git(own, "add", "new");
      });
      const asks = async (how: string, { own }: Pair, env = cases.env) => {
        expect(await cases.expectChanges(own, undefined, { env }), how).toContain("A  new");
        // git diff --cached of no revision, as diff() of none asks
        const said = await cases.ask(own, ["diff", "--cached", "--name-only", "-z"], env);
        expect(said?.toString(), how).toContain("new");
        expect(cases.repository(own, env).diffSync({ to: INDEX, format: "name-only" })?.toString(), how).toBe(
          said?.toString(),
        );
      };
      if (gitIs(56)) {
        await asks("GIT_REFERENCE_BACKEND", added, { ...cases.env, GIT_REFERENCE_BACKEND: "reftable" });
      }
      if (gitIs(98)) {
        const env = { ...cases.env, GIT_REF_STORAGE_FORMAT: "reftable", GIT_REFERENCE_BACKEND: "files" };
        await asks("GIT_REF_STORAGE_FORMAT over its older name", added, env);
      }
      const told = cases.next(added, ({ own }) => {
        cases.git(own, "config", "core.repositoryFormatVersion", "1");
        cases.git(own, "config", "extensions.refStorage", "reftable");
      });
      await asks("extensions.refStorage", told);
    },
  );

  /** An environment whose GIT_COMMON_DIR leads to the .git of `own` from the folder above it. */
  const fromAbove = (own: string) => ({
    ...cases.env,
    GIT_DIR: `${own}/.git`,
    GIT_WORK_TREE: own,
    GIT_COMMON_DIR: `${basename(own)}/.git`,
  });

  /** Has the GIT_COMMON_DIR of {@link fromAbove} lead to the other repository from the top of `own`: by a relative
   *  link, which a copy of both has too. */
  const linkOther = ({ own, other }: Pair) => symlinkSync(`../${basename(other)}`, `${own}/${basename(own)}`);

  it("reads a relative GIT_COMMON_DIR from the top for a command that goes to a work tree elsewhere", async () => {
    let made = cases.next(pair(), ({ own }) => cases.puts(own, { ".git/info/exclude": "new\n" }));
    const placed = ({ own }: Pair) => ({ own, above: dirname(own), env: fromAbove(own) });
    let { own, above, env } = placed(made);
    const said = await cases.ask(above, ["check-ignore", "--no-index", `${own}/new`], env);
    expect(said?.toString(), "git looks for info/exclude in another folder").toBe("");
    await cases.expectIgnored(above, [`${own}/new`, `${own}/f`], env);
    await cases.expectChanges(above, undefined, { env });
    await cases.expectRefs(above, ["HEAD", "main"], ["refs/"], env);
    if (!isWindows) {
      // From the top: the other repository, whose info/exclude has new
      made = cases.next(made, linkOther);
      ({ own, above, env } = placed(made));
      expect(String(await cases.ask(above, ["check-ignore", "--no-index", `${own}/new`], env))).toBe(`${own}/new\n`);
      await cases.expectIgnored(above, [`${own}/new`, `${own}/f`], env);
      expect(await cases.expectChanges(above, undefined, { env })).not.toContain("?? new");
      expect(valuesOf(cases.repository(above, env).configSync(), "by.name")).toEqual(["0"]);
      // the format stays the one git read in the folder asked, where GIT_DIR names the git directory
      made = cases.next(made, ({ other }) => {
        cases.git(other, "config", "extensions.future", "1");
        cases.git(other, "config", "core.repositoryFormatVersion", "1");
      });
      ({ own, above, env } = placed(made));
      expect(await cases.ask(above, ["status", "--porcelain"], env)).not.toBeNull();
      expect(await cases.expectChanges(above, undefined, { env })).not.toContain("?? new");
      await cases.expectIgnored(above, [`${own}/new`, `${own}/f`], env);
    }
  });

  it("diffs the work tree a relative GIT_COMMON_DIR leaves by its config where git starts, the rest from the top", async () => {
    let made = cases.next(pair(), ({ own, other }) => {
      cases.puts(own, { f: "y\n", ".git/info/attributes": "d/x -diff\n", "order-1": "gone\nf\nd/x\n" });
      cases.puts(other, { ".git/info/attributes": "f -diff\n", "order-2": "d/x\ngone\nf\n" });
      cases.puts(dirname(own), { "order-1": "f\nd/x\ngone\n", "order-2": "gone\nf\nd/x\n" });
      cases.git(own, "config", "diff.orderFile", "order-1");
      cases.git(other, "config", "diff.orderFile", "order-2");
    });
    const askedIn = ({ own }: Pair) => ({ root: dirname(own), env: fromAbove(own) });
    const forms = [{ format: "name-only" }, { format: "numstat" }] as const;
    // the config of the folder asked, the order file and info/attributes from the top, where there is none
    const [names, counts] = await cases.expectForms(made.own, {}, forms, askedIn(made));
    expect(names).toBe("gone\0f\0d/x\0");
    expect(counts).toBe("0\t1\tgone\0" + "1\t1\tf\0" + "1\t1\td/x\0");
    if (!isWindows) {
      made = cases.next(made, linkOther); // from the top: the other repository's
      const [, moved] = await cases.expectForms(made.own, {}, forms, askedIn(made));
      expect(moved).toBe("0\t1\tgone\0-\t-\tf\0" + "1\t1\td/x\0");
    }
    // git diff --cached goes to no top: all from the folder asked, the .gitattributes there too
    made = cases.next(made, ({ own }) => {
      cases.git(own, "add", "-u");
      cases.puts(own, { ".gitattributes": `${FILES[".gitattributes"]}f -diff\n` });
      cases.puts(dirname(own), { ".gitattributes": "gone -diff\n" });
    });
    const [staged, stagedCounts] = await cases.expectForms(made.own, { to: INDEX }, forms, askedIn(made));
    expect(staged).toBe("f\0d/x\0gone\0");
    expect(stagedCounts).toBe("1\t1\tf\0-\t-\td/x\0" + "-\t-\tgone\0");
    made = cases.next(made, ({ own }) => cases.git(own, "commit", "-q", "-m", "c2"));
    const revisions = { from: "HEAD~1", to: "HEAD", format: "numstat" } as const;
    expect(await cases.expectDiff(made.own, revisions, askedIn(made))).toBe(stagedCounts);
  });

  it.runIf(gitIs(56)).each(["files", "reftable"])(
    "reads each work tree's own refs where git has them, whatever a ref storage of %s names",
    async (format) => {
      const { own, other } = cases.next(
        pair(`--ref-format=${format}`),
        ({ own, other }) => cases.git(other, "worktree", "add", "-q", `${other}-twin/${basename(own)}-linked`), // a record of the same name
      );
      const linked = `${own}-linked`;
      const name = basename(linked);
      const heads = new Set<string>();
      const folders = ["", `${own}/.git`, `${other}/.git`, `../../${basename(other)}/.git`, "../.git", "none"];
      const asks = [own, linked].flatMap((root) =>
        folders.flatMap((folder) => [undefined, `${other}/.git`].map((common) => ({ root, folder, common }))),
      );
      await Promise.all(
        asks.map(async ({ root, folder, common }) => {
          const env = {
            ...cases.env,
            GIT_REFERENCE_BACKEND: `${format}://${folder}`,
            GIT_COMMON_DIR: common,
          };
          const [trees] = await Promise.all([
            cases.expectWorktrees(root, env),
            cases.expectRefs(root, ["HEAD", `worktrees/${name}/HEAD`, "main-worktree/HEAD"], [], env),
          ]);
          heads.add(trees.map((tree) => `${tree.branch} ${tree.head}`).join());
        }),
      );
      expect(heads.size, "the storages differ in what they list").toBeGreaterThan(3);
    },
  );

  it("lists no work tree from a linked one where git refuses the main one's config.worktree", async () => {
    const made = cases.next(pair(), ({ own }) => cases.git(own, "config", "core.repositoryFormatVersion", "1"));
    for (const [extension, text, lists] of [
      ["true", "[core]\n\tbare = yess\n", false],
      ["true", "[core\n", false],
      ["true", "[core]\n\tworktree\n", true],
      ["true", "[core]\n\tbare = yess\n\tbare = false\n", true],
      ["true", "[core]\n\tbare\n", true],
      ["false", "[core]\n\tbare = yess\n", false],
    ] as const) {
      const { own } = cases.next(made, ({ own }) => {
        cases.git(own, "config", "extensions.worktreeConfig", extension);
        cases.puts(own, { ".git/config.worktree": text });
      });
      const trees = await cases.expectWorktrees(`${own}-linked`);
      expect(trees.length, `${extension}: ${text}`).toBe(lists ? 2 : 0);
    }
  });

  it("takes core.bare and core.worktree beside GIT_COMMON_DIR from config.worktree alone", async () => {
    const topOf = ({ own }: Pair) => `${own}-top`;
    const made = cases.next(pair(), (made) => cases.puts(topOf(made), { f: "moved\n", more: "" }));
    for (const [key, valueOf] of [
      ["core.bare", () => "true"],
      ["core.worktree", topOf],
    ] as const) {
      const { own, other } = cases.next(made, (made) => {
        cases.git(made.other, "config", key, valueOf(made));
        cases.git(made.own, "config", key, valueOf(made));
      });
      for (const common of [`${other}/.git`, `${own}/.git`]) {
        const env = { ...cases.env, GIT_COMMON_DIR: common };
        expect(await expectAll(own, own, env), `${key} ${common}`).toContain("refs/heads/only-0");
        expect(cases.repository(own, env).infoSync()?.top).toBe(own);
      }
    }
    const named = cases.next(made, (made) => {
      cases.git(made.other, "config", "core.repositoryFormatVersion", "1");
      cases.git(made.other, "config", "extensions.worktreeConfig", "true");
      cases.puts(made.own, { ".git/config.worktree": `[core]\n\tworktree = ${topOf(made)}\n` });
    });
    const top = topOf(named);
    const env = { ...cases.env, GIT_COMMON_DIR: `${named.other}/.git` };
    expect(cases.repository(named.own, env).infoSync()?.top).toBe(top);
    expect(await expectTree(named.own, top, named.own, env)).toContain(" M f");

    const relative = { ...env, GIT_COMMON_DIR: `../${basename(named.other)}/.git` };
    expect(await expectTree(named.own, top, named.own, relative)).toContain(" M f");
    const { own } = cases.next(
      named,
      ({ own }) => cases.puts(own, { ".git/config.worktree": "[core]\n\tworktree = ../..\n" }), // git goes there, from own
    );
    expect((await cases.ask(own, ["config", "--list", "--name-only"], relative))?.toString()).toBe("core.worktree\n");
    expect(await cases.ask(own, ["log"], relative)).toBeNull();
    // git goes to the top and reads GIT_COMMON_DIR again from there: no repository, its config.worktree alone
    const strayed = cases.repository(own, relative);
    expect(strayed.configSync()).toEqual(await cases.configEntries(own, false, relative));
    expect([strayed.logSync(), strayed.changesSync(), strayed.diffSync()]).toEqual([null, null, null]);
    expect(strayed.refListSync()).toEqual(await cases.refList(own, "", relative));
    const shown = await cases.ask(own, ["rev-parse", "--show-toplevel"], relative);
    expect(strayed.infoSync()?.top).toBe(shown?.toString().trimEnd());
  });

  it.skipIf(isWindows)("reads a relative GIT_COMMON_DIR from the folder git is in at each step", async () => {
    // The links are relative, as a copy of the repositories has them too
    const made = cases.kept(() => {
      const { own, other } = paired();
      symlinkSync("../.git", `${own}/d/c`); // a repository from the folder asked, so git takes it
      symlinkSync(`../${basename(other)}/.git`, `${own}/c`); // the one git reads from the top it goes to
      symlinkSync(`../../../${basename(other)}/.git`, `${own}/.git/info/c`);
      const refused = cases.repo(FILES);
      cases.git(refused, "config", "extensions.future", "1");
      cases.git(refused, "config", "core.repositoryFormatVersion", "1");
      return { own, other, refused };
    });
    const { own } = made;
    const env = { ...cases.env, GIT_COMMON_DIR: "c" };
    const namedIn = (own: string) => ({ ...env, GIT_DIR: `${own}/.git`, GIT_WORK_TREE: own });
    for (const asked of [env, namedIn(own)]) {
      expect(await expectAll(`${own}/d`, own, asked)).toContain("refs/heads/only-0");
      expect(valuesOf(await cases.configEntries(`${own}/d`, false, asked), "by.name")).toEqual(["1"]);
    }
    // Inside the git directory git reads the format from it, where it goes once found, and the rest from where it is
    const inside = `${own}/.git/info`;
    const repository = cases.repository(inside, env);
    expect(valuesOf(repository.configSync(), "by.name")).toEqual(["1"]);
    expect(repository.configSync()).toEqual(await cases.configEntries(inside, false, env));
    const log = await cases.ask(inside, ["log", "--format=%H"], env);
    expect(repository.logSync()).toEqual(log && log.toString().split("\n").slice(0, -1));
    for (const [byFormat, byConfig, answers] of [
      ["refused", "other", false],
      ["other", "refused", true],
    ] as const) {
      const state = cases.next(made, (made) => {
        rmSync(`${made.own}/.git/info/c`);
        symlinkSync(`../../../${basename(made[byConfig])}/.git`, `${made.own}/.git/info/c`);
        symlinkSync(`../../${basename(made[byFormat])}/.git`, `${made.own}/.git/c`);
      });
      const inside = `${state.own}/.git/info`;
      const asked = cases.repository(inside, env);
      const said = await cases.ask(inside, ["log", "--format=%H"], env);
      expect(said === null, byFormat).toBe(!answers);
      expect(asked.logSync(), byFormat).toEqual(said && said.toString().split("\n").slice(0, -1));
      const shown = await cases.ask(inside, ["rev-parse", "--git-common-dir"], env);
      expect(asked.infoSync() === null, byFormat).toBe(shown === null);
      if (answers) {
        expect(asked.configSync()).toEqual(await cases.configEntries(inside, false, env));
      }
    }
    // the format: from the folder of the .git found, or from the folder asked where GIT_DIR names it
    const { own: future } = cases.next(made, ({ own }) => {
      cases.puts(own, {
        ".git/config": `${readFileSync(`${own}/.git/config`, "utf8")}[extensions]\n\tfuture = 1\n`,
      });
      cases.git(own, "config", "core.repositoryFormatVersion", "1");
    });
    expect(await expectAll(`${future}/d`, future, env)).toContain("refs/heads/only-0");
    const dies = cases.repository(`${future}/d`, namedIn(future));
    const shown = await cases.ask(`${future}/d`, ["rev-parse", "--show-toplevel"], namedIn(future));
    expect([shown, dies.infoSync(), dies.logSync(), dies.configSync()]).toEqual([null, null, null, null]);
  });

  it("takes neither of them where commondir names the git directory itself", async () => {
    const topOf = (own: string) => `${own}-top`;
    const made = cases.next(pair(), ({ own }) => cases.puts(topOf(own), { f: "moved\n" }));
    for (const commonOf of [() => ".", () => "../.git", (own: string) => `${own}/.git`]) {
      for (const [key, valueOf] of [
        ["core.bare", () => "true"],
        ["core.worktree", topOf],
      ] as const) {
        const { own } = cases.next(made, ({ own }) => {
          cases.puts(own, { ".git/commondir": `${commonOf(own)}\n` });
          cases.git(own, "config", key, valueOf(own));
        });
        const common = commonOf(own);
        expect((await cases.ask(own, ["rev-parse", "--show-toplevel"]))?.toString(), `${key} ${common}`).toBe(
          `${own}\n`,
        );
        expect(cases.repository(own).infoSync()?.top, `${key} ${common}`).toBe(own);
        await expectAll(own, own, cases.env);
      }
    }
  });

  it.runIf(gitIs(56))("reads the refs and HEAD where a ref storage puts them", async () => {
    const { own, other } = pair();
    const rows: readonly [storageOf: (made: Pair) => string, branch: string | undefined][] = [
      [() => "files", "refs/heads/only-0"],
      [() => "files://", "refs/heads/only-0"],
      [({ own }) => `files://${own}/.git`, "refs/heads/only-0"],
      [({ other }) => `files://${other}/.git`, "refs/heads/only-1"],
      [({ other }) => `files://../../${basename(other)}/.git/`, "refs/heads/only-1"], // from the git directory
      [() => "files://none", undefined],
      [() => "files://none/deep", undefined],
    ];
    const toSide = { ...cases.env, GIT_REFERENCE_BACKEND: `files://${other}/.git` };
    expect(valuesOf(await cases.configEntries(own, false, toSide), "on.main")).toEqual([]);
    expect(await expectAll(own, own, toSide)).toContain("refs/heads/only-1");
    // the branch of an include cannot be told: git fails whatever it is asked
    const closed = { ...cases.env, GIT_REFERENCE_BACKEND: "files://none/deep" };
    const shut = cases.repository(own, closed);
    expect([await cases.ask(own, ["ls-files"], closed), await cases.configEntries(own, false, closed)]).toEqual([
      null,
      null,
    ]);
    expect([shut.trackedSync(), shut.isIgnoredSync([`${own}/f`])]).toEqual([null, [null]]);
    expect(shut.configSync()).toEqual(await cases.configEntries(own, false, toSide)); // without the include's
    const plain = withoutInclude();
    for (const [storageOf, branch] of rows) {
      const storage = storageOf(plain);
      const env = { ...cases.env, GIT_REFERENCE_BACKEND: storage };
      const linked = `${plain.own}-linked`;
      await Promise.all(
        [plain.own, `${plain.own}/d`, linked].map(async (root) => {
          const top = root === linked ? linked : plain.own;
          const listed = await expectAll(root, top, env);
          expect(
            listed.find((name) => name.includes("/only-")),
            `${storage} in ${root}`,
          ).toBe(branch);
        }),
      );
      const { own } = cases.next(plain, (made) => {
        const config = `${made.own}/.git/config`;
        const extended = readFileSync(config, "utf8").replace(
          "repositoryformatversion = 0",
          "repositoryformatversion = 1",
        );
        writeFileSync(config, `${extended}[extensions]\nrefStorage = ${storageOf(made)}\n`);
      });
      const listed = await expectAll(own, own, cases.env);
      expect(
        listed.find((name) => name.includes("/only-")),
        storage,
      ).toBe(branch);
      expect(await expectAll(own, own, { ...cases.env, GIT_REFERENCE_BACKEND: "files" })).toContain(
        "refs/heads/only-0",
      );
    }
  });

  it.runIf(gitIs(56))(
    "lists the main tree's HEAD below a ref storage's worktrees/ where its git directory holds a commondir",
    async () => {
      let made = pair();
      const envOf = ({ other }: Pair) => ({ ...cases.env, GIT_REFERENCE_BACKEND: `files://${other}/.git` });
      const treesOf = (made: Pair) => cases.expectWorktrees(`${made.own}-linked`, envOf(made));
      expect((await treesOf(made))[0]?.branch).toBe("refs/heads/side");
      // git takes a ref store whose folder holds one for a linked tree's; asked from the main tree it crashes
      for (const text of [".", ".\n", "../.git"]) {
        made = cases.next(made, ({ own }) => writeFileSync(`${own}/.git/commondir`, text));
        const [main] = await treesOf(made);
        expect([main?.head, main?.detached], text).toEqual([null, true]);
      }
      made = cases.next(made, ({ other }) =>
        cases.puts(other, { ".git/worktrees/.git/HEAD": "ref: refs/heads/main\n" }),
      );
      expect((await treesOf(made))[0]?.branch).toBe("refs/heads/main");
      for (const text of ["", "nosuch/deep"]) {
        made = cases.next(made, ({ own }) => writeFileSync(`${own}/.git/commondir`, text));
        const [linked, env] = [`${made.own}-linked`, envOf(made)];
        expect(await cases.ask(linked, ["worktree", "list"], env), text).toBeNull();
        expect(cases.repository(linked, env).worktreesSync(), text).toBeNull();
      }
      // a linked record without one is no linked tree's to git: its HEAD is the storage's own
      made = cases.next(made, ({ own }) => {
        rmSync(`${own}/.git/commondir`);
        cases.git(own, "worktree", "add", "-q", "--detach", `${own}-B`);
        rmSync(`${own}/.git/worktrees/${basename(own)}-B/commondir`);
      });
      const listed = await treesOf(made);
      expect(listed.find((tree) => tree.path.endsWith("-B"))?.branch).toBe("refs/heads/side");
    },
  );

  it.runIf(gitIs(56))("reads an object for another by the refs of a ref storage", async () => {
    const { own, other } = cases.next(withoutInclude(), ({ other }) =>
      cases.git(other, "replace", "HEAD:f", "HEAD:d/x"),
    );
    const id = cases.git(other, "rev-parse", "HEAD:f").toString().trim();
    const read: (string | undefined)[] = [];
    for (const env of [cases.env, { ...cases.env, GIT_REFERENCE_BACKEND: `files://${other}/.git` }]) {
      const said = await cases.ask(own, ["cat-file", "blob", id], env);
      const object = cases.repository(own, env).readSync([id])?.[0];
      expect(object?.data.toString(), env.GIT_REFERENCE_BACKEND).toBe(said?.toString());
      read.push(said?.toString());
    }
    expect(read[0]).not.toBe(read[1]);
  });

  it.runIf(gitIs(56))(
    "answers null for a ref storage asked from a linked git directory named by no path, as git crashes there",
    async () => {
      let own = cases.nextOf(pair(), ({ own }) => {
        mkdirSync(`${own}-apart`);
        return own;
      });
      const expectNone = (root: string, env: Env) => {
        const repository = cases.repository(root, env);
        const answers = [repository.refListSync(), repository.resolveSync(["HEAD"]), repository.worktreesSync()];
        expect([...answers, repository.trackedSync(), repository.infoSync()]).toEqual([null, null, null, null, null]);
      };
      const apart = `${own}-apart`;
      const rootIn = (own: string) => `${own}/.git/worktrees/${basename(own)}-linked`;
      const envOf = (own: string) => ({ ...cases.env, GIT_REFERENCE_BACKEND: `files://${own}/.git` });
      const [root, env] = [rootIn(own), envOf(own)];
      for (const [more, answers] of [
        [{}, false],
        [{ GIT_DIR: "." }, false],
        [{ GIT_REFERENCE_BACKEND: "files://" }, false],
        [{ GIT_DIR: root }, true],
        [{ GIT_REFERENCE_BACKEND: "files" }, true],
        [{ GIT_WORK_TREE: apart }, false],
        [{ GIT_WORK_TREE: root }, false],
      ] as const) {
        const asked = { ...env, ...more };
        if (answers) {
          expect(await cases.expectRefs(root, ["HEAD", "main"], ["refs/"], asked)).not.toEqual([]);
          await cases.expectTracked(root, {}, { env: asked });
        } else {
          expectNone(root, asked);
        }
      }
      // git diff reads its config where it starts, where git crashes: only ours is asked
      const from = cases.git(own, "rev-parse", "HEAD");
      expect(cases.repository(root, { ...env, GIT_WORK_TREE: apart }).diffSync({ from })).toBeNull();
      // gone to a work tree elsewhere, git status has the directory's path: only it is asked of git there
      expect(await cases.expectChanges(root, undefined, { env: { ...env, GIT_WORK_TREE: apart } })).not.toEqual([]);
      // gone to a work tree above, git has the directory's whole path
      const above = { ...env, GIT_WORK_TREE: own };
      await Promise.all(
        [above, { ...above, GIT_DIR: "." }].map(async (asked) => {
          expect(await cases.expectRefs(root, ["HEAD", "main"], ["refs/"], asked)).not.toEqual([]);
          await cases.expectChanges(root, undefined, { env: asked });
        }),
      );
      own = cases.next(own, (own) => {
        cases.git(own, "config", "core.repositoryFormatVersion", "1");
        cases.git(own, "config", "extensions.worktreeConfig", "true");
        cases.puts(rootIn(own), { "config.worktree": `[core]\n\tworktree = ${own}\n` });
      });
      expect(await cases.expectRefs(rootIn(own), ["HEAD", "main"], ["refs/"], envOf(own))).not.toEqual([]);

      own = cases.next(own, (own) => cases.puts(own, { ".git/commondir": ".\n" })); // makes a linked one of any
      for (const [more, answers] of [
        [{}, false],
        [{ GIT_DIR: ".git" }, false],
        [{ GIT_DIR: `${own}/.git` }, true],
      ] as const) {
        const asked = { ...envOf(own), ...more };
        if (answers) {
          expect(await cases.expectRefs(own, ["HEAD", "main"], ["refs/"], asked)).not.toEqual([]);
          expect(await cases.expectWorktrees(own, asked)).not.toEqual([]);
        } else {
          expectNone(own, asked);
        }
      }
    },
  );

  it.runIf(gitIs(56))(
    "lists the work trees of a ref storage from a linked git directory named by no path",
    async () => {
      const { own, other } = withoutInclude(); // git looks for no ref of its own then
      const root = `${own}/.git/worktrees/${basename(own)}-linked`;
      const heads = new Set<string>();
      for (const folder of ["", "none", `${own}/.git`, `${other}/.git`]) {
        const env = { ...cases.env, GIT_REFERENCE_BACKEND: `files://${folder}` };
        const trees = await cases.expectWorktrees(root, env);
        heads.add(trees.map((tree) => tree.branch).join());
        expect(cases.repository(root, env).refListSync()).toBeNull();
      }
      expect(heads.size).toBeGreaterThan(2);
    },
  );

  it.runIf(gitIs(56))(
    "answers nothing where an include asks for the branch in a ref storage git cannot open",
    async () => {
      const [{ own }, { own: plain }] = [pair(), withoutInclude()];
      const env = { ...cases.env, GIT_REFERENCE_BACKEND: "files://none/deep" };
      const asked = ["rev-parse", "--show-toplevel"];
      expect([await cases.ask(own, asked, env), cases.repository(own, env).infoSync()]).toEqual([null, null]);
      expect(String(await cases.ask(plain, asked, env))).toBe(`${cases.repository(plain, env).infoSync()?.top}\n`);
    },
  );

  it.runIf(gitIs(56))("lists no ref where a ref storage's folder is a file, on which git fails", async () => {
    const { own } = withoutInclude();
    const env = { ...cases.env, GIT_REFERENCE_BACKEND: `files://${own}/.git/HEAD` };
    const repository = cases.repository(own, env);
    expect([await cases.refList(own, "", env), repository.refListSync()]).toEqual([null, null]);
    expect([await cases.ask(own, ["log"], env), repository.logSync()]).toEqual([null, null]);
    expect(await cases.configEntries(own, false, env)).toEqual(repository.configSync());
    await cases.expectTracked(own, {}, { env });
  });

  it.runIf(gitIs(56))("answers as before the first commit where a ref storage's folder is a file, as git", async () => {
    const dir = cases.keptRepo({ f: "1\n" }, (dir) => cases.puts(dir, { f: "2\n", u: "u\n" }));
    const env = { ...cases.env, GIT_REFERENCE_BACKEND: `files://${dir}/.git/HEAD` };
    const repository = cases.repository(dir, env);
    // HEAD is none to git: the index is all added; its packed-refs, in no folder, fails each read of the refs
    expect(await cases.expectChanges(dir, undefined, { env })).toEqual(["AM f", "?? u"]);
    const [tree] = await cases.expectWorktrees(dir, env);
    expect(tree).toMatchObject({ head: null, branch: null, detached: true });
    // a full name is not there either: git reads no packed-refs below a file (files_read_raw_ref on ENOTDIR)
    expect(await cases.expectRevisions(dir, ["HEAD", "main", "refs/heads/main"], env)).toEqual([null, null, null]);
    // git for Windows opens a path below a file as none there (mingw_open): no packed-refs, where elsewhere git dies
    const listed = await cases.refList(dir, "", env);
    expect(repository.refListSync()).toEqual(listed);
    // the empty tree git diff --cached starts from is read through the replacements, which are refs
    const cached = await cases.expectDiff(dir, { to: INDEX }, { env });
    expect([listed, cached]).toEqual(isWindows ? [[], cached] : [null, null]);
    const unreplaced = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
    const said = await cases.ask(dir, ["diff", "--cached", "--raw", "--no-abbrev", "-z"], unreplaced);
    expect(said?.toString()).toMatch(/ A\0f\0$/);
    expect(cases.repository(dir, unreplaced).diffSync({ to: INDEX })?.toString()).toBe(said?.toString());
  });

  it.runIf(gitIs(56))("answers nothing but the config for a ref storage git does not know", async () => {
    const dir = cases.keptRepo(FILES);
    for (const storage of ["", "FILES", "no-such", `files:${dir}/.git`]) {
      const env = { ...cases.env, GIT_REFERENCE_BACKEND: storage };
      const repository = cases.repository(dir, env);
      for (const args of [
        ["ls-files"],
        ["config", "--list"],
        ["status"],
        ["for-each-ref"],
        ["rev-parse", "--git-dir"],
      ]) {
        expect(await cases.ask(dir, args, env), `${storage}: ${args}`).toBeNull();
      }
      const answers = [repository.trackedSync(), repository.changesSync()];
      expect([...answers, repository.refListSync(), repository.infoSync()]).toEqual([null, null, null, null]);
      expect(repository.configSync()).toEqual(await cases.configEntries(dir));
      expect(repository.statusSync([`${dir}/f`])).toEqual(["unknown"]);
    }
  });
});
